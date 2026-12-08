"use strict";

// WebVTT from a clip's steps: one cue per caption, from when its step began
// to when the next one did (haxtheweb/issues#3474). Times are milliseconds
// from the start of the recording.

function stamp(ms) {
  const t = Math.max(0, Math.round(ms));
  const h = Math.floor(t / 3600000);
  const m = Math.floor((t % 3600000) / 60000);
  const s = Math.floor((t % 60000) / 1000);
  const f = t % 1000;
  const pad = (n, w) => String(n).padStart(w, "0");
  return pad(h, 2) + ":" + pad(m, 2) + ":" + pad(s, 2) + "." + pad(f, 3);
}

// cues: [{text, start, end}] -> a WebVTT file's text
function toWebVTT(cues) {
  const lines = ["WEBVTT", ""];
  cues
    .filter((c) => c.text && c.end > c.start)
    .forEach((c, i) => {
      lines.push(String(i + 1));
      lines.push(stamp(c.start) + " --> " + stamp(c.end));
      // a caption line never starts a new cue by accident
      lines.push(String(c.text).replace(/-->/g, "->").replace(/\n+/g, " "));
      lines.push("");
    });
  return lines.join("\n");
}

module.exports = { toWebVTT, stamp };
