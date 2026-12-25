"use strict";

// Replay the screen reader tasks and report what was heard
// (npm run test:screen-reader). No AI: keys in, phrases out.
//
//   node test/screen-reader/run.cjs [task ...]
//     --webcomponents <dir>  elements from a webcomponents checkout
//     --out <dir>            where results go (test/screen-reader/results)
//     --check                exit 1 when a task isn't finished or a phrase is
//                            missing or shouldn't be there
//     --list                 name the tasks and stop

const { parseArgs } = require("util");
const fs = require("fs-extra");
const path = require("path");
const TASKS = require("./tasks/index.cjs");
const { startSession, doStep } = require("./lib/session.cjs");
const { toMarkdown, toTranscript } = require("./lib/report.cjs");

// The tasks asked for, and whatever each one needs done first.
function pickTasks(ids, tasks = TASKS) {
  const unknown = ids.filter((id) => !tasks.some((task) => task.id === id));
  if (unknown.length) throw new Error(`No task called ${unknown.join(", ")}`);
  const wanted = new Set(ids.length ? ids : tasks.map((task) => task.id));
  for (const id of wanted) {
    const { needs } = tasks.find((task) => task.id === id);
    if (needs) wanted.add(needs);
  }
  return tasks.filter((task) => wanted.has(task.id));
}

async function runTask(session, task, out) {
  const result = { id: task.id, title: task.title, finished: false, steps: [] };
  let lost = false;
  if (task.setup) await task.setup(session);
  for (const step of task.steps) {
    const heard = await doStep(session, step);
    result.steps.push(heard);
    process.stdout.write(
      `  ${heard.missing.length || heard.unwanted.length || !heard.reached ? "✖" : "✔"} ${heard.step}\n`,
    );
    if (!heard.reached) {
      lost = true;
      await session.chrome.screenshot(path.join(out, `${task.id}.png`));
      break;
    }
  }
  result.finished = !lost && (task.done ? await task.done(session) : true);
  if (task.after) await task.after(session);
  return result;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      webcomponents: { type: "string" },
      out: { type: "string", default: path.join(__dirname, "results") },
      check: { type: "boolean", default: false },
      list: { type: "boolean", default: false },
    },
  });
  const tasks = pickTasks(positionals);
  if (values.list) {
    for (const task of tasks) console.log(`${task.id}  ${task.title}`);
    return true;
  }
  const out = path.resolve(values.out);
  await fs.emptyDir(out);
  const session = await startSession({ webcomponents: values.webcomponents });
  const results = [];
  const skipped = [];
  try {
    for (const task of tasks) {
      // it starts where the one it needs should have ended
      const before = results.find((result) => result.id === task.needs);
      if (task.needs && !(before && before.finished)) {
        skipped.push(task.title);
        continue;
      }
      console.log(task.title);
      results.push(await runTask(session, task, out));
    }
  } finally {
    await session.stop();
  }
  const report = toMarkdown({
    reader: session.reader.name,
    results,
    skipped,
  });
  await fs.writeJson(path.join(out, "results.json"), results, { spaces: 2 });
  await fs.writeFile(path.join(out, "report.md"), report);
  await fs.writeFile(path.join(out, "transcript.md"), toTranscript(results));
  console.log(`\n${report}\nResults: ${out}`);
  return (
    !skipped.length &&
    results.every(
      (task) =>
        task.finished &&
        task.steps.every(
          (step) => !step.missing.length && !step.unwanted.length,
        ),
    )
  );
}

if (require.main === module) {
  main().then(
    (ok) => process.exit(ok || !process.argv.includes("--check") ? 0 : 1),
    (error) => {
      console.error(error.message);
      process.exit(2);
    },
  );
}

module.exports = { pickTasks };
