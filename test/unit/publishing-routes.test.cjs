// GET and PUT /x/api/v1/publishing (haxtheweb/issues#3483).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const siteRouteUtils = require("../../src/siteRoutes/v1/siteRouteUtils.js");
const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const publishing = require("../../src/lib/publishing.js");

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

describe("publishing routes", () => {
  let base;
  let site;
  let saved;
  let routes;
  let savedConfigDirectory;
  before(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "hax-publishing-routes-"));
    savedConfigDirectory = HAXCMS.configDirectory;
    HAXCMS.configDirectory = path.join(base, "_config");
    fs.mkdirSync(HAXCMS.configDirectory, { recursive: true });
    site = {
      siteDirectory: path.join(base, "sites", "demo"),
      manifest: { id: crypto.randomUUID(), items: [] },
    };
    fs.mkdirSync(site.siteDirectory, { recursive: true });
    saved = siteRouteUtils.resolveSiteForRequest;
    siteRouteUtils.resolveSiteForRequest = async () => site;
    delete require.cache[
      require.resolve("../../src/siteRoutes/v1/publishing.js")
    ];
    routes = require("../../src/siteRoutes/v1/publishing.js");
  });
  after(() => {
    HAXCMS.configDirectory = savedConfigDirectory;
    siteRouteUtils.resolveSiteForRequest = saved;
    fs.rmSync(base, { recursive: true, force: true });
  });

  test("a site with none answers no Waypoints", async () => {
    const res = mockRes();
    await routes.getPublishing({}, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data, { waypoints: [], canonical: null });
  });

  test("PUT saves optional Waypoints and GET reads them back", async () => {
    const put = mockRes();
    await routes.savePublishing(
      {
        body: {
          waypoints: [
            {
              waypoint: "github#pages",
              mode: "optional",
              setBy: "site",
              on: true,
            },
          ],
          canonical: "github#pages",
        },
      },
      put,
    );
    assert.equal(put.statusCode, 200);
    assert.equal(put.body.data.canonical, "github#pages");
    const get = mockRes();
    await routes.getPublishing({}, get);
    assert.equal(get.body.data.waypoints.length, 1);
    assert.equal(get.body.data.waypoints[0].status, null);
  });

  test("a locked Waypoint can't be removed through the route (409)", async () => {
    await publishing.setLocked(site, [
      { waypoint: "sites.example.edu#oer", setBy: "install" },
    ]);
    const res = mockRes();
    await routes.savePublishing({ body: { waypoints: [] } }, res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.data.reason, "waypoint-locked");
  });

  test("a bad address answers 400 invalid-publishing", async () => {
    const current = publishing.settingsFor(site);
    const res = mockRes();
    await routes.savePublishing(
      {
        body: {
          waypoints: current.waypoints.map((w) =>
            Object.assign({}, w, { address: "ftp://example.edu/" }),
          ),
        },
      },
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.reason, "invalid-publishing");
  });

  test("a body without waypoints answers 400 invalid-document", async () => {
    const res = mockRes();
    await routes.savePublishing({ body: {} }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.reason, "invalid-document");
  });

  test("the record lives in siteData, not in the site folder", () => {
    assert.ok(
      fs.existsSync(
        path.join(
          HAXCMS.configDirectory,
          "siteData",
          site.manifest.id,
          "publishing.json",
        ),
      ),
    );
    assert.ok(
      !fs.existsSync(path.join(site.siteDirectory, "_config")) ||
        !fs.existsSync(
          path.join(site.siteDirectory, "_config", "publishing.json"),
        ),
    );
  });
});
