"use strict";

// Plugin records on the plugin entity (haxtheweb/issues#3465 Phase 1B):
// lib/plugins/pluginRecords.js. Mirrored in haxcms-php
// tests/Unit/PluginRecordsTest.php; the same cases, the same ids.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const records = require("../../src/lib/plugins/pluginRecords.js");

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-records-"));
  const configDir = path.join(root, "_config");
  fs.ensureDirSync(configDir);
  const siteDirectory = path.join(root, "_sites", "one");
  fs.ensureDirSync(siteDirectory);
  const site = { siteDirectory, id: "0d2f5a52-8a0b-4cb7-9d1e-7d1d7f0c2a11" };
  t.after(() => fs.removeSync(root));
  return { root, configDir, site };
}

test("PR-01 enable writes one record at system scope", async (t) => {
  const { configDir } = setup(t);
  await records.markEnabled(configDir, null, "logging", {
    version: "1.2.0",
    by: "admin",
  });
  const doc = JSON.parse(
    fs.readFileSync(path.join(configDir, "plugins", "logging.json"), "utf8"),
  );
  assert.equal(doc.enabled, true);
  assert.equal(doc.version, "1.2.0");
  assert.equal(doc.by, "admin");
  assert.ok(Date.parse(doc.enabledAt));
  assert.deepEqual(records.enabledIds(configDir, null), ["logging"]);
});

test("PR-02 a site's record is private: siteData/<uuid>/plugins, nothing in the site folder", async (t) => {
  const { configDir, site } = setup(t);
  await records.markEnabled(configDir, site, "poll", { version: "1.0.0" });
  assert.ok(
    fs.existsSync(
      path.join(configDir, "siteData", site.id, "plugins", "poll.json"),
    ),
  );
  assert.ok(!fs.existsSync(path.join(site.siteDirectory, "_config")));
  assert.deepEqual(records.enabledIds(configDir, site), ["poll"]);
  assert.deepEqual(records.enabledIds(configDir, null), []);
});

test("PR-03 enabling one plugin never rewrites another's record", async (t) => {
  const { configDir } = setup(t);
  await records.markEnabled(configDir, null, "alpha", { version: "1" });
  const file = path.join(configDir, "plugins", "alpha.json");
  const before = fs.readFileSync(file, "utf8");
  const mtime = fs.statSync(file).mtimeMs;
  await records.markEnabled(configDir, null, "beta", { version: "1" });
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.deepEqual(records.enabledIds(configDir, null), ["alpha", "beta"]);
});

test("PR-04 disable keeps the settings, so enabling again finds them", async (t) => {
  const { configDir } = setup(t);
  await records.markEnabled(configDir, null, "logging", { version: "1" });
  await records.saveSettings(configDir, null, "logging", { level: "warn" });
  await records.markDisabled(configDir, null, "logging");
  assert.deepEqual(records.read(configDir, null, "logging"), {
    enabled: false,
    settings: { level: "warn" },
  });
  assert.deepEqual(records.enabledIds(configDir, null), []);
  await records.markEnabled(configDir, null, "logging", { version: "1" });
  assert.deepEqual(records.settingsOf(configDir, null, "logging"), {
    level: "warn",
  });
});

test("PR-05 settings without an enable make a record that is not enabled", async (t) => {
  const { configDir, site } = setup(t);
  await records.saveSettings(configDir, site, "poll", { question: "Why?" });
  assert.deepEqual(records.read(configDir, site, "poll"), {
    settings: { question: "Why?" },
  });
  assert.deepEqual(records.enabledIds(configDir, site), []);
  await records.saveSettings(configDir, site, "poll", {});
  assert.deepEqual(records.read(configDir, site, "poll"), {});
});

test("PR-06 a record that is not the plugin record shape is refused and nothing is written", async (t) => {
  const { configDir } = setup(t);
  await records.markEnabled(configDir, null, "logging", { version: "1" });
  const file = path.join(configDir, "plugins", "logging.json");
  const before = fs.readFileSync(file, "utf8");
  await assert.rejects(
    records.saveSettings(configDir, null, "logging", "not an object"),
  );
  await assert.rejects(
    records.markEnabled(configDir, null, "logging", {
      version: "x".repeat(65),
    }),
  );
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("PR-07 ids that are not machine names reach nothing", async (t) => {
  const { configDir } = setup(t);
  assert.equal(records.read(configDir, null, "../etc"), null);
  assert.equal(records.secretsFile(configDir, null, "../etc"), null);
  await assert.rejects(records.markEnabled(configDir, null, "../etc"));
  await assert.rejects(records.markEnabled(configDir, null, "Logging"));
});

test("PR-08 a site id claimed by another site folder reads no records and cannot write any", async (t) => {
  const { configDir, site } = setup(t);
  await records.markEnabled(configDir, site, "poll", { version: "1" });
  const twinDirectory = path.join(path.dirname(site.siteDirectory), "twin");
  fs.ensureDirSync(twinDirectory);
  const twin = { siteDirectory: twinDirectory, id: site.id };
  assert.deepEqual(records.enabledIds(configDir, twin), []);
  assert.equal(records.read(configDir, twin, "poll"), null);
  assert.equal(records.secretsFile(configDir, twin, "poll"), null);
  assert.equal(records.siteDataDirectory(configDir, twin), null);
  await assert.rejects(records.markEnabled(configDir, twin, "poll"));
});

test("PR-09 secrets are never part of a record: their own file, beside the site's records", (t) => {
  const { configDir, site } = setup(t);
  assert.equal(
    records.secretsFile(configDir, null, "stripe"),
    path.join(configDir, "plugins", "secrets", "stripe.json"),
  );
  assert.equal(
    records.secretsFile(configDir, site, "stripe"),
    path.join(configDir, "siteData", site.id, "plugins", "stripe.secrets.json"),
  );
});

test("PR-10 files in the records folder that are not plugin records are not listed", async (t) => {
  const { configDir } = setup(t);
  const dir = path.join(configDir, "plugins");
  fs.ensureDirSync(path.join(dir, "secrets"));
  fs.writeFileSync(path.join(dir, "plugins.yaml"), "version: 1\n");
  fs.writeFileSync(path.join(dir, ".rate.json"), "{}");
  fs.writeFileSync(path.join(dir, "secrets", "x.json"), "{}");
  await records.markEnabled(configDir, null, "logging", { version: "1" });
  assert.deepEqual(Object.keys(records.all(configDir, null)), ["logging"]);
});

test("PR-11 a record keeps the enable choices it was turned on with; disable clears them, settings stay", async (t) => {
  const { configDir, site } = setup(t);
  await records.markEnabled(configDir, site, "remix-button", {
    version: "0.1.0",
    options: { region: "footerSecondary" },
  });
  assert.deepEqual(records.optionsOf(configDir, site, "remix-button"), {
    region: "footerSecondary",
  });
  await records.saveSettings(configDir, site, "remix-button", { a: "b" });
  await records.markDisabled(configDir, site, "remix-button");
  assert.equal(records.optionsOf(configDir, site, "remix-button"), null);
  assert.deepEqual(records.settingsOf(configDir, site, "remix-button"), {
    a: "b",
  });
  // enabled again with no choices: none on the record
  await records.markEnabled(configDir, site, "remix-button", {
    version: "0.1.0",
  });
  assert.equal(records.optionsOf(configDir, site, "remix-button"), null);
});

test("a static copy being built reads what the site it was copied from has on (haxtheweb/issues#3596)", async (t) => {
  const { root, configDir, site } = setup(t);
  await records.markEnabled(configDir, site, "poll", { version: "1.0.0" });
  const copy = { siteDirectory: path.join(root, "one-static"), id: site.id };
  fs.ensureDirSync(copy.siteDirectory);
  // another folder with the same id has no records
  assert.deepEqual(records.enabledIds(configDir, copy), []);
  copy.recordsDirectory = site.siteDirectory;
  assert.deepEqual(records.enabledIds(configDir, copy), ["poll"]);
});
