"use strict";

// Child process for test/unit/jobs-and-mail-deployment.test.cjs: a HAXcms
// server in the folder it is started in, with a clock the test holds. It
// starts src/app.js as a deployment does, then turns the scheduler's timer by
// hand and answers on stdout, one JSON line for each line it gets on stdin:
//   {"do":"tick"}               the minute is over
//   {"do":"later","ms":n}       that much time has gone by, with no timer
//                               turning: the server was asleep or away
//   {"do":"end"}

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const realNow = Date.now;
// The clock starts at the next full hour. The plugin's jobs are hourly, so a
// test started at 12:58 would otherwise cross into 13:00 and see them run twice.
const HOUR = 3600000;
let away = HOUR - (realNow() % HOUR) + Number(process.env.HAX_TEST_LATER || 0);
Date.now = () => realNow() + away;

// the timers the server starts, so the test can turn them
const timers = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (run, ms, ...args) => {
  if (ms === 60000 && /scheduler\.js/.test(new Error().stack)) {
    timers.push(run);
    return { unref() {} };
  }
  return realSetInterval(run, ms, ...args);
};
const realClearInterval = globalThis.clearInterval;
globalThis.clearInterval = (t) => t && t.hasRef && realClearInterval(t);

const src = path.join(__dirname, "../../src");
const app = require(path.join(src, "app.js"));
const { HAXCMS } = require(path.join(src, "lib/HAXCMS.js"));
const mail = require(path.join(src, "lib/mail.js"));
const scheduler = require(path.join(src, "lib/scheduler.js"));

const folder = path.join(HAXCMS.configDirectory, "schedules");
const say = (what) =>
  process.stdout.write("\nANSWER " + JSON.stringify(what) + "\n");

// wait until the run that a tick started has ended, and its mail is out
async function ended() {
  const lock = path.join(folder, "run.lock");
  for (let i = 0; i < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    while (fs.existsSync(lock)) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  await mail.whenSent();
}

function known() {
  return {
    timers: timers.length,
    planned: fs.existsSync(folder),
    waiting: mail.hasQueued(HAXCMS),
    jobs: Object.fromEntries(
      scheduler.status(HAXCMS).jobs.map((job) => [job.key, job]),
    ),
  };
}

async function main() {
  await (process.env.HAXCMS_EMBEDDED ? app.appReady : app.serverReady);
  say({
    port: app.server ? app.server.address().port : null,
    configDirectory: HAXCMS.configDirectory,
    ...known(),
  });
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const ask = JSON.parse(line);
    if (ask.do === "end") {
      break;
    }
    if (ask.do === "later") {
      away += ask.ms;
    }
    if (ask.do === "tick") {
      timers.forEach((run) => run());
      await ended();
    }
    say(known());
  }
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
