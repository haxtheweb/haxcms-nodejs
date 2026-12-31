#!/usr/bin/env node
// Run the scheduled jobs that are due, once, and end. For system cron
// (haxtheweb/issues#3581); a running server does this on its own.
//
//   */5 * * * * cd /path/to/haxcms && node node_modules/@haxtheweb/haxcms-nodejs/dist/runSchedules.js
//
// --json prints what ran; --list prints every job and when it is next due.
// Ends with 1 when a job failed.
"use strict";

const fs = require("fs");
const { HAXCMS } = require("./lib/HAXCMS.js");
const mail = require("./lib/mail.js");
const scheduler = require("./lib/scheduler.js");

// files root makes here are ones the server can't change
function wrongUser() {
  try {
    return (
      typeof process.getuid === "function" &&
      process.getuid() === 0 &&
      fs.statSync(HAXCMS.configDirectory).uid !== 0
    );
  } catch {
    return false;
  }
}

async function main() {
  if (wrongUser()) {
    console.error("Run this as the user the server runs as, not as root.");
    return 1;
  }
  const args = new Set(process.argv.slice(2));
  if (args.has("--list")) {
    console.log(JSON.stringify(scheduler.status(HAXCMS), null, 2));
    return 0;
  }
  if (!scheduler.isDue(HAXCMS)) {
    if (args.has("--json")) {
      console.log(JSON.stringify({ ran: [], failed: [], left: 0 }));
    }
    return 0;
  }
  // cron waits for nobody, so it may take longer than the timer does
  const result = await scheduler.runDue(HAXCMS, { budget: 10 * 60 * 1000 });
  // what jobs send goes out behind them, and ending the process would lose it
  await mail.whenSent();
  if (args.has("--json")) {
    console.log(JSON.stringify(result));
  }
  for (const key of result.failed) {
    console.error(`HAXCMS scheduler: ${key} failed`);
  }
  return result.failed.length ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error("HAXCMS scheduler:", e.message);
    process.exit(1);
  },
);
