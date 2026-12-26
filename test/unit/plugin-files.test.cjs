"use strict";

// Which files are a plugin's, and which are taken away with it
// (src/lib/plugins/pluginFiles.js). Turning one on and off over HTTP is in
// app-server-multisite and app-server-single-site. Mirrors haxcms-php
// tests/Unit/PluginFilesTest.php.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const {
  pluginMayOwn,
  matches,
  fileFor,
  removePluginFiles,
} = require("../../src/lib/plugins/pluginFiles.js");

const plugin = (id, managedFiles, more = {}) => ({
  status: "active",
  manifest: { id, capabilities: ["output:managedFiles"], managedFiles },
  ...more,
});

function folder(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-plugin-files-"));
  t.after(() => fs.removeSync(dir));
  files.forEach((file) => fs.outputFileSync(path.join(dir, file), "x"));
  return dir;
}

test("what a plugin may own at all", () => {
  for (const file of ["events.ics", "data/list.json", "a.b.csv"]) {
    assert.equal(pluginMayOwn(file), true, file);
  }
  for (const file of [
    "",
    "events",
    ".env",
    "_config/a.json",
    "a/.git/x.json",
    "../a.json",
    "a//b.json",
    "a\\b.json",
    "a\0.json",
    "files/a.txt",
    "Files/a.txt",
    "pages/a/b.json",
    "custom/a.js",
    "x/a.json",
    "site.json",
    "RSS.xml",
    "index.html",
    "a.php",
    "a.PHP",
    "a.phtml",
    "a.php\n",
  ]) {
    assert.equal(pluginMayOwn(file), false, JSON.stringify(file));
  }
});

test("patterns match as writeManaged matches them", () => {
  assert.equal(matches("events-*.ics", "events-group-a.ics"), true);
  assert.equal(matches("events-*.ics", "events-a/b.ics"), false);
  assert.equal(matches("data/**", "data/a/b.json"), true);
  assert.equal(matches("a.ics", "abics"), false);
});

test("a file is found only for an active plugin that declares it and wrote it", (t) => {
  const dir = folder(t, ["day.ics", "other.ics", "site.json"]);
  const on = plugin("day", [{ path: "day.ics" }, "missing.ics", "site.json"]);
  assert.equal(fileFor(dir, [on], "/day.ics"), "day.ics");
  assert.equal(fileFor(dir, [on], "/missing.ics"), null);
  assert.equal(fileFor(dir, [on], "/other.ics"), null);
  assert.equal(fileFor(dir, [on], "/site.json"), null);
  assert.equal(
    fileFor(dir, [{ ...on, status: "available" }], "/day.ics"),
    null,
  );
  const unable = plugin("day", ["day.ics"]);
  unable.manifest.capabilities = [];
  assert.equal(fileFor(dir, [unable], "/day.ics"), null);
});

test("removing takes only its own, and leaves what another plugin declares", (t) => {
  const dir = folder(t, ["day.ics", "day-1.json", "shared.csv", "rss.xml"]);
  fs.symlinkSync(path.join(dir, "rss.xml"), path.join(dir, "day-2.json"));
  const off = plugin(
    "day",
    ["day.ics", "day-*.json", "shared.csv", "rss.xml"],
    {
      status: "available",
    },
  );
  const other = plugin("other", ["shared.csv"]);
  assert.deepEqual(removePluginFiles(dir, off, [off, other]), [
    "day-1.json",
    "day.ics",
  ]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [
    "day-2.json",
    "rss.xml",
    "shared.csv",
  ]);
});
