"use strict";

// Page check status for the workbench (haxtheweb/issues#3455):
// src/lib/pageCheckStatus.js and POST x/api/v1/site/page-check
// (src/siteRoutes/v1/pageCheck.js). The record lives in the private config
// cascade (<config>/siteData/<siteUuid>/page-check.json), only pages of the
// site are kept, counts are whole numbers, a bad site UUID can never
// resolve a path, and listSites rolls the record up per site.
// Mirrors haxcms-php tests/Unit/PageCheckStatusTest.php.
//
// Constraints honored: CommonJS (.cjs), require(), globalThis (not window),
// NO optional chaining (explicit && guards), node:test + node:assert/strict.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const pageCheckStatus = require("../../src/lib/pageCheckStatus.js");
const { reportSitePageCheck } = require("../../src/siteRoutes/v1/pageCheck.js");

const SITE_ID = "8f1c2a3b-0000-4000-8000-123456789abc";
const ITEMS = [
  { id: "item-1", title: "One" },
  { id: "item-2", title: "Two" },
  { id: "item-3", title: "Three" },
];

function tempConfig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-page-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stubRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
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
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    setHeader(name, value) {
      this.headers[name] = value;
      return this;
    },
    type() {
      return this;
    },
  };
}

function makeReq(body) {
  return {
    method: "POST",
    headers: { "x-haxcms-site-token": "token", accept: "application/json" },
    query: {},
    params: {},
    body: body,
    originalUrl: "/_sites/demo/x/api/v1/site/page-check",
    haxcmsSiteApiAuth: {
      authenticated: true,
      securityLevel: "authenticated-site",
      userName: "tester",
      siteName: "demo",
    },
  };
}

function useSite(t, configDir, id) {
  const prev = HAXCMS.configDirectory;
  HAXCMS.configDirectory = configDir;
  t.after(() => {
    HAXCMS.configDirectory = prev;
  });
  t.mock.method(HAXCMS, "loadSite", async () => ({
    siteDirectory: configDir,
    name: "demo",
    manifest: {
      id: id === undefined ? SITE_ID : id,
      items: ITEMS,
      metadata: { site: { name: "demo" }, theme: {} },
    },
  }));
}

describe("pageCheckStatus", () => {
  test("the record path stays under <config>/siteData for a usable UUID only", () => {
    const config = "/tmp/haxcms-config";
    assert.equal(
      pageCheckStatus.recordPath(config, SITE_ID),
      path.join(config, "siteData", SITE_ID, "page-check.json"),
    );
    ["", "../evil", "a/b", "a\\b", "..", "x".repeat(129), null].forEach(
      (bad) => {
        assert.equal(
          pageCheckStatus.recordPath(config, bad),
          null,
          String(bad),
        );
      },
    );
  });

  test("a report keeps only pages of the site, as whole numbers", () => {
    const report = pageCheckStatus.validateReport(
      {
        source: "insights",
        pages: {
          "item-1": { fix: 2.7, check: -4 },
          "item-2": { fix: "3", check: 1e12 },
          nope: { fix: 9 },
          "item-3": "not an object",
        },
      },
      ITEMS,
    );
    assert.deepEqual(report, {
      source: "insights",
      pages: {
        "item-1": { fix: 2, check: 0 },
        "item-2": { fix: 3, check: pageCheckStatus.MAX_COUNT },
      },
    });
  });

  test("a report without pages of the site, or with an unknown source, is refused", () => {
    assert.ok(pageCheckStatus.validateReport({}, ITEMS).error);
    assert.ok(pageCheckStatus.validateReport({ pages: [] }, ITEMS).error);
    assert.ok(
      pageCheckStatus.validateReport({ pages: { nope: { fix: 1 } } }, ITEMS)
        .error,
    );
    assert.ok(
      pageCheckStatus.validateReport(
        { source: "cron", pages: { "item-1": { fix: 1 } } },
        ITEMS,
      ).error,
    );
  });

  test("reports merge per page and roll up to the worst state", (t) => {
    const config = tempConfig(t);
    pageCheckStatus.writeReport(
      config,
      SITE_ID,
      {
        source: "insights",
        pages: {
          "item-1": { fix: 0, check: 2 },
          "item-2": { fix: 0, check: 0 },
        },
      },
      1764600000,
    );
    let record = pageCheckStatus.writeReport(
      config,
      SITE_ID,
      { source: "save", pages: { "item-2": { fix: 1, check: 0 } } },
      1764686400,
    );
    assert.deepEqual(record.pages["item-2"], {
      fix: 1,
      check: 0,
      checked: 1764686400,
      source: "save",
    });
    assert.deepEqual(pageCheckStatus.summarize(record, ITEMS), {
      state: "fix",
      fix: 1,
      check: 2,
      pagesChecked: 2,
      pagesTotal: 3,
      checked: 1764686400,
    });
    // a fixed page brings the site back to its next worst state
    record = pageCheckStatus.writeReport(
      config,
      SITE_ID,
      { source: "save", pages: { "item-2": { fix: 0, check: 0 } } },
      300,
    );
    assert.equal(pageCheckStatus.summarize(record, ITEMS).state, "check");
    // pages removed from the outline no longer count
    assert.equal(
      pageCheckStatus.summarize(record, [{ id: "item-2" }]).state,
      "clear",
    );
    assert.equal(pageCheckStatus.summarize(record, [{ id: "item-9" }]), null);
  });

  test("an unreadable record reads as none and the next report replaces it", (t) => {
    const config = tempConfig(t);
    const file = pageCheckStatus.recordPath(config, SITE_ID);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{not json");
    assert.deepEqual(pageCheckStatus.readRecord(config, SITE_ID).pages, {});
    pageCheckStatus.writeReport(
      config,
      SITE_ID,
      { source: "save", pages: { "item-1": { fix: 1, check: 0 } } },
      5,
    );
    assert.equal(
      JSON.parse(fs.readFileSync(file, "utf8")).pages["item-1"].fix,
      1,
    );
  });
});

describe("POST x/api/v1/site/page-check", () => {
  test("stores the report outside the site folder and answers the rolled-up status", async (t) => {
    const config = tempConfig(t);
    useSite(t, config);
    const res = stubRes();
    await reportSitePageCheck(
      makeReq({ source: "save", pages: { "item-1": { fix: 2, check: 1 } } }),
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.state, "fix");
    assert.equal(res.body.data.fix, 2);
    assert.equal(res.body.data.pagesChecked, 1);
    assert.equal(res.body.data.pagesTotal, 3);
    assert.ok(
      fs.existsSync(path.join(config, "siteData", SITE_ID, "page-check.json")),
    );
  });

  test("400 for a report with no page of this site", async (t) => {
    const config = tempConfig(t);
    useSite(t, config);
    const res = stubRes();
    await reportSitePageCheck(makeReq({ pages: { other: { fix: 1 } } }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(fs.existsSync(path.join(config, "siteData")), false);
  });

  test("400 when the site id cannot name a record; nothing is written", async (t) => {
    const config = tempConfig(t);
    useSite(t, config, "../../escape");
    const res = stubRes();
    await reportSitePageCheck(
      makeReq({ pages: { "item-1": { fix: 1 } } }),
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.deepEqual(fs.readdirSync(config), []);
  });
});

describe("listSites page check status", () => {
  test("a site with stored results carries metadata.site.status.pageCheck; others carry none", async (t) => {
    const listSites = require("../../src/systemRoutes/v1/routes/listSites.js");
    const root = tempConfig(t);
    const config = path.join(root, "_config");
    fs.mkdirSync(config);
    const sites = path.join(root, "_sites");
    const writeSite = (name, id) => {
      fs.mkdirSync(path.join(sites, name), { recursive: true });
      fs.writeFileSync(
        path.join(sites, name, "site.json"),
        JSON.stringify({
          id: id,
          title: name,
          metadata: { site: { name: name } },
          items: ITEMS,
        }),
      );
    };
    writeSite("checked", SITE_ID);
    writeSite("unchecked", "11111111-2222-4333-8444-555555555555");
    pageCheckStatus.writeReport(
      config,
      SITE_ID,
      { source: "save", pages: { "item-3": { fix: 0, check: 1 } } },
      42,
    );
    const prev = {
      root: HAXCMS.HAXCMS_ROOT,
      sites: HAXCMS.sitesDirectory,
      config: HAXCMS.configDirectory,
      base: HAXCMS.basePath,
    };
    HAXCMS.HAXCMS_ROOT = root;
    HAXCMS.sitesDirectory = "_sites";
    HAXCMS.configDirectory = config;
    HAXCMS.basePath = "/";
    t.after(() => {
      HAXCMS.HAXCMS_ROOT = prev.root;
      HAXCMS.sitesDirectory = prev.sites;
      HAXCMS.configDirectory = prev.config;
      HAXCMS.basePath = prev.base;
    });
    const res = stubRes();
    await listSites({ body: {}, query: {} }, res);
    const byName = {};
    res.body.data.items.forEach((s) => {
      byName[s.title] = s;
    });
    assert.deepEqual(byName.checked.metadata.site.status, {
      pageCheck: {
        state: "check",
        fix: 0,
        check: 1,
        pagesChecked: 1,
        pagesTotal: 3,
        checked: 42,
      },
    });
    assert.equal(byName.unchecked.metadata.site.status, undefined);
    assert.equal(byName.checked.items, undefined);
  });
});
