"use strict";

// The stored answer for each outside link (haxtheweb/issues#3574):
// src/lib/linkRecord.js, GET x/api/v1/site/check-links and what a check and a
// scan write. Mirrors haxcms-php tests/Unit/LinkRecordTest.php.

const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const dns = require("node:dns");
const fs = require("node:fs");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const linkChecker = require("../../src/lib/linkChecker.js");
const linkRecord = require("../../src/lib/linkRecord.js");
const siteWriteLock = require("../../src/lib/siteWriteLock.js");
const routes = require("../../src/siteRoutes/v1/linkChecks.js");
const insights = require("../../src/siteRoutes/v1/insights.js");

const SITE_ID = "8f1c2a3b-0000-4000-8000-123456789abc";
const NOON = 1764633600;
const A = "https://example.org/a";
const B = "https://example.org/b";

const always = () => true;
const at = (seconds) => new Date(seconds * 1000).toISOString();

function row(href, state, seconds, reason = "") {
  return {
    href,
    state,
    reason,
    status: state === "broken" ? 404 : 200,
    finalUrl: "",
    cached: false,
    checkedAt: seconds ? at(seconds) : null,
  };
}

function tempDir(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("linkRecord", () => {
  test("the record path stays under <config>/siteData for a usable UUID only", () => {
    assert.equal(
      linkRecord.recordPath("/c", SITE_ID),
      path.join("/c", "siteData", SITE_ID, "links.json"),
    );
    ["", "../x", "a/b", null].forEach((id) =>
      assert.equal(linkRecord.recordPath("/c", id), null),
    );
  });

  test("a link that worked and stopped keeps the time it stopped", () => {
    let links = linkRecord.mergeRows([], [row(A, "ok", NOON)], always);
    assert.equal(links[0].brokeAt, undefined);
    links = linkRecord.mergeRows(
      links,
      [row(A, "broken", NOON + 100, "http")],
      always,
    );
    assert.equal(links[0].brokeAt, NOON + 100);
    // still broken a week later: the same time
    links = linkRecord.mergeRows(
      links,
      [row(A, "broken", NOON + 700000, "http")],
      always,
    );
    assert.equal(links[0].brokeAt, NOON + 100);
    assert.equal(links[0].checked, NOON + 700000);
    assert.deepEqual(linkRecord.stoppedWorking(links), {
      count: 1,
      newest: NOON + 100,
    });
    // works again
    links = linkRecord.mergeRows(links, [row(A, "ok", NOON + 800000)], always);
    assert.equal(links[0].brokeAt, undefined);
    assert.equal(linkRecord.stoppedWorking(links).count, 0);
  });

  test("a link that never worked did not stop working", () => {
    let links = linkRecord.mergeRows(
      [],
      [row(A, "broken", NOON, "http")],
      always,
    );
    links = linkRecord.mergeRows(
      links,
      [row(A, "broken", NOON + 10, "http")],
      always,
    );
    assert.equal(links[0].state, "broken");
    assert.equal(linkRecord.stoppedWorking(links).count, 0);
  });

  test("nothing answering, over several hosts, is this server offline", () => {
    const other = "https://example.com/";
    const links = linkRecord.mergeRows(
      [],
      [row(A, "ok", NOON), row(other, "ok", NOON)],
      always,
    );
    const lost = (href) => ({
      ...row(href, "broken", NOON + 10, "dns"),
      status: null,
    });
    let after = linkRecord.mergeRows(links, [lost(A), lost(other)], always);
    assert.deepEqual(
      after.map((l) => [l.state, l.brokeAt]),
      [
        ["broken", undefined],
        ["broken", undefined],
      ],
    );
    // one host gone while another answers is that host
    after = linkRecord.mergeRows(
      links,
      [lost(A), row(other, "ok", NOON + 10)],
      always,
    );
    assert.equal(after[0].brokeAt, NOON + 10);
    // and so is a site with links to one host only
    assert.equal(
      linkRecord.mergeRows(links, [lost(A)], always)[0].brokeAt,
      NOON + 10,
    );
  });

  test("no real answer, and an older one, change nothing", () => {
    const links = linkRecord.mergeRows([], [row(A, "ok", NOON)], always);
    const after = linkRecord.mergeRows(
      links,
      [
        row(A, "skipped", 0, "deferred"),
        row(B, "skipped", 0, "not-in-site"),
        row(A, "broken", NOON - 60, "http"),
      ],
      always,
    );
    assert.deepEqual(after, links);
  });

  test("a link no page has any more is dropped", () => {
    const links = linkRecord.mergeRows(
      [],
      [row(A, "ok", NOON), row(B, "ok", NOON)],
      always,
    );
    assert.deepEqual(
      linkRecord.mergeRows(links, [], (h) => h === B).map((l) => l.href),
      [B],
    );
  });

  test("stored oldest first, never more than the cap, and only what is valid is read", (t) => {
    const config = tempDir(t, "haxcms-links-");
    const many = [];
    for (let i = 0; i < linkRecord.MAX_LINKS + 5; i++) {
      many.push({ href: `${A}/${i}`, state: "ok", checked: NOON - i });
    }
    linkRecord.writeLinks(config, SITE_ID, many);
    const read = linkRecord.readLinks(config, SITE_ID);
    assert.equal(read.length, linkRecord.MAX_LINKS);
    assert.equal(read[read.length - 1].checked, NOON);
    const file = linkRecord.recordPath(config, SITE_ID);
    fs.writeFileSync(
      file,
      JSON.stringify({
        links: [
          { href: A, state: "nope", checked: 1 },
          { href: "", state: "ok", checked: 1 },
          { href: B, state: "ok", checked: 5, brokeAt: 3 },
          null,
        ],
      }),
    );
    assert.deepEqual(linkRecord.readLinks(config, SITE_ID), [
      {
        href: B,
        state: "ok",
        reason: "",
        status: null,
        finalUrl: "",
        checked: 5,
      },
    ]);
    fs.writeFileSync(file, "{");
    assert.deepEqual(linkRecord.readLinks(config, SITE_ID), []);
  });
});

describe("site write lock", () => {
  test("checking links does not wait for, or hold up, a save", () => {
    assert.equal(
      siteWriteLock.takesWriteLock("post", "v1/site/check-links"),
      false,
    );
    assert.equal(siteWriteLock.takesWriteLock("get", "v1/items"), false);
    assert.equal(siteWriteLock.takesWriteLock("post", "v1/items"), true);
    assert.equal(
      siteWriteLock.takesWriteLock("post", "v1/site/media-index"),
      true,
    );
  });
});

describe("check-links routes", () => {
  beforeEach(() => linkChecker.resetForTesting());

  function stubRes() {
    const res = { statusCode: 200, body: null };
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    ["json", "send"].forEach((name) => {
      res[name] = (value) => {
        res.body = value;
        return res;
      };
    });
    ["set", "setHeader", "type"].forEach((name) => {
      res[name] = () => res;
    });
    return res;
  }

  async function call(handler, body = {}) {
    const res = stubRes();
    await handler(
      {
        method: "POST",
        headers: { accept: "application/json" },
        query: {},
        params: {},
        body,
        originalUrl: "/_sites/demo/x/api/v1/site/check-links",
        haxcmsSiteApiAuth: { userName: "tester", siteName: "demo" },
      },
      res,
    );
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    return res.body.data;
  }

  test("a check is stored, a scan forgets links nobody has, and both are read back", async (t) => {
    const prev = HAXCMS.configDirectory;
    HAXCMS.configDirectory = tempDir(t, "haxcms-links-");
    const dir = tempDir(t, "haxcms-links-site-");
    const page = path.join(dir, "pages", "one", "index.html");
    fs.mkdirSync(path.dirname(page), { recursive: true });
    fs.writeFileSync(page, `<p><a href="${A}">a</a> <a href="${B}">b</a></p>`);
    const site = {
      siteDirectory: dir,
      name: "demo",
      manifest: {
        id: SITE_ID,
        items: [
          {
            id: "one",
            title: "One",
            slug: "one",
            location: "pages/one/index.html",
            metadata: {},
          },
        ],
        metadata: { site: { name: "demo" }, theme: {} },
      },
    };
    t.mock.method(HAXCMS, "loadSite", async () => site);
    const status = { "/a": 200, "/b": 200 };
    const lookup = dns.promises.lookup;
    const request = https.request;
    dns.promises.lookup = async () => [{ address: "93.184.216.34", family: 4 }];
    https.request = (options, cb) => {
      const req = new EventEmitter();
      req.write = () => {};
      req.destroy = () => {};
      req.end = () =>
        process.nextTick(() => {
          const res = new EventEmitter();
          res.statusCode = status[options.path];
          res.headers = {};
          res.destroy = () => {};
          cb(res);
        });
      return req;
    };
    t.after(() => {
      HAXCMS.configDirectory = prev;
      dns.promises.lookup = lookup;
      https.request = request;
    });

    assert.deepEqual(await call(routes.getSiteLinkChecks), {
      count: 0,
      results: [],
    });
    const first = await call(routes.checkSiteLinks, { links: [A, B] });
    assert.deepEqual(
      first.results.map((r) => r.brokeAt),
      [null, null],
    );
    linkChecker.resetForTesting();
    status["/b"] = 404;
    const second = await call(routes.checkSiteLinks, { links: [A, B] });
    assert.equal(second.results[0].brokeAt, null);
    assert.match(second.results[1].brokeAt, /^\d{4}-/);
    const stored = await call(routes.getSiteLinkChecks);
    assert.deepEqual(
      stored.results.map((r) => [r.href, r.state, r.brokeAt !== null]),
      [
        [A, "ok", false],
        [B, "broken", true],
      ],
    );
    // nothing of it in the site
    assert.deepEqual(fs.readdirSync(dir), ["pages"]);

    fs.writeFileSync(page, `<p><a href="${A}">a</a></p>`);
    await call(insights.addSiteInsightsScan, { totals: { pages: 1 } });
    assert.deepEqual(
      (await call(routes.getSiteLinkChecks)).results.map((r) => r.href),
      [A],
    );
  });
});
