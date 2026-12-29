"use strict";

// POST x/api/v1/plugins/insights.check (haxtheweb/issues#3575): the results plugins add to core's screens, asked for
// by name. Runs small plugins written here against a real site, through the mounted route.

const { test, describe, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const crypto = require("crypto");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "insights-check-"));
process.env.HAXCMS_ROOT = testRoot + "/";

const plugin = (id, manifest, source) => {
  const dir = path.join(testRoot, "fixtures", id);
  fs.outputFileSync(path.join(dir, "src", "nodejs", "index.js"), source);
  fs.outputJsonSync(path.join(dir, "package.json"), { type: "module" });
  fs.outputFileSync(
    path.join(dir, "plugin.yaml"),
    JSON.stringify({
      specVersion: "0.1.0",
      id,
      uuid: crypto.randomUUID(),
      title: `Title of ${id}`,
      description: "A test plugin",
      version: "0.1.0",
      category: "seo",
      license: "Apache-2.0",
      runtimes: ["nodejs"],
      entry: { nodejs: "src/nodejs/index.js" },
      ...manifest,
    }),
  );
  return dir;
};
const checks = (body) =>
  `export default { contracts: { "insights.check": { check: async (ctx, input) => { ${body} } } } };`;

process.env.HAXCMS_PLUGIN_DIRS = [
  // answers with what it was asked, and tries to answer for a name that is not its own
  plugin(
    "t-echo",
    { implements: [{ name: "insights.check", provides: ["audit.echo"] }] },
    checks(
      `return { results: { "audit.echo": { status: "ok", checkedAt: null, findings: [], summary: { input } }, "audit.keyed": { status: "ok" } } };`,
    ),
  ),
  plugin(
    "t-keyed",
    {
      implements: [{ name: "insights.check", provides: ["audit.keyed"] }],
      settings: "config/settings.json",
      settingsScope: "both",
    },
    checks(`return { results: {} };`),
  ),
  plugin(
    "t-throws",
    { implements: [{ name: "insights.check", provides: ["audit.throws"] }] },
    checks(`throw new Error("no answer");`),
  ),
].join(path.delimiter);
fs.outputJsonSync(
  path.join(testRoot, "fixtures", "t-keyed", "config", "settings.json"),
  {
    configure: [
      {
        property: "apiKey",
        title: "Key",
        inputMethod: "textfield",
        required: true,
        "x-secret": true,
      },
    ],
  },
);

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
HAXCMS.configDirectory = path.join(testRoot, "_config");
fs.ensureDirSync(HAXCMS.configDirectory);
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const {
  insightsCheck,
  RATE,
} = require("../../src/lib/plugins/insightsCheck.js");
const { mountPluginRoutes } = require("../../src/lib/plugins/pluginRoutes.js");

after(() => {
  fs.removeSync(testRoot);
});

const SIGNED_IN = {
  userName: "admin",
  jwt: true,
  userToken: false,
  siteToken: true,
};
let made = null;
async function site() {
  if (!made) {
    await HAXCMS.loadSite("insights-check", true);
    made = true;
  }
  return HAXCMS.loadSite("insights-check");
}
async function post(body, { auth = SIGNED_IN, noSite = false, at } = {}) {
  const routes = [];
  const add = (method) => (p, h) => routes.push({ method, p, h });
  const app = { all: add("all"), get: add("get"), post: add("post") };
  mountPluginRoutes(app, {
    basePath: "/",
    sitesDirectory: "_sites",
    resolveSite: async () => (noSite ? null : site()),
    resolveAuth: () => auth,
  });
  const p = at || "/x/api/v1/plugins/insights.check";
  const route = routes.find((r) => r.method === "post" && r.p === p);
  assert.ok(route, `${p} is mounted`);
  const res = {
    statusCode: 200,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(k, v) {
      this.headers[k] = v;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
  await route.h({ method: "POST", body, query: {}, headers: {} }, res);
  return res;
}
const refusal = async (body) => {
  const res = await post(body);
  return [res.statusCode, res.body.data.message];
};

describe("POST x/api/v1/plugins/insights.check", () => {
  test("answers at the root, and under a site's own folder", async () => {
    for (const at of [
      "/x/api/v1/plugins/insights.check",
      "/_sites/*/x/api/v1/plugins/insights.check",
    ]) {
      assert.equal((await post({}, { at })).statusCode, 200, at);
    }
  });

  test("needs the access token and the site token", async () => {
    for (const auth of [
      { ...SIGNED_IN, jwt: false },
      { ...SIGNED_IN, siteToken: false },
      { ...SIGNED_IN, siteToken: false, userToken: true },
    ]) {
      const res = await post({}, { auth });
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.data.results, undefined);
    }
    assert.equal((await post({}, { noSite: true })).statusCode, 401);
  });

  test("results by name, the state of each plugin that could answer, and nothing a plugin did not declare", async () => {
    const res = await post({ url: "https://field-notes.example.edu/" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Cache-Control"], "no-store");
    const { results, providers } = res.body.data;
    assert.deepEqual(Object.keys(results), ["audit.echo"]);
    assert.equal(results["audit.echo"].plugin, "t-echo");
    // a read is a read: fresh is never passed on by itself
    assert.deepEqual(results["audit.echo"].summary.input, {
      url: "https://field-notes.example.edu/",
    });
    const state = Object.fromEntries(providers.map((p) => [p.plugin, p.state]));
    assert.equal(state["t-echo"], "on");
    assert.equal(state["t-keyed"], "needs-settings");
    assert.equal(
      state["t-throws"],
      "on",
      "a plugin that throws gives no result",
    );
    const keyed = providers.find((p) => p.plugin === "t-keyed");
    assert.deepEqual(keyed.provides, ["audit.keyed"]);
    assert.equal(keyed.title, "Title of t-keyed");
    assert.equal(typeof keyed.settingsEditable, "boolean");
  });

  test("only the names asked for", async () => {
    const res = await post({ provides: ["audit.keyed"] });
    assert.deepEqual(res.body.data.results, {});
    assert.deepEqual(
      res.body.data.providers.map((p) => p.plugin),
      ["t-keyed"],
    );
  });

  test("a new check passes fresh on", async () => {
    const res = await post({ provides: ["audit.echo"], fresh: true });
    assert.equal(res.body.data.results["audit.echo"].summary.input.fresh, true);
  });

  test("refuses what is not a result name, an http(s) address or a list of pages", async () => {
    assert.deepEqual(await refusal({ fresh: true }), [
      400,
      "provides is required",
    ]);
    for (const provides of ["audit.echo", [], ["echo"], ["../x"], [1]]) {
      assert.deepEqual(await refusal({ provides }), [
        400,
        "invalid provides value",
      ]);
    }
    for (const url of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "https://me:secret@example.edu/",
      "https://example.edu/a b",
      `https://example.edu/${"a".repeat(2000)}`,
      5,
    ]) {
      assert.deepEqual(await refusal({ url }), [400, "invalid url value"]);
    }
    assert.deepEqual(await refusal({ pages: [""] }), [
      400,
      "invalid pages value",
    ]);
  });

  test("a body that is not an object is an empty request", async () => {
    for (const body of [undefined, null, [], "x"]) {
      assert.equal((await post(body)).statusCode, 200);
    }
  });
});

describe("insightsCheck", () => {
  const entries = [
    { id: "a", title: "A", status: "active" },
    { id: "off", title: "Off", status: "disabled", offered: true, unfit: [] },
    { id: "hid", title: "Not offered", status: "disabled", offered: false },
    { id: "ban", title: "B", status: "disabled", offered: true, blocked: true },
    { id: "cant", title: "C", status: "disabled", offered: true, unfit: [{}] },
    { id: "bad", title: "R", status: "refused", offered: true },
    { id: "idle", title: "I", status: "inactive", unmet: [{ key: "x" }] },
  ];
  const fake = (calls = []) => ({
    get: () => ({
      manifest: {
        implements: [{ name: "insights.check", provides: ["audit.x"] }],
      },
    }),
    callContract: async (name, op, input) => {
      calls.push([name, op, input]);
      return [{ plugin: "a", result: null }];
    },
  });

  test("offers only a plugin this site can turn on here", async () => {
    const r = await insightsCheck(fake(), entries, {});
    assert.deepEqual(
      r.data.providers.map((p) => `${p.plugin}:${p.state}`),
      ["a:on", "off:off", "idle:inactive"],
    );
  });

  test("new checks are limited per user and site; reads are not, and a later window starts over", async () => {
    const calls = [];
    const ask = (rateKey, now, fresh = true) =>
      insightsCheck(
        fake(calls),
        entries,
        { provides: ["audit.x"], fresh },
        { rateKey, now },
      );
    for (let i = 0; i < RATE.max; i++) {
      assert.equal((await ask("u::s", 1000)).status, 200);
    }
    const refused = await ask("u::s", 1000);
    assert.equal(refused.status, 429);
    assert.equal(refused.retryAfterSeconds, 900);
    assert.equal(calls.length, RATE.max, "a refused check asks nobody");
    assert.equal((await ask("u::s", 1000, false)).status, 200);
    assert.equal((await ask("u::other", 1000)).status, 200);
    assert.equal((await ask("u::s", 1000 + RATE.windowMs)).status, 200);
  });

  test("with no plugins it answers empty", async () => {
    assert.deepEqual(await insightsCheck(null, [], {}), {
      status: 200,
      data: { results: {}, providers: [] },
    });
  });
});

test("ctx.fetch: a plugin may ask for more time, two minutes at most", async () => {
  const { fetchTimeout } = await import(
    "../../src/lib/plugins/HaxcmsPluginHost.mjs"
  );
  assert.equal(fetchTimeout(undefined), undefined);
  assert.equal(fetchTimeout(0), undefined);
  assert.equal(fetchTimeout("60000"), undefined);
  assert.equal(fetchTimeout(55000), 55000);
  assert.equal(fetchTimeout(9e9), 120000);
});

test("ctx.fetch: says it is HAXcms unless the plugin names itself", async () => {
  const { fetchHeaders } = await import(
    "../../src/lib/plugins/HaxcmsPluginHost.mjs"
  );
  const ours = "HAXcms/1.0 (+https://haxtheweb.org)";
  assert.deepEqual(fetchHeaders(undefined), { "user-agent": ours });
  const given = { accept: "text/xml" };
  assert.deepEqual(fetchHeaders(given), {
    accept: "text/xml",
    "user-agent": ours,
  });
  assert.deepEqual(given, { accept: "text/xml" });
  assert.deepEqual(fetchHeaders({ "User-Agent": "mine" }), {
    "User-Agent": "mine",
  });
});
