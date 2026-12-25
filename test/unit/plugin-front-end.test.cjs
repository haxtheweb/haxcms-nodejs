"use strict";
// Plugin front-end delivery (haxcms-plugins spec/07 8.3) on a real site: the example plugin's block reaches the
// appstore autoloader with its haxProperties at an absolute URL under the site, its app points at the site API with
// the site token, the site contributions list its Merlin declarations, and the served page names the plugin
// element registry. (A plugin that is off adds only registry entries; HAXCMS_PLUGIN_DIRS plugins are always on, so that half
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
  publicTools,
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

  // plugin elements come from a second registry, named by a meta tag in the served page shell (spec/07 8.3)
  // relative to the registry's own address, so it is right on any host (haxtheweb/issues#3513)
  for (const tag of ["awesome-explosion", "awesome-counter"]) {
    assert.equal(fe.registry[tag], `./example/assets/${tag}.js`);
    assert.equal(
      new URL(fe.registry[tag], `${base}x/api/v1/plugins/elements.json`).href,
      asset(`${tag}.js`),
    );
  }
  const served = await site.getSiteMetadata(null, null, "", "", "dynamic");
  assert.match(
    served,
    /<meta name="hax-plugin-registry" content="x\/api\/v1\/plugins\/elements\.json">/,
  );
  const published = await site.getSiteMetadata(null, null, "", "", "publish");
  assert.doesNotMatch(
    published,
    /hax-plugin-registry/,
    "a static copy has no API to answer it",
  );
});

// WebMCP tools (haxtheweb/issues#3515, haxcms-plugins spec/07 7.3)
test("plugins' tools are offered: tier 0 to anyone, the rest to people signed in, none on a private site", async (t) => {
  t.mock.method(HAXCMS, "getRequestOrigin", () => ({
    protocol: "https",
    domain: "haxcms.example.edu",
  }));
  const meta =
    /<meta name="hax-plugin-webmcp" content="x\/api\/v1\/plugins\/webmcp\.json">/;
  const shell = () => site.getSiteMetadata(null, null, "", "", "dynamic");
  assert.doesNotMatch(await shell(), meta, "nothing to name yet");
  for (const id of ["glossary", "quick-poll"]) {
    const on = await pluginSystem.enable(site, id, {});
    assert.equal(on.status, 200, JSON.stringify(on));
  }
  pluginSystem.reset();
  const fe = await frontEndFor(HAXCMS, req, site);
  assert.deepEqual(
    fe.webmcp.map((tool) => [tool.name, tool.tier, tool.destructive]).sort(),
    [
      ["glossary_terms", 0, false],
      ["quick_poll_clear_votes", 2, true],
      ["quick_poll_list", 1, false],
    ],
  );
  const names = () => publicTools(fe, site).map((tool) => tool.name);
  assert.deepEqual(names(), ["glossary_terms"]);
  assert.match(await shell(), meta);
  const settings = site.manifest.metadata.site;
  const was = settings.settings;
  settings.settings = { ...was, private: true };
  try {
    assert.deepEqual(names(), []);
    assert.doesNotMatch(await shell(), meta);
  } finally {
    settings.settings = was;
  }
});

// haxtheweb/issues#3507: what a plugin's blocks track reaches learner progress while the plugin is on
test("the page names what the plugins' blocks track, and only while they are on", async (t) => {
  t.mock.method(HAXCMS, "getRequestOrigin", () => ({
    protocol: "https",
    domain: "haxcms.example.edu",
  }));
  const meta =
    /<meta name="hax-plugin-xapi" content="x\/api\/v1\/plugins\/xapi\.json">/;
  const shell = (mode) => site.getSiteMetadata(null, null, "", "", mode);
  const on = await pluginSystem.enable(site, "quick-poll", {});
  assert.equal(on.status, 200, JSON.stringify(on));
  pluginSystem.reset();
  const { xapi } = await frontEndFor(HAXCMS, req, site);
  assert.equal(xapi["quick-poll"].countsTowardCompletion, true);
  assert.deepEqual(xapi["quick-poll"].verbs, ["answered"]);
  assert.match(await shell("dynamic"), meta);
  assert.doesNotMatch(
    await shell("publish"),
    meta,
    "a static copy names its own file",
  );
  await pluginSystem.disable(site, "quick-poll");
  pluginSystem.reset();
  const off = await frontEndFor(HAXCMS, req, site);
  assert.equal(off.xapi["quick-poll"], undefined);
});

// haxtheweb/issues#3567: NASA, Sketchfab, Dailymotion and CC Mixter are plugins. Core no longer lists them; with the
// plugin on each is listed once and its search goes through this server, as it did when it was in core.
test("a media source plugin's app is listed once and searches through this server", async (t) => {
  const generateAppStore = require("../../src/systemRoutes/v1/routes/generateAppStore.js");
  t.mock.method(HAXCMS, "getRequestOrigin", () => ({
    protocol: "https",
    domain: "haxcms.example.edu",
  }));
  t.mock.method(HAXCMS, "validateRequestToken", () => true);
  const listed = async () => {
    pluginSystem.reset();
    const res = stubRes();
    await generateAppStore(
      {
        ...req,
        headers: { ...req.headers, "x-haxcms-site-token": "tok" },
        query: { siteName: "front-end-demo" },
      },
      res,
    );
    return res.body.apps;
  };
  const sources = {
    nasa: "NASA",
    sketchfab: "Sketchfab",
    dailymotion: "Dailymotion",
    ccmixter: "CC Mixter",
  };
  const off = (await listed()).map((a) => a.details.title);
  for (const [id, title] of Object.entries(sources)) {
    assert.ok(!off.includes(title), `${title} is listed with its plugin off`);
    const on = await pluginSystem.enable(null, id, {});
    assert.equal(on.status, 200, JSON.stringify(on));
  }
  const apps = await listed();
  for (const [id, title] of Object.entries(sources)) {
    const found = apps.filter((a) => a.details.title === title);
    assert.equal(found.length, 1, title);
    const c = found[0].connection;
    assert.equal(c.protocol, "https", title);
    assert.match(c.operations.browse.endPoint, new RegExp(`/${id}/search$`));
    assert.equal(c.headers["X-HAXCMS-Site-Token"], "tok");
  }
  assert.equal(apps.filter((a) => a.details.title === "Wikipedia").length, 1);
});
