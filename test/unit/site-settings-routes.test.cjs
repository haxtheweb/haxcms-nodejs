// GET and PATCH /x/api/v1/site/settings (haxtheweb/issues#3483), and what
// every settings save shares.
const { test, describe, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");

const siteRouteUtils = require("../../src/siteRoutes/v1/siteRouteUtils.js");
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const { keepLockedPalette } = require("../../src/lib/siteSettings.js");

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

describe("site settings routes", () => {
  let site;
  let calls;
  const savedResolve = siteRouteUtils.resolveSiteForRequest;
  const savedSiteSave = pluginSystem.siteSave;
  siteRouteUtils.resolveSiteForRequest = async () => site;
  const file = require.resolve("../../src/siteRoutes/v1/siteSettings.js");
  delete require.cache[file];
  const routes = require(file);
  after(() => {
    siteRouteUtils.resolveSiteForRequest = savedResolve;
    pluginSystem.siteSave = savedSiteSave;
    delete require.cache[file];
  });
  beforeEach(() => {
    calls = [];
    const record = (name) => async () => {
      calls.push(name);
    };
    site = {
      manifest: {
        title: "Demo",
        items: [],
        metadata: { site: { name: "demo" } },
        save: record("save"),
      },
      rebuildManagedFiles: record("managed"),
      updateAlternateFormats: record("alternate"),
      gitCommit: record("commit"),
    };
    pluginSystem.siteSave = async () => ({
      veto: null,
      after: record("plugins"),
    });
  });

  test("GET answers the settings", async () => {
    const res = mockRes();
    await routes.getSiteSettings({}, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.settings.title, "Demo");
    assert.equal(res.body.data.settings.license, null);
  });

  test("PATCH saves, tells plugins and rebuilds the generated files", async () => {
    const res = mockRes();
    await routes.updateSiteSettings(
      { body: { settings: { title: "New", authorName: "Ada" } } },
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.settings.authorName, "Ada");
    assert.equal(site.manifest.metadata.author.name, "Ada");
    assert.ok(site.manifest.metadata.site.updated > 0);
    assert.deepEqual(calls, [
      "save",
      "plugins",
      "managed",
      "alternate",
      "commit",
    ]);
  });

  test("a refused value names the setting and writes nothing", async () => {
    const res = mockRes();
    await routes.updateSiteSettings(
      { body: { settings: { title: "New", license: "mine" } } },
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.setting, "license");
    assert.deepEqual(calls, []);
    const none = mockRes();
    await routes.updateSiteSettings({ body: {} }, none);
    assert.equal(none.statusCode, 400);
  });

  test("a plugin can refuse the save", async () => {
    pluginSystem.siteSave = async () => ({
      veto: { status: 409, message: "no", plugin: "strict" },
    });
    const res = mockRes();
    await routes.updateSiteSettings(
      { body: { settings: { title: "N" } } },
      res,
    );
    assert.equal(res.statusCode, 409);
    assert.deepEqual(calls, []);
  });

  test("no site answers 404", async () => {
    site = null;
    const get = mockRes();
    await routes.getSiteSettings({}, get);
    assert.equal(get.statusCode, 404);
    const patch = mockRes();
    await routes.updateSiteSettings({ body: {} }, patch);
    assert.equal(patch.statusCode, 404);
  });
});

test("a palette a Kit keeps survives a theme change", () => {
  const site = {
    manifest: {
      metadata: {
        platform: { features: { palette: false } },
        theme: { variables: { palette: "autumn" } },
      },
    },
  };
  const restore = keepLockedPalette(site);
  site.manifest.metadata.theme = { element: "other", variables: {} };
  restore();
  assert.equal(site.manifest.metadata.theme.variables.palette, "autumn");
});
