"use strict";

// Drive HAXcms by ear, one line at a time (npm run sr:explore). You get what
// was spoken and nothing else. That is the point: decide the next key from
// the words alone, as someone who can't see the screen has to.

const readline = require("readline");
const { startSession, doStep } = require("./lib/session.cjs");

const HELP = `One per line:
  Tab  Return  Escape  Down  ctrl+shift+s     press a key
  type Field trip                             type text
  tabto Save                                  Tab until that is spoken
  downto Create a new page                    the same with the Down arrow
  listen                                      wait and hear what comes
  ?                                           where focus is and what live regions
                                              changed (after the task, not during)
  quit`;

function parse(line) {
  const [, word, rest] = /^(\S+)\s?(.*)$/.exec(line) || [];
  if (word === "type") return { type: rest };
  if (word === "tabto") return { to: rest };
  if (word === "downto") return { to: rest, by: "Down" };
  if (word === "listen") return {};
  return { press: line.split(/\s+/) };
}

async function main() {
  const at = process.argv.indexOf("--webcomponents");
  console.log("Starting HAXcms, Chrome and Orca...");
  const session = await startSession({
    webcomponents: at === -1 ? "" : process.argv[at + 1],
  });
  let last = { focus: "", live: [] };
  const go = async (step) => {
    last = await doStep(session, step);
    console.log(last.spoken.join(" | ") || "(silence)");
    if (!last.reached) console.log(`(never heard "${step.to}")`);
  };
  try {
    console.log(HELP);
    await go({ fromStart: true });
    const input = readline.createInterface({ input: process.stdin });
    for await (const raw of input) {
      const line = raw.trim();
      if (line === "quit") {
        await session.stop();
        process.exit(0);
      }
      if (line === "help") console.log(HELP);
      else if (line === "?") {
        console.log(`focus: ${last.focus}`);
        console.log(last.live.map((text) => `live: ${text}`).join("\n"));
      } else if (line) {
        await go(parse(line)).catch((error) => console.log(error.message));
      }
      console.log("--");
    }
  } finally {
    await session.stop();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error.message);
    process.exit(1);
  },
);
