"use strict";
// Plugin front-end delivery (haxcms-plugins spec/07 8.3) on a real site: the example plugin's block reaches the
// appstore autoloader with its haxProperties at an absolute URL under the site, its app points at the site API with
// the site token, the site contributions list its Merlin declarations, and the site's wc-registry.json lists its
// elements. (A plugin that is off adds only registry entries; HAXCMS_PLUGIN_DIRS plugins are always on, so that half
// is covered by the spec's tests/check-front-end.mjs, which this engine runs as is.)
// Parity: haxcms-php tests/Unit/PluginFrontEndTest.php.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-front-end-"));
process.env.HAXCMS_ROOT = testRoot + "/";
const spec = path.join(__dirname, "..", "..", "src", "lib", "plugins", "spec");
process.env.HAXCMS_PLUGIN_DIRS = path.join(
  spec,
  "conformance",
  "reference",
  "example",
);

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
HAXCMS.configDirectory = path.join(testRoot, "_config");
fs.ensureDirSync(HAXCMS.configDirectory);
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const {
  baseUrl,
  frontEndFor,
  mergeAppStore,
  serveSiteRegistry,
} = require("../../src/lib/plugins/pluginFrontEnd.js");

const req = {
  headers: { host: "haxcms.example.edu", "x-forwarded-proto": "https" },
  protocol: "https",
  get(h) {
    return this.headers[String(h).toLowerCase()];
  },
};

function stubRes() {
  return {
    body: null,
    headers: {},
    set(k, v) {
      this.headers[k] = v;
      return this;
    },
    json(obj) {
      this.body = obj;
      return this;
    },
  };
}

let site;
before(async () => {
  site = await HAXCMS.loadSite("front-end-demo", true);
  assert.ok(site && site.manifest, "site created");
});
after(() => fs.removeSync(testRoot));

test("an enabled plugin's block, app, Merlin options and elements reach the front end", async (t) => {
  t.mock.method(HAXCMS, "getRequestOrigin", () => ({
    protocol: "https",
    domain: "haxcms.example.edu",
  }));
  pluginSystem.reset();
  const on = await pluginSystem.enable(null, "example", {});
  assert.equal(on.status, 200, JSON.stringify(on));
  const saved = await pluginSystem.saveSettings(null, "example", {
    greeting: "hi",
  });
  assert.equal(saved.status, 200, JSON.stringify(saved));
  pluginSystem.reset();

  const base = baseUrl(HAXCMS, req, "front-end-demo");
  assert.match(base, /^https:\/\/haxcms\.example\.edu\/.*\/$/);
  const asset = (f) => `${base}x/api/v1/plugins/example/assets/${f}`;
  const fe = await frontEndFor(HAXCMS, req, site, { siteToken: "tok" });

  const block = fe.autoloader["awesome-explosion"];
  assert.equal(block.import, asset("awesome-explosion.js"));
  assert.equal(typeof block.haxProperties, "object");
  const app = fe.apps.find((a) => a.details.title === "Awesome explosions");
  assert.equal(app.connection.headers["X-HAXCMS-Site-Token"], "tok");
  assert.match(app.connection.url, /x\/api\/v1\/plugins\/example\/appstore$/);
  assert.equal(
    fe.merlin.find((m) => m.program && m.program.kind === "module").program
      .module,
    asset("explode-program.js"),
  );

  // the appstore keeps core's entries first and goes through the enabledBlocks filter
  const merged = mergeAppStore(
    {
      status: 200,
      apps: [{ details: { title: "core" } }],
      stax: [],
      autoloader: ["grid-plate"],
    },
    fe,
    null,
  );
  assert.equal(merged.autoloader[0], "grid-plate");
  assert.equal(merged.autoloader["awesome-explosion"].import, block.import);
  assert.equal(merged.apps[0].details.title, "core");
  const filtered = mergeAppStore(
    { status: 200, apps: [], stax: [], autoloader: ["grid-plate"] },
    fe,
    new Set(["grid-plate"]),
  );
  assert.deepEqual(
    filtered.autoloader,
    ["grid-plate"],
    "a block left out of enabledBlocks is not added",
  );

  // the site's wc-registry.json gains the plugin's elements; core's tags are kept
  const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), "public-"));
  fs.writeFileSync(
    path.join(publicDir, "wc-registry.json"),
    JSON.stringify({ "grid-plate": "@haxtheweb/grid-plate/grid-plate.js" }),
  );
  const res = stubRes();
  const answered = await serveSiteRegistry(
    HAXCMS,
    {
      ...req,
      method: "GET",
      path: "/wc-registry.json",
      url: "/wc-registry.json",
    },
    res,
    site,
    publicDir,
  );
  assert.equal(answered, true);
  assert.equal(res.body["grid-plate"], "@haxtheweb/grid-plate/grid-plate.js");
  assert.equal(res.body["awesome-explosion"], asset("awesome-explosion.js"));
  assert.equal(res.body["awesome-counter"], asset("awesome-counter.js"));

  fs.removeSync(publicDir);
});
