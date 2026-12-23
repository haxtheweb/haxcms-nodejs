"use strict";

// Press keys like a person would, and hear what Orca says back. A driver for
// another screen reader (NVDA, haxtheweb/issues#3562 phase 2) needs the same
// four methods: press, type, spoken and settle.

const { execFile } = require("child_process");
const fs = require("fs");
const { promisify } = require("util");
const { parseOrcaSpeech } = require("./speech.cjs");

const run = promisify(execFile);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Orca is done when its log has been quiet this long. Pressing the next key
// any sooner lands it on the wrong control.
const QUIET_MS = 1250;
const POLL_MS = 125;
// How long to wait for a first word after a key. Some keys rightly say
// nothing, but on a busy machine Orca can also take a while to answer.
const ANSWER_MS = 3000;

function createOrca({ env, orcaLog }) {
  let mark = 0; // where in the log the current step starts
  const size = () => fs.statSync(orcaLog).size;
  const xdotool = (...args) => run("/usr/bin/xdotool", args, { env });

  return {
    name: "Orca",
    listen() {
      mark = size();
    },
    spoken() {
      return parseOrcaSpeech(
        fs.readFileSync(orcaLog).subarray(mark).toString("utf8"),
      );
    },
    // X key names: Tab, Return, Escape, Down, ctrl+shift+s
    async press(key) {
      const from = size();
      await xdotool("key", "--clearmodifiers", key);
      const until = Date.now() + ANSWER_MS;
      const answered = () =>
        fs.readFileSync(orcaLog).subarray(from).includes("SPEECH OUTPUT: '");
      while (!answered() && Date.now() < until) await wait(POLL_MS);
    },
    async type(text) {
      await xdotool("type", "--delay", "45", "--", text);
    },
    async settle(timeout = 15000) {
      const until = Date.now() + timeout;
      let last = size();
      let quietSince = Date.now();
      while (Date.now() < until && Date.now() - quietSince < QUIET_MS) {
        await wait(POLL_MS);
        const now = size();
        if (now !== last) {
          last = now;
          quietSince = Date.now();
        }
      }
    },
  };
}

module.exports = { createOrca };
