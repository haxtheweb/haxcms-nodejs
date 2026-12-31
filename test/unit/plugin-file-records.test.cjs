"use strict";

// What a plugin reads as `file` records (haxcms-plugins spec/13, entities.list; haxtheweb/issues#3595) is the site's
// own file index on a REAL site: only the fields the spec names, followed when the index changes, and never written.
// Mirrors haxcms-php PluginFileRecordsTest.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-files-"));
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
HAXCMS.configDirectory = path.join(testRoot, "_config");
fs.ensureDirSync(HAXCMS.configDirectory);

test.after(() => {
  fs.removeSync(testRoot);
});

const A = "f0000000-0000-4000-8000-000000000001";
const B = "f0000000-0000-4000-8000-000000000002";
const record = (uuid, name) => ({
  uuid,
  path: `files/${name}`,
  name,
  mimetype: "image/png",
  size: 10,
  dateCreated: 1767225600,
  width: null,
  fullUrl: `/var/www/sites/x/files/${name}`,
});
const write = (index, files) =>
  fs.outputJsonSync(index, {
    schema: "HAXCMS-FILE-SCHEMA-V1",
    data: { files },
  });

async function hostFor(name) {
  const site = await HAXCMS.loadSite(name, true);
  const { HaxcmsPluginHost } = await import(
    "../../src/lib/plugins/HaxcmsPluginHost.mjs"
  );
  const host = new HaxcmsPluginHost({
    site,
    root: fs.mkdtempSync(path.join(testRoot, "stores-")),
  });
  return { host, index: path.join(site.siteDirectory, "files", "files.json") };
}

test("file records are the site's file index, with only the fields the spec names", async () => {
  const { host, index } = await hostFor("files-demo");
  write(index, [record(A, "a.png"), { name: "no uuid" }, null]);
  assert.deepEqual(host.listRecords("file"), [
    {
      uuid: A,
      path: "files/a.png",
      name: "a.png",
      mimetype: "image/png",
      size: 10,
      dateCreated: 1767225600,
    },
  ]);
  assert.equal(host.recordOf("file", A).name, "a.png");
  assert.equal(host.recordOf("file", B), null);

  // the same engine follows an upload
  write(index, [record(A, "a.png"), record(B, "b.png")]);
  assert.deepEqual(
    host.listRecords("file").map((f) => f.name),
    ["a.png", "b.png"],
  );
});

test("a missing or broken file index lists nothing and is left as it is", async () => {
  const { host, index } = await hostFor("files-broken");
  fs.removeSync(index);
  assert.deepEqual(host.listRecords("file"), []);
  assert.equal(fs.existsSync(index), false);
  fs.outputFileSync(index, "{ not json");
  assert.deepEqual(host.listRecords("file"), []);
  assert.equal(fs.readFileSync(index, "utf8"), "{ not json");
});

test("template records are the site's own, read only and without their content", async () => {
  const { host } = await hostFor("templates-demo");
  assert.deepEqual(host.listRecords("template"), []);
  const id = "a0000000-0000-4000-8000-000000000001";
  const metadata = { templateType: "page", tags: ["Lab"] };
  fs.outputJsonSync(
    path.join(host.site.path, "_config", "entities", "templates.json"),
    { items: [{ id, title: "Lesson", metadata, content: "x" }] },
  );
  assert.deepEqual(host.listRecords("template"), [
    { id, title: "Lesson", metadata },
  ]);
  assert.equal(host.recordOf("template", id).title, "Lesson");
  const plugin = { id: "x", manifest: { capabilities: ["site:write"] } };
  // the read-only rule is the engine's, so it holds once the spec copy has it
  if (typeof host.entityViewFields === "function")
    assert.throws(
      () => host.requireCap(plugin, "template", "write"),
      /read only/,
    );
});
