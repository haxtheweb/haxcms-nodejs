"use strict";

// Saving one page by its values (haxtheweb/issues#3483).
//
// test/conformance/entities/item-save.json is this repo's copy of
// https://github.com/haxtheweb/json-outline-schema/blob/master/conformance/entities/item-save.json.
// haxcms-php runs the same cases (tests/Unit/ItemSaveConformanceTest.php).
process.env.VERCEL_ENV = "1";
process.env.haxcms_middleware = "node-cli";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const { HAXCMSSite } = require("../../src/lib/HAXCMS.js");
const JSONOutlineSchema = require("../../src/lib/JSONOutlineSchema.js");
const { saveItem } = require("../../src/lib/nodeDetailOperations.js");
const { planItemSave } = require("../../src/lib/itemSave.js");
const doc = require("../conformance/entities/item-save.json");

const clone = (value) => JSON.parse(JSON.stringify(value));

function makeSite(platform) {
  const site = new HAXCMSSite();
  site.manifest = new JSONOutlineSchema();
  site.manifest.items = clone(doc.items);
  site.manifest.metadata = {
    site: { updated: 0, settings: { pathauto: true } },
    platform: { features: platform || {} },
  };
  site.writes = [];
  site.manifest.save = async () => {
    site.writes.push("save");
  };
  site.updateAlternateFormats = async () => {};
  site.gitCommit = async (message) => {
    site.writes.push(message);
  };
  site.getPageContent = async () => "";
  return site;
}

function assertHolds(actual, expected, where) {
  for (const [key, value] of Object.entries(expected)) {
    if (value && typeof value === "object") {
      assertHolds(actual[key] || {}, value, `${where}.${key}`);
    } else {
      assert.equal(actual[key] ?? null, value, `${where}.${key}`);
    }
  }
}

describe("conformance: saving one page", () => {
  for (const c of doc.cases) {
    test(`${c.id} ${c.title}`, async () => {
      const site = makeSite(c.platform);
      if (c.expect.error) {
        await assert.rejects(saveItem(site, c.page, c.changes), (e) => {
          assert.equal(e.status, c.expect.error.status);
          assert.equal(e.field || "", c.expect.error.field);
          assert.equal(e.reason || "", c.expect.error.reason);
          return true;
        });
        assert.deepEqual(clone(site.manifest.items), doc.items);
        assert.deepEqual(site.writes, []);
        return;
      }
      const planned = planItemSave(
        site.manifest.items,
        site.loadNode(c.page),
        c.changes,
        (slug) => slug,
      );
      assert.deepEqual(
        planned.map((step) => step.operation),
        c.expect.operations,
      );
      await saveItem(site, c.page, c.changes);
      // one write and one commit, however many values changed
      assert.equal(site.writes.length, c.expect.operations.length ? 2 : 0);
      for (const [id, expected] of Object.entries(c.expect.pages)) {
        assertHolds(site.loadNode(id), expected, id);
      }
      // saving it again changes nothing more
      site.writes.length = 0;
      await saveItem(site, c.page, c.changes);
      assert.deepEqual(site.writes, []);
    });
  }
});

test("a plugin sees the page before and after, and can refuse", async () => {
  const site = makeSite();
  let seen;
  const refused = await saveItem(
    site,
    "b",
    { title: "New", tags: "x" },
    {
      beforeSave: async (page, previous, operation) => {
        seen = { now: page.title, was: previous.title, operation };
        return { veto: { status: 409, message: "no" } };
      },
    },
  );
  assert.deepEqual(seen, { now: "New", was: "Beta", operation: null });
  assert.equal(refused.veto.message, "no");
  assert.deepEqual(site.writes, []);
});

test("one change is named in Page history, several are page details", async () => {
  const one = makeSite();
  await saveItem(one, "b", { title: "New" });
  assert.equal(one.writes[1], "Page renamed: New");
  const more = makeSite();
  await saveItem(more, "b", { title: "New", tags: "x" });
  assert.equal(more.writes[1], "Page details updated: New");
});
