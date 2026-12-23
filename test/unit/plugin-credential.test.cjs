"use strict";

// A bearer token a plugin issued is accepted as the person who approved it, for this one request. The same rules as
// haxcms-php tests/Unit/PluginCredentialTest.php.
//
// Constraints honored: CommonJS (.cjs), require(), node:test + node:assert/strict.

const { test, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const {
  pluginCredentialMiddleware,
  apiPathOf,
} = require("../../src/lib/plugins/pluginCredential.js");
const routes = require("../../src/lib/plugins/pluginRoutes.js");

const TOKEN = "hax_at_00ff";
const real = {
  systemHost: pluginSystem.systemHost,
  settle: pluginSystem.settle,
};
let asked;
let answer;

const plugin = {
  id: "demo",
  status: "active",
  ops: { demoRead: { verb: "get", path: "/things/{id}", scope: "system" } },
};

beforeEach(() => {
  asked = [];
  answer = (subject) => ({ subject: { ...subject, user: { id: "admin" } } });
  pluginSystem.systemHost = async () => ({
    plugins: [plugin],
    get: (id) => (id === "demo" ? plugin : null),
    fire: async (hook, subject) => {
      asked.push({ hook, ...subject });
      return answer(subject);
    },
  });
  pluginSystem.settle = async () => {};
});
after(() => Object.assign(pluginSystem, real));

async function send(method, url, over = {}) {
  const HAXCMS = {
    HAXCMS_DISABLE_JWT_CHECKS: false,
    isIAMEnabled: () => false,
    validateUser: (name) => name === "admin",
    getJWT: (name) => `a.${name}.c`,
    ...over.haxcms,
  };
  const req = {
    method,
    originalUrl: url,
    query: {},
    headers: {
      authorization: `Bearer ${over.token || TOKEN}`,
      cookie: "session=1",
    },
    cookies: { session: "1" },
  };
  const out = { req, next: false, status: 200, headers: {} };
  const res = {
    set: (k, v) => (out.headers[k] = v),
    status(code) {
      out.status = code;
      return res;
    },
    json: (body) => (out.body = body),
  };
  await pluginCredentialMiddleware(HAXCMS, routes)(req, res, () => {
    out.next = true;
  });
  return out;
}

test("an accepted token becomes the person, without the cookie, and is kept as it was sent", async () => {
  const r = await send("GET", "/system/api/v1/sites?x=1");
  assert.equal(r.next, true);
  assert.equal(r.req.headers.authorization, "Bearer a.admin.c");
  assert.equal(r.req.haxcmsPresentedBearer, TOKEN);
  assert.equal(r.req.headers.cookie, undefined);
  assert.deepEqual(r.req.cookies, {});
  assert.equal(asked[0].hook, "rest.before.request");
  assert.equal(asked[0].path, "/system/api/v1/sites");
  assert.equal(asked[0].headers.cookie, undefined);
  assert.equal(asked[0].headers.authorization, `Bearer ${TOKEN}`);
});

test("a refusal by the plugin ends the request", async () => {
  answer = () => ({ veto: { status: 401, message: "revoked" } });
  let r = await send("GET", "/system/api/v1/sites");
  assert.equal(r.next, false);
  assert.equal(r.status, 401);
  assert.ok(r.headers["WWW-Authenticate"]);
  answer = () => ({ veto: { status: 403, message: "read-only" } });
  r = await send("POST", "/system/api/v1/sites");
  assert.equal(r.status, 403);
  assert.equal(r.body.data.message, "read-only");
});

test("a token nobody knows, or for no account here, is left as it was", async () => {
  for (const user of [undefined, {}, { id: "" }, { id: "nobody" }]) {
    answer = (subject) => ({ subject: { ...subject, user } });
    const r = await send("GET", "/system/api/v1/sites");
    assert.equal(r.next, true);
    assert.equal(r.req.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(r.req.haxcmsPresentedBearer, undefined);
  }
});

test("sign-in, sign-out and routes that hand out tokens are refused in any spelling", async () => {
  for (const [method, url] of [
    ["POST", "/system/api/v1/session/refresh"],
    ["GET", "/system/api/v1/session/refresh"],
    ["POST", "/system/api/v1/Session/Login/"],
    ["DELETE", "/system/api/v1/session"],
    ["POST", "/system/api/v1/session/connection-settings"],
  ]) {
    const r = await send(method, url);
    assert.equal(r.next, false, `${method} ${url}`);
    assert.equal(r.status, 403, `${method} ${url}`);
  }
  for (const url of [
    "/system/api/v1/session",
    "/system/api/v1/session/user",
    "/system/api/v1/session/connection-settings",
  ]) {
    assert.equal((await send("GET", url)).next, true, url);
  }
});

test("a path is decided on in one spelling, and a plugin's route is named", async () => {
  await send("GET", "/system/api/v1/Configuration/API-Keys/");
  assert.equal(asked[0].path, "/system/api/v1/configuration/api-keys");
  assert.equal(asked[0].plugin, null);
  await send("GET", "/system/api/v1/Plugins/demo/things/7");
  assert.equal(asked[1].plugin, "demo");
  assert.equal(asked[1].operationId, "demoRead");
  await send("POST", "/system/api/v1/plugins/demo/settings");
  assert.equal(asked[2].plugin, "demo");
  assert.equal(asked[2].operationId, null);
  await send("GET", "/system/api/v1/plugins/contributions");
  assert.equal(asked[3].plugin, null);
});

test("the site is read from the address", () => {
  assert.deepEqual(apiPathOf("/_sites/course/x/api/v1/items?a=/x/api/"), {
    path: "/x/api/v1/items",
    site: "course",
  });
  assert.deepEqual(apiPathOf("/x/api/v1/items"), {
    path: "/x/api/v1/items",
    site: null,
  });
  // HAXcms in a sub-folder
  assert.deepEqual(apiPathOf("/hax/_sites/course/x/api/v1/items"), {
    path: "/x/api/v1/items",
    site: "course",
  });
  assert.deepEqual(apiPathOf("/hax/system/api/v1/sites"), {
    path: "/system/api/v1/sites",
    site: null,
  });
  assert.equal(apiPathOf("/_sites/%E0/x/api/v1/items"), null);
  assert.equal(apiPathOf("/index.html"), null);
});

test("an address that names both APIs is refused before any plugin is asked", async () => {
  // system routes are also mounted under <sites folder>/*, so each of these is served as a system route
  for (const [method, url] of [
    ["GET", "/_sites/a/x/api/z/system/api/v1/configuration/api-keys"],
    ["POST", "/_sites/a/x/api/z/system/api/v1/session/refresh"],
    ["PUT", "/_sites/a/x/api/z/system/api/v1/plugins/demo/settings"],
    ["GET", "/_sites/a/X/API/z/SYSTEM/API/v1/configuration/api-keys"],
    ["GET", "/_sites/a/x/api/z/System/Api/v1/session"],
    ["GET", "/_sites/a/system/api/v1/sites/x/api/v1/items"],
    ["GET", "/x/api/system/api"],
  ]) {
    const r = await send(method, url);
    assert.equal(r.next, false, `${method} ${url}`);
    assert.equal(r.status, 400, `${method} ${url}`);
    assert.equal(r.req.headers.authorization, `Bearer ${TOKEN}`);
  }
  assert.equal(asked.length, 0);
  assert.deepEqual(apiPathOf("/_sites/a/x/api/z/system/api/v1/sites"), {
    ambiguous: true,
  });
  // a query string is not part of the address
  assert.equal(
    (await send("GET", "/x/api/v1/items?to=/system/api/")).next,
    true,
  );
});

test("the site is the folder the site API itself reads from the address", () => {
  const read = (url) => apiPathOf(url, "_sites");
  assert.equal(
    read("/_sites/course/pages/intro/x/api/v1/items").site,
    "course",
  );
  assert.equal(read("/_sites//course/x/api/v1/items").site, "course");
  assert.equal(read("/_sites/al%70ha/x/api/v1/items").site, "alpha");
  // only the install's own sites folder names a site
  assert.equal(read("/sites/course/x/api/v1/items").site, null);
  assert.equal(read("/_SITES/course/x/api/v1/items").site, null);
  assert.equal(read("/x/api").path, "/x/api");
  assert.equal(read("/x/apis/v1/items"), null);
});

test("the shipped MCP plugin keeps a site-bound token to its own site on real addresses", async () => {
  const mcp = (
    await import(
      "../../src/lib/plugins/spec/optional-plugins/mcp/src/nodejs/index.js"
    )
  ).default;
  const check = mcp.contracts["oauth.resource"].check;
  const ctx = {
    settings: { readOnly: false, serverUrl: "https://mcp.example" },
    site: null,
    plugins: { operations: async () => [] },
  };
  const grant = { scopes: ["mcp:read", "mcp:write"], site: "site-a" };
  const ask = async (method, url) => {
    const at = apiPathOf(url, "_sites");
    assert.ok(at && !at.ambiguous, url);
    const out = await check(ctx, {
      grant,
      request: {
        method,
        path: at.path,
        plugin: null,
        operationId: null,
        site: at.site,
      },
    });
    return !out || out.allow !== false;
  };
  // its own site, and who it is
  assert.equal(await ask("GET", "/_sites/site-a/x/api/v1/items"), true);
  assert.equal(await ask("POST", "/_sites/site-a/x/api/v1/items"), true);
  assert.equal(await ask("GET", "/_sites/Site-A/x/api/v1/items"), true);
  assert.equal(await ask("GET", "/system/api/v1/session"), true);
  assert.equal(await ask("GET", "/system/api/v1/sites/site-a"), true);
  // every other site, the list of sites, and anything that writes to the system
  assert.equal(await ask("GET", "/_sites/site-b/x/api/v1/items"), false);
  assert.equal(
    await ask("GET", "/_sites/site-b/pages/site-a/x/api/v1/items"),
    false,
  );
  assert.equal(await ask("GET", "/system/api/v1/sites"), false);
  assert.equal(await ask("GET", "/system/api/v1/sites/site-b"), false);
  assert.equal(await ask("GET", "/system/api/v1/sites/site-ab"), false);
  assert.equal(await ask("GET", "/system/api/v1/sites/site-b/download"), false);
  assert.equal(await ask("POST", "/system/api/v1/sites/site-a/archive"), false);
  assert.equal(await ask("GET", "/system/api/v1/users"), false);
  // an address that names no site cannot be the token's site
  assert.equal(await ask("GET", "/x/api/v1/items"), false);
  // and one that names two APIs never reaches a plugin
  assert.deepEqual(
    apiPathOf("/_sites/site-b/x/api/v1/items/system/api/v1/session", "_sites"),
    {
      ambiguous: true,
    },
  );
});

test("plugins are not asked about a JWT, about pages, or where IAM signs people in", async () => {
  await send("GET", "/system/api/v1/sites", { token: "aa.bb.cc" });
  await send("GET", "/_sites/course/index.html");
  const iam = await send("GET", "/system/api/v1/sites", {
    haxcms: { isIAMEnabled: () => true },
  });
  assert.equal(iam.next, true);
  assert.equal(iam.req.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(asked.length, 0);
});

test("when a token cannot be checked the request stops", async () => {
  answer = () => {
    throw new Error("disk");
  };
  const r = await send("GET", "/system/api/v1/sites");
  assert.equal(r.next, false);
  assert.equal(r.status, 503);
});

test("a plugin's own page shows only what core wrote", () => {
  const html = routes.pluginPage(
    "demo-page",
    '<b>"x"',
    "/system/api/v1/plugins/demo/assets/a.js",
  );
  assert.ok(html.includes("<main><demo-page></demo-page></main>"));
  assert.ok(html.includes("<title>&lt;b&gt;&quot;x&quot;</title>"));
});
