"use strict";

// A change to a site's plugins is committed to the site's history with the
// change that made it (haxtheweb/issues#3593 T7). The same rule as
// haxcms-php tests/Unit/PluginChangeCommitTest.php.
//
// Constraints honored: CommonJS (.cjs), require(), node:test + node:assert/strict.

const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const { mountPluginRoutes } = require("../../src/lib/plugins/pluginRoutes.js");

const real = {
  enable: pluginSystem.enable,
  disable: pluginSystem.disable,
  saveSettings: pluginSystem.saveSettings,
};
afterEach(() => {
  Object.assign(pluginSystem, real);
});

const SITE_ADMIN = { userName: "admin", jwt: true, siteToken: true };
const SYSTEM_ADMIN = { userName: "admin", jwt: true, userToken: true };

function fakeSite() {
  return {
    commits: [],
    async gitCommit(message) {
      this.commits.push(message);
    },
  };
}

async function call(pathname, plugin, { site, auth, body = {} }) {
  const routes = [];
  const add = (method) => (p, h) => routes.push({ method, p, h });
  const app = { all: add("all"), get: add("get"), post: add("post") };
  mountPluginRoutes(app, {
    basePath: "/",
    sitesDirectory: "_sites",
    resolveSite: async () => site,
    resolveAuth: () => auth,
  });
  const route = routes.find((r) => r.method === "post" && r.p === pathname);
  assert.ok(route, `${pathname} is mounted`);
  const res = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    set() {
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
  await route.h(
    { method: "POST", body, query: {}, headers: {}, params: { plugin } },
    res,
  );
  return res;
}

test("turning a site's plugin on or off commits the site", async () => {
  pluginSystem.enable = async () => ({ status: 200, body: { on: true } });
  pluginSystem.disable = async () => ({ status: 200, body: { on: false } });
  const site = fakeSite();
  let res = await call("/x/api/v1/plugins/:plugin/enable", "log", {
    site,
    auth: SITE_ADMIN,
  });
  assert.equal(res.statusCode, 200);
  res = await call("/x/api/v1/plugins/:plugin/disable", "log", {
    site,
    auth: SITE_ADMIN,
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(site.commits, [
    "Plugin turned on: log",
    "Plugin turned off: log",
  ]);
});

test("a refused change commits nothing", async () => {
  pluginSystem.enable = async () => ({
    status: 409,
    body: { error: "needs another plugin" },
  });
  const site = fakeSite();
  const res = await call("/x/api/v1/plugins/:plugin/enable", "log", {
    site,
    auth: SITE_ADMIN,
  });
  assert.equal(res.statusCode, 409);
  assert.deepEqual(site.commits, []);
  // nor does one made without the site's token
  pluginSystem.enable = async () => ({ status: 200, body: {} });
  const denied = await call("/x/api/v1/plugins/:plugin/enable", "log", {
    site,
    auth: { userName: "admin", jwt: true, siteToken: false },
  });
  assert.equal(denied.statusCode, 401);
  assert.deepEqual(site.commits, []);
});

test("saved plugin settings are committed; a commit that fails does not fail the save", async () => {
  pluginSystem.saveSettings = async () => ({ status: 200, body: { ok: 1 } });
  const site = fakeSite();
  let res = await call("/x/api/v1/plugins/:plugin/settings", "log", {
    site,
    auth: SITE_ADMIN,
    body: { values: { level: "info" } },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(site.commits, ["Plugin settings saved: log"]);
  site.gitCommit = async () => {
    throw new Error("git is not here");
  };
  res = await call("/x/api/v1/plugins/:plugin/settings", "log", {
    site,
    auth: SITE_ADMIN,
    body: { values: { level: "debug" } },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { status: 200, data: { ok: 1 } });
});

test("a system-wide change has no site to commit", async () => {
  let asked = 0;
  pluginSystem.enable = async () => {
    asked++;
    return { status: 200, body: {} };
  };
  const res = await call("/system/api/v1/plugins/:plugin/enable", "log", {
    site: null,
    auth: SYSTEM_ADMIN,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(asked, 1);
});

test("an id that is not a plugin id is left out of the message", async () => {
  pluginSystem.enable = async () => ({ status: 200, body: {} });
  const site = fakeSite();
  await call("/x/api/v1/plugins/:plugin/enable", 'x" --amend "', {
    site,
    auth: SITE_ADMIN,
  });
  assert.deepEqual(site.commits, ["Plugin turned on"]);
});
