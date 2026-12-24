"use strict";

const total = (steps, field) =>
  steps.reduce((sum, step) => sum + step[field], 0);
const quoted = (list) => list.map((text) => `"${text}"`).join(", ");

// The findings: what someone should have heard and didn't, or the reverse.
function findings(result) {
  const list = [];
  for (const step of result.steps) {
    const at = `**${step.step}**`;
    if (!step.reached) {
      list.push(`${at}: never heard it in ${step.keys} key presses`);
    }
    for (const want of step.missing) {
      // was it put in a live region and not passed on, or never said at all?
      const shown = step.live.some((text) =>
        text.toLowerCase().includes(want.toLowerCase()),
      );
      list.push(
        `${at}: did not hear "${want}"${shown ? " (HAX did put it in a live region)" : ""}`,
      );
    }
    if (step.unwanted.length) {
      list.push(`${at}: should not have heard ${quoted(step.unwanted)}`);
    }
  }
  return list;
}

function toMarkdown({ reader, results, skipped = [] }) {
  const lines = [
    `## Screen reader tasks: ${reader} and Chrome`,
    "",
    "| Task | Finished | Keys | Words heard | Findings |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const result of results) {
    lines.push(
      `| ${result.title} | ${result.finished ? "Yes" : "**No**"} | ${total(result.steps, "keys")} | ${total(result.steps, "words")} | ${findings(result).length} |`,
    );
  }
  for (const title of skipped) lines.push(`| ${title} | Not run | | | |`);
  for (const result of results) {
    const list = findings(result);
    if (!list.length) continue;
    lines.push("", `### ${result.title}`, "");
    for (const item of list) lines.push(`- ${item}`);
  }
  return `${lines.join("\n")}\n`;
}

// Everything, in order, for whoever has to work out why.
function toTranscript(results) {
  const lines = ["# What was heard"];
  for (const result of results) {
    lines.push("", `## ${result.title}`);
    for (const step of result.steps) {
      lines.push("", `### ${step.step}`, "");
      if (step.why) lines.push(`_${step.why}_`, "");
      lines.push(
        `- Heard: ${step.spoken.join(" | ") || "(silence)"}`,
        `- Focus: \`${step.focus}\``,
      );
      for (const text of step.live) lines.push(`- Live region: ${text}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

module.exports = { toMarkdown, toTranscript, findings };
