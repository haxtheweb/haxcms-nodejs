// Site settings conformance (haxtheweb/issues#3483).
//
// test/conformance/entities/site-settings.json is this repo's copy of
// https://github.com/haxtheweb/json-outline-schema/blob/master/conformance/entities/site-settings.json.
// haxcms-php runs the same cases (tests/Unit/SiteSettingsConformanceTest.php).
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const {
  applyForm,
  applySettings,
  readSettings,
} = require("../../src/lib/siteSettings.js");
const doc = require("../conformance/entities/site-settings.json");

const clone = (value) => JSON.parse(JSON.stringify(value));

describe("conformance: site settings", () => {
  for (const c of doc.cases) {
    test(`${c.id} ${c.title}`, () => {
      const before = c.manifest || doc.manifest;
      const site = { manifest: clone(before) };
      if (c.kind === "read") {
        assert.deepEqual(readSettings(site), c.expect.settings);
        return;
      }
      const run = () =>
        (c.kind === "form" ? applyForm : applySettings)(site, c.changes);
      if (c.expect.error) {
        assert.throws(run, (e) => {
          assert.equal(e.status, c.expect.error.status);
          assert.equal(e.setting, c.expect.error.setting);
          return true;
        });
        assert.deepEqual(site.manifest, before);
        return;
      }
      run();
      assert.deepEqual(site.manifest, c.expect.manifest);
    });
  }
});
