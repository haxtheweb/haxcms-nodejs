"use strict";

// What Reports keeps per site (haxtheweb/issues#3574):
// src/lib/insightsStore.js and GET/PATCH x/api/v1/site/insights, POST
// x/api/v1/site/insights/scans (src/siteRoutes/v1/insights.js). The record
// lives in the private config cascade (<config>/siteData/<siteUuid>/
// insights.json); only known settings and totals in range are kept.
// Mirrors haxcms-php tests/Unit/InsightsStoreTest.php.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const store = require("../../src/lib/insightsStore.js");
const routes = require("../../src/siteRoutes/v1/insights.js");

const SITE_ID = "8f1c2a3b-0000-4000-8000-123456789abc";
const DAY = 86400;
const NOON = 1764590400 + DAY / 2;

function tempConfig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-insights-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stubRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      return this;
    },
    send(value) {
      this.body = value;
      return this;
    },
    set() {
      return this;
    },
    setHeader() {
      return this;
    },
    type() {
      return this;
    },
  };
}

function useSite(t, configDir, id = SITE_ID) {
  const prev = HAXCMS.configDirectory;
  HAXCMS.configDirectory = configDir;
  t.after(() => {
    HAXCMS.configDirectory = prev;
  });
  t.mock.method(HAXCMS, "loadSite", async () => ({
    siteDirectory: configDir,
    name: "demo",
    manifest: { id, items: [], metadata: { site: { name: "demo" } } },
  }));
}

async function call(handler, method, body) {
  const res = stubRes();
  await handler(
    {
      method,
      headers: { "x-haxcms-site-token": "token", accept: "application/json" },
      query: {},
      params: {},
      body,
      originalUrl: "/_sites/demo/x/api/v1/site/insights",
      haxcmsSiteApiAuth: {
        authenticated: true,
        securityLevel: "authenticated-site",
        userName: "tester",
        siteName: "demo",
      },
    },
    res,
  );
  return { status: res.statusCode, body: res.body };
}

describe("insightsStore", () => {
  test("the record path stays under <config>/siteData for a usable UUID only", () => {
    assert.equal(
      store.recordPath("/tmp/c", SITE_ID),
      path.join("/tmp/c", "siteData", SITE_ID, "insights.json"),
    );
    for (const bad of ["", "../evil", "a/b", "..", "x".repeat(129), null]) {
      assert.equal(store.recordPath("/tmp/c", bad), null, String(bad));
    }
  });

  test("only known settings, as whole numbers in range or null", () => {
    for (const settings of [
      null,
      [],
      {},
      { nope: 1 },
      { reminderDays: 29 },
      { reminderDays: 3651 },
      { reminderDays: "90" },
      { reminderDays: 90.5 },
      { reminderDays: true },
      { __proto__x: 1 },
    ]) {
      assert.ok(
        store.validateSettings({ settings }).error,
        JSON.stringify(settings),
      );
    }
    assert.deepEqual(
      store.validateSettings({
        settings: { reminderDays: 90, rescanDays: null },
      }),
      { changes: { reminderDays: 90, rescanDays: null } },
    );
  });

  test("a change keeps the other settings, and null goes back to the default", (t) => {
    const config = tempConfig(t);
    store.saveSettings(config, SITE_ID, { reminderDays: 90, thinMaxWords: 60 });
    store.saveSettings(config, SITE_ID, { reminderDays: null, rescanDays: 7 });
    assert.deepEqual(store.readRecord(config, SITE_ID).settings, {
      thinMaxWords: 60,
      rescanDays: 7,
    });
  });

  test("very old is never sooner than old", (t) => {
    const config = tempConfig(t);
    store.saveSettings(config, SITE_ID, { ageWarningYears: 4 });
    assert.ok(store.saveSettings(config, SITE_ID, { ageDangerYears: 3 }).error);
    assert.deepEqual(store.readRecord(config, SITE_ID).settings, {
      ageWarningYears: 4,
    });
  });

  test("only known totals, and pages is required", () => {
    for (const totals of [
      null,
      [],
      [1],
      {},
      { words: 4 },
      { pages: -1 },
      { pages: 1.5 },
      { pages: "3" },
      { pages: 1, title: "x" },
      { pages: 1, score: 101 },
    ]) {
      assert.ok(store.validateScan({ totals }).error, JSON.stringify(totals));
    }
    assert.deepEqual(store.validateScan({ totals: { pages: 2, score: 88 } }), {
      totals: { pages: 2, score: 88 },
    });
  });

  test("one entry per UTC day, oldest first, never more than the cap", (t) => {
    const config = tempConfig(t);
    store.addScan(config, SITE_ID, { pages: 1 }, NOON);
    store.addScan(config, SITE_ID, { pages: 2 }, NOON + 60);
    store.addScan(config, SITE_ID, { pages: 3 }, NOON + DAY);
    assert.deepEqual(store.readRecord(config, SITE_ID).scans, [
      { at: NOON + 60, pages: 2 },
      { at: NOON + DAY, pages: 3 },
    ]);
    const file = store.recordPath(config, SITE_ID);
    const full = JSON.parse(fs.readFileSync(file, "utf8"));
    full.scans = Array.from({ length: store.MAX_SCANS }, (_, i) => ({
      at: NOON + i * DAY,
      pages: i,
    }));
    fs.writeFileSync(file, JSON.stringify(full));
    const at = NOON + store.MAX_SCANS * DAY;
    const { scans } = store.addScan(config, SITE_ID, { pages: 9 }, at);
    assert.equal(scans.length, store.MAX_SCANS);
    assert.equal(scans[0].at, NOON + DAY);
    assert.deepEqual(scans[scans.length - 1], { at, pages: 9 });
  });

  test("settings and scans do not disturb each other", (t) => {
    const config = tempConfig(t);
    store.saveSettings(config, SITE_ID, { rescanDays: 7 });
    store.addScan(config, SITE_ID, { pages: 1 }, NOON);
    store.saveSettings(config, SITE_ID, { reminderDays: 90 });
    assert.deepEqual(store.readRecord(config, SITE_ID), {
      version: 1,
      settings: { reminderDays: 90, rescanDays: 7 },
      scans: [{ at: NOON, pages: 1 }],
    });
  });

  test("an unreadable or hand-edited record gives only what is valid", (t) => {
    const config = tempConfig(t);
    const file = store.recordPath(config, SITE_ID);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{not json");
    const empty = { version: 1, settings: {}, scans: [] };
    assert.deepEqual(store.readRecord(config, SITE_ID), empty);
    fs.writeFileSync(
      file,
      JSON.stringify({
        settings: { rescanDays: 0, thinMaxWords: 50, other: 1 },
        scans: [null, { pages: 4 }, { at: 5, pages: 4, title: "x" }],
      }),
    );
    assert.deepEqual(store.readRecord(config, SITE_ID), {
      version: 1,
      settings: { thinMaxWords: 50 },
      scans: [{ at: 5, pages: 4 }],
    });
  });

  test("stale pages: published, dated and older than the interval", () => {
    const old = NOON - 91 * DAY;
    const items = [
      { metadata: { updated: old } },
      { metadata: { updated: String(old) } },
      { metadata: { updated: old, published: false } },
      { metadata: { updated: NOON - 89 * DAY } },
      { metadata: { updated: 0 } },
      { metadata: { updated: "2020-01-01" } },
      { metadata: {} },
      {},
      null,
    ];
    assert.equal(store.stalePages(items, 90, NOON), 2);
    assert.equal(store.stalePages(undefined, 90, NOON), 0);
  });
});

describe("site insights routes", () => {
  test("read, change a setting, keep a scan", async (t) => {
    const config = tempConfig(t);
    useSite(t, config);
    const first = await call(routes.getSiteInsights, "GET");
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.data, { settings: {}, scans: [] });
    assert.equal(fs.existsSync(path.join(config, "siteData")), false);
    const saved = await call(routes.updateSiteInsights, "PATCH", {
      settings: { reminderDays: 365 },
    });
    assert.deepEqual(saved.body.data.settings, { reminderDays: 365 });
    const scanned = await call(routes.addSiteInsightsScan, "POST", {
      totals: { pages: 3, words: 900 },
    });
    assert.equal(scanned.status, 200);
    assert.equal(scanned.body.data.scans.length, 1);
    assert.equal(scanned.body.data.scans[0].words, 900);
    assert.deepEqual(scanned.body.data.settings, { reminderDays: 365 });
  });

  test("a bad body is a 400 and writes nothing", async (t) => {
    const config = tempConfig(t);
    useSite(t, config);
    for (const [handler, method, body] of [
      [routes.updateSiteInsights, "PATCH", { settings: { nope: 1 } }],
      [routes.updateSiteInsights, "PATCH", undefined],
      [routes.addSiteInsightsScan, "POST", { totals: {} }],
    ]) {
      const { status, body: answer } = await call(handler, method, body);
      assert.equal(status, 400);
      assert.ok(answer.data.message);
    }
    assert.equal(fs.existsSync(path.join(config, "siteData")), false);
  });

  test("a site id that cannot name a record is refused", async (t) => {
    const config = tempConfig(t);
    useSite(t, config, "../../escape");
    const { status } = await call(routes.addSiteInsightsScan, "POST", {
      totals: { pages: 1 },
    });
    assert.equal(status, 400);
    assert.deepEqual(fs.readdirSync(config), []);
  });
});
