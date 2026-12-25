"use strict";

// What the screen reader said, and whether it was the right thing. Nothing
// here knows which screen reader it was, except the parts that read its words.

// Orca writes every phrase to its debug file as
//   SPEECH OUTPUT: 'Page title entry.' {...voice...}
function parseOrcaSpeech(log) {
  const phrases = [];
  for (const line of String(log || "").split("\n")) {
    const at = line.indexOf("SPEECH OUTPUT: '");
    if (at === -1) continue;
    const said = line
      .slice(at + "SPEECH OUTPUT: '".length)
      // the voice after the closing quote; a phrase may hold quotes itself
      .replace(/'(?: (?:[[{]|None).*)?$/, "")
      .trim();
    if (said) phrases.push(said);
  }
  return phrases;
}

// NVDA sends one JSON message a line. A chunk off the network can hold
// several, or part of one.
function createLineReader(onMessage) {
  let rest = "";
  return (chunk) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let message = null;
      try {
        message = JSON.parse(line);
      } catch {
        continue; // not for us
      }
      onMessage(message);
    }
  };
}

// The words in a speak message. Its sequence also holds commands (pitch,
// language), which are arrays.
function nvdaPhrase(message) {
  if (!message || message.type !== "speak") return "";
  return (message.sequence || [])
    .filter((part) => typeof part === "string")
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

// A phrase to look for is text (any case) or a RegExp. Match a few key words,
// not a whole transcript: each screen reader words things its own way.
function heard(phrases, wanted) {
  const all = phrases.join(" | ");
  return wanted instanceof RegExp
    ? new RegExp(wanted.source, wanted.flags.replace("g", "")).test(all)
    : all.toLowerCase().includes(String(wanted).toLowerCase());
}

function check(phrases, { says = [], never = [] } = {}) {
  return {
    missing: says.filter((want) => !heard(phrases, want)).map(String),
    unwanted: never.filter((bad) => heard(phrases, bad)).map(String),
  };
}

// Words, for counting how much a person has to sit through.
function countWords(phrases) {
  return phrases
    .join(" ")
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

module.exports = {
  parseOrcaSpeech,
  createLineReader,
  nvdaPhrase,
  heard,
  check,
  countWords,
};
