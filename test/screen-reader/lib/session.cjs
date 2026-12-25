"use strict";

// One sitting: a throwaway HAXcms, the desktop, Chrome and a screen reader together, and
// how a single step is carried out.

const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const { check, countWords, heard } = require("./speech.cjs");

const SITE = "srtest";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Run the elements from a webcomponents checkout instead of the build
// committed here. Must be set before the server is loaded.
function useWebcomponents(checkout) {
  process.env.NODE_ENV = "development";
  process.env.HAXCMS_WEBCOMPONENTS_ROOT = path.resolve(checkout);
  // the dev server watches that whole monorepo for live reload, which runs
  // out of file watchers; nothing here needs it
  process.env.CHOKIDAR_USEPOLLING = "1";
  process.env.CHOKIDAR_INTERVAL = "3600000";
}

// A plain announcement must be heard before HAX is blamed for a missing one.
// A desktop, browser or screen reader that isn't set up right can lose them
// all while keys, focus and names work as they should.
async function checkHearing(reader, chrome) {
  await reader.settle();
  for (let n = 1; n <= 5; n++) {
    const words = `hearing check ${n}`;
    reader.listen();
    await chrome.announce(words);
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      if (heard(reader.spoken(), words)) return;
      await wait(250);
    }
  }
  throw new Error(
    `${reader.name} does not pass on a plain live region here, so nothing it leaves out would say anything about HAX`,
  );
}

async function startSession({ webcomponents } = {}) {
  if (webcomponents) useWebcomponents(webcomponents);
  const {
    setupE2ERuntime,
    teardownE2ERuntime,
    createSiteViaApi,
  } = require("../../e2e/helpers/index.cjs");
  const windows = process.platform === "win32";
  const { startDesktop } = require(windows ? "./windows.cjs" : "./desktop.cjs");
  const { startChrome } = require("./chrome.cjs");
  const createReader = windows
    ? require("./nvda.cjs").createNvda
    : require("./orca.cjs").createOrca;

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "haxcms-sr-"));
  const running = [() => fs.remove(dir)];
  const stop = async () => {
    for (const end of running.splice(0).reverse()) await end();
  };
  // Ctrl+C must not leave a desktop running
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => stop().finally(() => process.exit(130)));
  }
  try {
    // the desktop first: it is what fails on a machine that isn't set up
    const desktop = await startDesktop({ dir });
    running.push(desktop.stop);
    const runtime = await setupE2ERuntime();
    running.push(() => teardownE2ERuntime(runtime));
    const created = await createSiteViaApi(runtime, SITE);
    if (created.status !== 200) {
      throw new Error(`Could not make the test site: ${created.status}`);
    }
    const reader = await createReader(desktop);
    if (reader.stop) running.push(reader.stop);
    const chrome = await startChrome({ dir, desktop });
    running.push(chrome.stop);
    await checkHearing(reader, chrome);
    reader.listen();
    await chrome.takeLive();
    await chrome.open(`${runtime.baseUrl}/`);
    return {
      reader,
      chrome,
      runtime,
      desktop,
      siteDir: path.join(runtime.runtimeRoot, "_sites", SITE),
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

// { press: "Tab" }        one key, or several: ["Down", "Return"]
// { type: "Field trip" }  text. A function gets the session,
//                         and is reported as `as`, not by what it types
// { to: "Save" }          Tab until this is spoken. `by` another key to use
//                         that instead, `max` presses (40 if not set)
// { visit: "_sites/x" }   open that address, signed out
// { reload: true }        reload, leaving unsaved work behind
// {}                      just listen
// Any of them can add `says` and `never` (see speech.cjs), `within` ms to
// wait for what it `says`, and `why` for the report. `before` is called with
// the session first, to change what the server will answer.
async function doStep(session, step) {
  const { reader, chrome } = session;
  // the first step of a sitting also hears the page load
  if (!step.fromStart) reader.listen();
  let keys = 0;
  let reached = true;
  await chrome.watch();
  if (step.before) await step.before(session);
  if (step.reload) {
    await chrome.reload();
    await reader.settle();
  } else if (step.visit) {
    await chrome.visit(new URL(step.visit, `${session.runtime.baseUrl}/`).href);
    await reader.settle();
  } else if (step.press) {
    for (const key of [].concat(step.press)) {
      await reader.press(key);
      await reader.settle();
      keys += 1;
    }
  } else if (step.type) {
    const text =
      typeof step.type === "function" ? step.type(session) : step.type;
    await reader.type(text);
    await reader.settle();
    keys += text.length;
  } else if (step.to) {
    const max = step.max || 40;
    let before = 0;
    reached = false;
    while (!reached && keys < max) {
      await reader.press(step.by || "Tab");
      await reader.settle();
      keys += 1;
      const phrases = reader.spoken();
      reached = heard(phrases.slice(before), step.to);
      before = phrases.length;
    }
  }
  const until = Date.now() + (step.within || 15000);
  let result = check(reader.spoken(), step);
  while (result.missing.length && Date.now() < until) {
    await wait(250);
    result = check(reader.spoken(), step);
  }
  await reader.settle();
  const spoken = reader.spoken();
  return {
    step: describe(step),
    why: step.why || "",
    keys,
    reached,
    spoken,
    words: countWords(spoken),
    ...check(spoken, step),
    focus: await chrome.focus(),
    live: await chrome.takeLive(),
  };
}

function describe(step) {
  if (step.reload) return "reload";
  if (step.visit) return `visit ${step.visit}`;
  if (step.press) return `press ${[].concat(step.press).join(", ")}`;
  if (step.to) return `${step.by || "Tab"} to "${step.to}"`;
  if (typeof step.type === "function") return `type ${step.as || "(see task)"}`;
  if (step.type) return `type "${step.type}"`;
  return "listen";
}

module.exports = { startSession, doStep, describe, SITE };
