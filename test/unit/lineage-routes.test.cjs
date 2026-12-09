// GET and PUT /x/api/v1/lineage (haxtheweb/issues#2743).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const siteRouteUtils = require("../../src/siteRoutes/v1/siteRouteUtils.js");
const { HAXCMS } = require("../../src/lib/HAXCMS.js");

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
  };
}

const entry = (over = {}) =>
  Object.assign(
    {
      title: "Intro to the Web",
      source: "https://course.example.edu/intro/",
      author: { name: "Example University" },
      license: {
        id: "CC-BY-4.0",
        url: "https://creativecommons.org/licenses/by/4.0/",
      },
      modified: false,
      date: "2026-09-01",
    },
    over,
  );

describe("lineage routes", () => {
  let base;
  let site;
  let saved;
  let routes;
  let savedConfigDirectory;
  before(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "hax-lineage-routes-"));
    // a system folder of its own: the site write lock records which site
    // folder holds a site id there, and a shared one is claimed by whichever
    // test file got there first
    savedConfigDirectory = HAXCMS.configDirectory;
    HAXCMS.configDirectory = path.join(base, "_config");
    fs.mkdirSync(HAXCMS.configDirectory, { recursive: true });
    site = {
      siteDirectory: path.join(base, "sites", "demo"),
      // a fresh id: siteData is keyed by the site id in the shared HAXcms config,
      // so a fixed id claimed by another test file running at once is refused
      manifest: { id: require("crypto").randomUUID(), items: [] },
    };
    fs.mkdirSync(site.siteDirectory, { recursive: true });
    saved = siteRouteUtils.resolveSiteForRequest;
    siteRouteUtils.resolveSiteForRequest = async () => site;
    delete require.cache[require.resolve("../../src/siteRoutes/v1/lineage.js")];
    routes = require("../../src/siteRoutes/v1/lineage.js");
  });
  after(() => {
    HAXCMS.configDirectory = savedConfigDirectory;
    siteRouteUtils.resolveSiteForRequest = saved;
    fs.rmSync(base, { recursive: true, force: true });
  });

  test("a site with no lineage answers no entries", async () => {
    const res = mockRes();
    await routes.getLineage({}, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data.entries, []);
  });

  test("PUT saves a valid lineage, then only accepts extensions", async () => {
    const first = mockRes();
    await routes.saveLineage({ body: { entries: [entry()] } }, first);
    assert.equal(first.statusCode, 200);
    assert.equal(first.body.data.entries.length, 1);
    const extended = mockRes();
    await routes.saveLineage(
      {
        body: {
          entries: [
            entry(),
            entry({ title: "Remix", modified: true, date: "2026-11-01" }),
          ],
        },
      },
      extended,
    );
    assert.equal(extended.statusCode, 200);
    const rewrite = mockRes();
    await routes.saveLineage(
      { body: { entries: [entry({ title: "Not the original" })] } },
      rewrite,
    );
    assert.equal(rewrite.statusCode, 409);
    assert.equal(rewrite.body.data.reason, "lineage-not-extended");
    const read = mockRes();
    await routes.getLineage({}, read);
    assert.equal(read.body.data.entries.length, 2);
  });

  test("a lineage that breaks the rules is 400 and nothing changes", async () => {
    const bad = mockRes();
    await routes.saveLineage(
      { body: { entries: [entry({ source: "javascript:alert(1)" })] } },
      bad,
    );
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.body.data.reason, "invalid-lineage");
    const empty = mockRes();
    await routes.saveLineage({ body: {} }, empty);
    assert.equal(empty.statusCode, 400);
  });
});
