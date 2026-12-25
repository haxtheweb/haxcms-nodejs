"use strict";

// The parts of test/screen-reader that need no screen reader
// (haxtheweb/issues#3562).

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  parseOrcaSpeech,
  createLineReader,
  nvdaPhrase,
  check,
  countWords,
} = require("../screen-reader/lib/speech.cjs");
const { findings, toMarkdown } = require("../screen-reader/lib/report.cjs");
const { chord, strokes } = require("../screen-reader/lib/nvda.cjs");
const { pickTasks } = require("../screen-reader/run.cjs");
const TASKS = require("../screen-reader/tasks/index.cjs");

test("reads phrases, and only phrases, out of an Orca debug log", () => {
  const log = [
    "12:00:01 - SPEECH OUTPUT: 'Page title entry.' {'established': False}",
    "12:00:01 - FOCUS MANAGER: Focus changed",
    "12:00:02 - SPEECH OUTPUT: '127.0.0.1:41895' [{'established': False}]",
    "12:00:02 - SPEECH OUTPUT: '  ' None",
    "12:00:03 - SPEECH OUTPUT: 'Page \"it's here\" created' None",
    "12:00:04 - SPEECH OUTPUT: 'return'",
  ].join("\n");
  assert.deepEqual(parseOrcaSpeech(log), [
    "Page title entry.",
    "127.0.0.1:41895",
    'Page "it\'s here" created',
    "return",
  ]);
  assert.deepEqual(parseOrcaSpeech(""), []);
});

test("hears every phrase NVDA sends, however the network cuts them up", () => {
  const said = [];
  const read = createLineReader((message) => said.push(nvdaPhrase(message)));
  const speak = (...sequence) =>
    `${JSON.stringify({ type: "speak", sequence })}\n`;
  const both =
    speak("Page saved ") + speak("Edit", ["PitchCommand", {}], "button");
  read(both.slice(0, 20));
  read(both.slice(20));
  read(`{"type":"cancel"}\nnot json\n`);
  assert.deepEqual(said, ["Page saved", "Edit button", ""]);
});

test("knows the keys the tasks press and type, for NVDA", () => {
  assert.deepEqual(
    chord("ctrl+shift+s").map(([key]) => key),
    [162, 160, 83],
  );
  assert.deepEqual(
    strokes("a B-").map((keys) => keys.map(([key]) => key)),
    [[65], [32], [160, 66], [189]],
  );
  assert.throws(() => chord("Hyper"), /No key for "Hyper"/);
  for (const step of TASKS.flatMap((task) => task.steps)) {
    for (const key of [].concat(step.press || step.by || [])) chord(key);
    const text =
      typeof step.type === "function" ? step.type({}) : step.type || "";
    strokes(text);
  }
});

test("checks for words in any case, or a pattern", () => {
  const heard = ["Enhanced image added", "Browse mode"];
  assert.deepEqual(
    check(heard, { says: ["enhanced IMAGE", /added/g], never: ["false"] }),
    { missing: [], unwanted: [] },
  );
  assert.deepEqual(check(heard, { says: ["Saved"], never: ["browse"] }), {
    missing: ["Saved"],
    unwanted: ["browse"],
  });
});

test("counts words, not separators", () => {
  assert.equal(countWords(["Step 1 of 5", "•", "École ouverte"]), 6);
});

test("the report says whether HAX said it at all", () => {
  const step = {
    step: "press Return",
    keys: 1,
    words: 0,
    reached: true,
    unwanted: [],
    spoken: [],
  };
  const silent = { steps: [{ ...step, missing: ["Saved"], live: [] }] };
  const dropped = {
    steps: [{ ...step, missing: ["Saved"], live: ["div (polite): Saved"] }],
  };
  assert.doesNotMatch(findings(silent)[0], /live region/);
  assert.match(findings(dropped)[0], /live region/);
  assert.match(
    toMarkdown({
      reader: "Orca",
      results: [{ title: "Save", finished: true, ...silent }],
      skipped: ["Publish"],
    }),
    /\| Save \| Yes \| 1 \| 0 \| 1 \|\n\| Publish \| Not run/,
  );
});

test("a task brings along the ones it needs, in order", () => {
  const ids = (list) => list.map((task) => task.id);
  assert.deepEqual(ids(pickTasks(["add-page"])), [
    "sign-in",
    "open-site",
    "add-page",
  ]);
  assert.deepEqual(ids(pickTasks([])), ids(TASKS));
  assert.throws(() => pickTasks(["nope"]), /No task called nope/);
});

test("every task is well formed", () => {
  const kinds = ["press", "type", "to", "visit", "reload", "fromStart"];
  for (const task of TASKS) {
    assert.ok(task.id && task.title && task.steps.length, task.id);
    if (task.needs) {
      const before = TASKS.slice(0, TASKS.indexOf(task));
      assert.ok(before.some((other) => other.id === task.needs));
    }
    for (const step of task.steps) {
      assert.equal(kinds.filter((kind) => kind in step).length, 1, task.id);
    }
  }
});
