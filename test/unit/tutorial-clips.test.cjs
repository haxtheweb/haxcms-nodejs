"use strict";

// The tutorial clips' shape and their captions (haxtheweb/issues#3474).
// Recording needs a browser and ffmpeg (npm run tutorials:record); these
// checks don't, so a malformed clip or caption file fails here first.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { toWebVTT, stamp } = require("../tutorials/lib/captions.cjs");
const { loadEras, pickEra } = require("../tutorials/lib/eras.cjs");

const CLIPS = path.join(__dirname, "..", "tutorials", "clips");

test("every clip has an id, a title, a kind and captioned steps", () => {
  const files = fs.readdirSync(CLIPS).filter((f) => f.endsWith(".cjs"));
  assert.ok(files.length > 0, "at least one clip");
  const ids = new Set();
  for (const f of files) {
    const clip = require(path.join(CLIPS, f));
    assert.match(clip.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, f + ": kebab-case id");
    assert.equal(f, clip.id + ".cjs", "file named for its id");
    assert.ok(!ids.has(clip.id), "unique id " + clip.id);
    ids.add(clip.id);
    assert.ok(clip.title, clip.id + ": a title");
    assert.ok(["feature", "element"].includes(clip.kind), clip.id + ": kind");
    if (clip.kind === "element") {
      assert.ok(clip.element, clip.id + ": names its element");
    }
    assert.ok(clip.steps.length > 0, clip.id + ": steps");
    for (const step of clip.steps) {
      assert.ok(
        step.caption && step.caption.trim(),
        "every step has a caption",
      );
      assert.equal(typeof step.run, "function", "every step runs");
    }
  }
});

test("captions are WebVTT, one cue per step", () => {
  assert.equal(stamp(0), "00:00:00.000");
  assert.equal(stamp(3723004), "01:02:03.004");
  const vtt = toWebVTT([
    { text: "Select Edit", start: 3000, end: 5500 },
    { text: "no time", start: 5500, end: 5500 },
    { text: "a --> b\nc", start: 5500, end: 8000 },
  ]);
  assert.equal(
    vtt,
    [
      "WEBVTT",
      "",
      "1",
      "00:00:03.000 --> 00:00:05.500",
      "Select Edit",
      "",
      "2",
      "00:00:05.500 --> 00:00:08.000",
      "a -> b c",
      "",
    ].join("\n"),
  );
});

test("eras come from the era contract registry", async () => {
  const eras = await loadEras();
  assert.ok(eras.length > 5, "the registry's eras");
  for (const e of eras) {
    assert.ok(e.id && e.label && e.when && e.phrase, e.id);
    assert.ok(e.palette.bg && e.palette.ink && e.palette.accent, e.id);
    assert.ok(e.innovation && e.innovation.now, e.id + ": innovation.now");
  }
  assert.equal((await pickEra("egypt")).label, "Egypt");
  await assert.rejects(() => pickEra("nowhere"), /no era nowhere/);
});
