"use strict";

// No API answer says where HAXcms is installed (haxtheweb/issues#3570).
// test/api-conformance/path-leaks.conformance.test.cjs asks every route;
// these are the two places that did.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const JSONOutlineSchema = require("../../src/lib/JSONOutlineSchema.js");
const { shownFolder } = require("../../src/lib/systemStatus.js");

test("an outline never says where its file is", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-path-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outline = new JSONOutlineSchema();
  outline.file = path.join(dir, "site.json");
  outline.title = "Demo";
  assert.ok(!JSON.stringify({ data: outline }).includes(path.basename(dir)));
  assert.ok(!("file" in { ...outline }));
  // still where it saves to, twice, and still not in what it saves
  await outline.save();
  await outline.save();
  const saved = JSON.parse(fs.readFileSync(outline.file, "utf8"));
  assert.equal(saved.title, "Demo");
  assert.deepEqual(
    Object.keys(saved),
    Object.keys(JSON.parse(JSON.stringify(outline))),
    "everything else is answered as before",
  );
  await outline.load(outline.file);
  assert.ok(!JSON.stringify(outline).includes(path.basename(dir)));
});

test("status names folders from the HAXcms folder", () => {
  const root = path.resolve("/srv/www/haxcms");
  assert.equal(shownFolder(path.join(root, "_config"), root), "_config");
  assert.equal(
    shownFolder(path.join(root, "_config", "user", "files"), root),
    "_config/user/files",
  );
  assert.equal(shownFolder("/home/pat/.haxcms/_config", root), "_config");
  assert.equal(shownFolder("/srv/www/haxcms-two/_config", root), "_config");
});
