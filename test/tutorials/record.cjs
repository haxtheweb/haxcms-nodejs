#!/usr/bin/env node
"use strict";

// Record HAX tutorial clips (haxtheweb/issues#3474).
//
//   node test/tutorials/record.cjs [clip ...] [--era <id>] [--out <dir>]
//
// Each clip boots an isolated HAXcms (the e2e harness), signs in, opens a
// site in the editor, then records its steps: a Future Traveler title card,
// then each step with a written caption. Out come <clip>.webm, <clip>.vtt
// and an entry in manifest.json (era, when, what it was made from). No
// voiceover. Video files are never committed; they go to the out folder
// (test/tutorials/out by default, ignored by git) for the upload job.
//
// A clip that can't be recorded fails the run: every clip is also an
// end-to-end test of what it shows.

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { openEditor } = require("./lib/open-editor.cjs");
const { installFrame, hideCard, showCaption } = require("./lib/frame.cjs");
const { toWebVTT } = require("./lib/captions.cjs");
const { pickEra } = require("./lib/eras.cjs");

const CLIPS_DIR = path.join(__dirname, "clips");
const CARD_MS = 3000;
const STEP_HOLD_MS = 1500;

function args(argv) {
  const out = { clips: [], era: null, out: path.join(__dirname, "out") };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--era") {
      out.era = argv[++i];
    } else if (argv[i] === "--out") {
      out.out = path.resolve(argv[++i]);
    } else {
      out.clips.push(argv[i]);
    }
  }
  return out;
}

function allClips() {
  return fs
    .readdirSync(CLIPS_DIR)
    .filter((f) => f.endsWith(".cjs"))
    .map((f) => require(path.join(CLIPS_DIR, f)));
}

function gitHead() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: path.join(__dirname, "..", ".."),
    })
      .toString()
      .trim();
  } catch {
    return "";
  }
}

// A screencast's WebM is written as it streams, so its header has no
// duration; copying it once through ffmpeg (no re-encode) writes one, which
// players and uploads want.
function finishVideo(file) {
  const tmp = file.replace(/\.webm$/, ".tmp.webm");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-i", file, "-c", "copy", tmp]);
  fs.renameSync(tmp, file);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function recordClip(clip, opts) {
  const era = await pickEra(opts.era);
  const session = await openEditor();
  const { page, collector } = session;
  const file = path.join(opts.out, clip.id + ".webm");
  const cues = [];
  let recorder = null;
  try {
    await page.evaluate(installFrame, {
      title: clip.title,
      eraLabel: era.label,
      eraWhen: era.when,
      phrase: era.phrase,
      palette: era.palette,
    });
    recorder = await page.screencast({ path: file });
    const t0 = Date.now();
    await sleep(CARD_MS);
    await page.evaluate(hideCard);
    await sleep(400);
    for (const step of clip.steps) {
      const start = Date.now() - t0;
      await page.evaluate(showCaption, step.caption);
      await step.run({ page, collector, era });
      await sleep(step.hold || STEP_HOLD_MS);
      cues.push({ text: step.caption, start, end: Date.now() - t0 });
    }
    await page.evaluate(showCaption, "");
    await sleep(300);
  } finally {
    if (recorder) {
      await recorder.stop();
    }
    await session.close();
  }
  finishVideo(file);
  fs.writeFileSync(path.join(opts.out, clip.id + ".vtt"), toWebVTT(cues));
  return {
    id: clip.id,
    title: clip.title,
    kind: clip.kind,
    element: clip.element || null,
    era: { id: era.id, label: era.label },
    video: clip.id + ".webm",
    captions: clip.id + ".vtt",
    durationMs: cues.length ? cues[cues.length - 1].end : 0,
    recordedAt: new Date().toISOString(),
    haxcmsNodejs: gitHead(),
  };
}

async function main() {
  const opts = args(process.argv.slice(2));
  fs.mkdirSync(opts.out, { recursive: true });
  const clips = allClips().filter(
    (c) => !opts.clips.length || opts.clips.includes(c.id),
  );
  if (!clips.length) {
    throw new Error("no clips match " + opts.clips.join(", "));
  }
  const manifestFile = path.join(opts.out, "manifest.json");
  let manifest = { clips: {} };
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  } catch {
    /* a first run */
  }
  let failed = 0;
  for (const clip of clips) {
    process.stdout.write("[tutorials] recording " + clip.id + "\n");
    try {
      const entry = await recordClip(clip, opts);
      manifest.clips[clip.id] = { ...manifest.clips[clip.id], ...entry };
      process.stdout.write(
        "[tutorials] " +
          clip.id +
          ": " +
          entry.era.label +
          ", " +
          Math.round(entry.durationMs / 1000) +
          "s\n",
      );
    } catch (e) {
      failed++;
      process.stderr.write(
        "[tutorials] " + clip.id + " failed: " + (e && e.stack) + "\n",
      );
    }
  }
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  process.stderr.write("[tutorials] " + (e && e.stack) + "\n");
  process.exitCode = 1;
});
