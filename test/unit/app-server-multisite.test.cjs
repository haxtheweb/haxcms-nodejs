"use strict";

// In-process integration tests that boot the real server from src/app.js in
// MULTI-SITE mode (no site.json at the runtime root) against a temp runtime:
// seeded _config, a created site, ephemeral port via PORT=0, and runtime
// credential overrides. Follows the conformance harness boot pattern
// (require src/app.js, await serverReady, drive the real HTTP surface).
//
// Server-boot discipline honored: ephemeral port only (PORT=0), temp runtime
// dirs via fs.mkdtempSync, JWT/test credentials in the temp runtime only,
// and the server is closed in test.after.
//
// Constraints honored: CommonJS (.cjs), require(), globalThis (not window), NO
// optional chaining (explicit && guards), node:test + node:assert/strict.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const vm = require("node:vm");
const axios = require("axios");
const { installDayFeed } = require("../_helpers/day-feed-plugin.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const APP_ENTRY_PATH = path.join(REPO_ROOT, "src", "app.js");
const BOILERPLATE_SYSTEMSETUP = path.join(
  REPO_ROOT,
  "src",
  "boilerplate",
  "systemsetup",
);

const SITE_NAME = "appmultisite";
const TEST_USER_NAME = "app-server-user";
const TEST_USER_PASSWORD = "app-server-pass";
const GIT_AUTHOR_NAME = "HAXcms App Server Unit";
const GIT_AUTHOR_EMAIL = "app-server-unit@local.invalid";

function captureEnv(key) {
  return {
    exists: Object.prototype.hasOwnProperty.call(process.env, key),
    value: process.env[key],
  };
}

function restoreEnv(key, snapshot) {
  if (!snapshot || snapshot.exists !== true) {
    delete process.env[key];
    return;
  }
  process.env[key] = snapshot.value;
}

const envSnapshots = {
  PORT: captureEnv("PORT"),
  HAXCMS_ROOT: captureEnv("HAXCMS_ROOT"),
  HAXCMS_ENABLE_SSL: captureEnv("HAXCMS_ENABLE_SSL"),
  NODE_ENV: captureEnv("NODE_ENV"),
  GIT_AUTHOR_NAME: captureEnv("GIT_AUTHOR_NAME"),
  GIT_AUTHOR_EMAIL: captureEnv("GIT_AUTHOR_EMAIL"),
  GIT_COMMITTER_NAME: captureEnv("GIT_COMMITTER_NAME"),
  GIT_COMMITTER_EMAIL: captureEnv("GIT_COMMITTER_EMAIL"),
};

const originalCwd = process.cwd();
const tempRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "haxcms-app-multisite-"),
);
const runtimeRoot = path.join(tempRoot, "runtime");
const configRoot = path.join(runtimeRoot, "_config");
const sitesRoot = path.join(runtimeRoot, "_sites");

function seedRuntimeConfig() {
  fs.ensureDirSync(configRoot);
  fs.writeFileSync(path.join(configRoot, ".isHAXcmsConfig"), "");
  const seedFiles = [
    "config.json",
    "my-custom-elements.js",
    "userData.json",
    "config.php",
    ".htaccess",
    ".user-files-htaccess",
  ];
  for (let i = 0; i < seedFiles.length; i++) {
    fs.copySync(
      path.join(BOILERPLATE_SYSTEMSETUP, seedFiles[i]),
      path.join(configRoot, seedFiles[i]),
    );
  }
  fs.ensureDirSync(path.join(configRoot, "tmp"));
  fs.ensureDirSync(path.join(configRoot, "cache"));
  fs.ensureDirSync(path.join(configRoot, "user"));
  fs.ensureDirSync(path.join(configRoot, "user", "files"));
  fs.ensureDirSync(path.join(configRoot, "user", "skeletons"));
  fs.ensureDirSync(path.join(configRoot, "skeletons"));
  fs.ensureDirSync(path.join(configRoot, "settings"));
  fs.ensureDirSync(path.join(configRoot, "node_modules"));
}

fs.ensureDirSync(sitesRoot);
seedRuntimeConfig();
fs.writeFileSync(
  path.join(configRoot, ".user"),
  JSON.stringify(
    { name: TEST_USER_NAME, password: TEST_USER_PASSWORD },
    null,
    2,
  ),
);
// deployment-root agent skills discovery fixture
fs.ensureDirSync(path.join(runtimeRoot, ".well-known", "agent-skills"));
fs.writeFileSync(
  path.join(runtimeRoot, ".well-known", "agent-skills", "index.json"),
  JSON.stringify({
    skills: [{ name: "unit-skill", url: "unit-skill/SKILL.md" }],
  }),
);
// published directory fixture served by the _published route
fs.ensureDirSync(path.join(runtimeRoot, "_published"));
fs.writeFileSync(
  path.join(runtimeRoot, "_published", "pub.txt"),
  "published asset",
);

process.chdir(runtimeRoot);
// trailing slash required: HAXCMS.js string-concats HAXCMS_ROOT + sitesDirectory
process.env.HAXCMS_ROOT = runtimeRoot + "/";
process.env.PORT = "0";
process.env.GIT_AUTHOR_NAME = GIT_AUTHOR_NAME;
process.env.GIT_AUTHOR_EMAIL = GIT_AUTHOR_EMAIL;
process.env.GIT_COMMITTER_NAME = GIT_AUTHOR_NAME;
process.env.GIT_COMMITTER_EMAIL = GIT_AUTHOR_EMAIL;
delete process.env.HAXCMS_ENABLE_SSL;

globalThis.HAXCMS_RUNTIME_CREDENTIALS = {
  username: TEST_USER_NAME,
  password: TEST_USER_PASSWORD,
};

installDayFeed(runtimeRoot);
const { pathProxy } = require("../_helpers/path-proxy.cjs");
const siteRedirects = require("../../src/lib/siteRedirects.js");
const appModule = require(APP_ENTRY_PATH);
const { HAXCMS } = require(path.join(REPO_ROOT, "src", "lib", "HAXCMS.js"));

async function request(method, url, options) {
  const config = {
    method: method,
    url: url,
    validateStatus: function () {
      return true;
    },
  };
  if (options && options.headers) {
    config.headers = options.headers;
  }
  if (options && Object.prototype.hasOwnProperty.call(options, "data")) {
    config.data = options.data;
  }
  if (options && options.maxRedirects === 0) {
    config.maxRedirects = 0;
  }
  const response = await axios(config);
  return {
    status: response.status,
    headers: response.headers || {},
    bodyText:
      typeof response.data === "string"
        ? response.data
        : response.data === null || response.data === undefined
          ? ""
          : JSON.stringify(response.data),
  };
}

function parseAppSettings(scriptSource) {
  const sandbox = { window: {} };
  vm.runInNewContext(String(scriptSource), sandbox, { timeout: 2000 });
  if (!sandbox.window || !sandbox.window.appSettings) {
    throw new Error(
      "Unable to parse appSettings from connection-settings response",
    );
  }
  return sandbox.window.appSettings;
}

const runtime = {
  baseUrl: "",
  jwt: "",
  loginCookie: "",
  userToken: "",
  siteToken: "",
  sitePageId: "",
};

test.before(async () => {
  const port = await appModule.serverReady;
  runtime.baseUrl = "http://127.0.0.1:" + port;
  // create a site through the real creation path for the static/variant tests
  await HAXCMS.createSite(SITE_NAME);
  const siteDir = path.join(sitesRoot, SITE_NAME);
  fs.ensureDirSync(path.join(siteDir, "theme"));
  fs.writeFileSync(
    path.join(siteDir, "theme", "style.css"),
    "body { margin: 0 }",
  );
  fs.writeFileSync(
    path.join(siteDir, "files", "forced-download.html"),
    "<p>download me</p>",
  );
  // login through the real session route for the JWT/user token
  const login = await request(
    "POST",
    runtime.baseUrl + "/system/api/v1/session/login",
    {
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      data: JSON.stringify({
        username: TEST_USER_NAME,
        password: TEST_USER_PASSWORD,
      }),
    },
  );
  assert.equal(login.status, 200, login.bodyText);
  const loginBody = JSON.parse(login.bodyText);
  runtime.jwt = loginBody.jwt;
  // keep the session cookies the browser would hold after this login
  runtime.loginCookie = []
    .concat(login.headers["set-cookie"] || [])
    .map(function (c) {
      return String(c).split(";")[0];
    })
    .join("; ");
  // Security (SEC-SESSION): request tokens are only handed to authenticated
  // callers, so fetch connection-settings with the login JWT
  const settings = await request(
    "GET",
    runtime.baseUrl + "/system/api/v1/session/connection-settings",
    {
      headers: {
        accept: "application/javascript",
        authorization: "Bearer " + runtime.jwt,
      },
    },
  );
  assert.equal(settings.status, 200, settings.bodyText);
  const appSettings = parseAppSettings(settings.bodyText);
  runtime.userToken = appSettings.userToken;
  const siteSettings = await request(
    "GET",
    runtime.baseUrl + "/system/api/v1/session/connection-settings",
    {
      headers: {
        accept: "application/javascript",
        authorization: "Bearer " + runtime.jwt,
        referer: runtime.baseUrl + "/_sites/" + SITE_NAME + "/",
      },
    },
  );
  assert.equal(siteSettings.status, 200, siteSettings.bodyText);
  const siteAppSettings = parseAppSettings(siteSettings.bodyText);
  runtime.siteToken = siteAppSettings.siteToken;
});

test.after(async () => {
  if (appModule.server && typeof appModule.server.close === "function") {
    await new Promise(function (resolve) {
      appModule.server.close(function () {
        resolve();
      });
    });
  }
  process.chdir(originalCwd);
  restoreEnv("PORT", envSnapshots.PORT);
  restoreEnv("HAXCMS_ROOT", envSnapshots.HAXCMS_ROOT);
  restoreEnv("HAXCMS_ENABLE_SSL", envSnapshots.HAXCMS_ENABLE_SSL);
  restoreEnv("NODE_ENV", envSnapshots.NODE_ENV);
  restoreEnv("GIT_AUTHOR_NAME", envSnapshots.GIT_AUTHOR_NAME);
  restoreEnv("GIT_AUTHOR_EMAIL", envSnapshots.GIT_AUTHOR_EMAIL);
  restoreEnv("GIT_COMMITTER_NAME", envSnapshots.GIT_COMMITTER_NAME);
  restoreEnv("GIT_COMMITTER_EMAIL", envSnapshots.GIT_COMMITTER_EMAIL);
  delete globalThis.HAXCMS_RUNTIME_CREDENTIALS;
  fs.removeSync(tempRoot);
});

// ---------------------------------------------------------------------------
// boot mode + dashboard
// ---------------------------------------------------------------------------
test("server boots in multisite mode on an ephemeral port", async () => {
  assert.equal(HAXCMS.runtimeServerMode, "multisite");
  assert.equal(appModule.serverProtocol, "http");
  assert.ok(runtime.baseUrl.indexOf("http://127.0.0.1:") === 0);
});

test("dashboard index serves the app-hax shell with nonce injection", async () => {
  const result = await request("GET", runtime.baseUrl + "/", {});
  assert.equal(result.status, 200);
  assert.ok(result.bodyText.indexOf("<") !== -1);
  // inline scripts are stamped with the per-request CSP nonce
  assert.ok(result.bodyText.indexOf("nonce=") !== -1);
  // the agentskills discovery index is advertised via the Link header
  assert.ok(
    String(result.headers.link || "").indexOf(
      "agentskills.io/rels/skills-index",
    ) !== -1,
  );
});

test("dashboard index also serves /home, /index.html, and createSite steps", async () => {
  for (const entry of ["/home", "/createSite-step-1"]) {
    const result = await request("GET", runtime.baseUrl + entry, {});
    assert.equal(result.status, 200, entry);
    assert.ok(result.bodyText.indexOf("nonce=") !== -1, entry);
  }
  // /index.html is served raw by express.static (index:false only skips /),
  // so the static file streams without nonce injection
  const indexHtml = await request("GET", runtime.baseUrl + "/index.html", {});
  assert.equal(indexHtml.status, 200);
  assert.ok(indexHtml.bodyText.indexOf("<") !== -1);
});

test("unknown non-API paths get the dashboard shell as an HTML 404", async () => {
  const result = await request(
    "GET",
    runtime.baseUrl + "/totally-random-page",
    {},
  );
  // the shell renders the dashboard's own not-found view, but the status
  // says the page does not exist (haxcms-php index.php does the same)
  assert.equal(result.status, 404);
  assert.ok(result.bodyText.indexOf("<") !== -1);
  assert.equal(
    String(result.headers["content-type"]).split(";")[0],
    "text/html",
  );
});

test("dashboard pages answer 200 as HTML, including search and index.php", async () => {
  for (const entry of [
    "/search",
    "/index.php",
    "/home/",
    "/createSite-step-2",
  ]) {
    const result = await request("GET", runtime.baseUrl + entry, {});
    assert.equal(result.status, 200, entry);
    assert.equal(
      String(result.headers["content-type"]).split(";")[0],
      "text/html",
      entry,
    );
  }
});

test("OPTIONS preflight answers 200 for any path", async () => {
  const result = await request(
    "OPTIONS",
    runtime.baseUrl + "/anything/at/all",
    {},
  );
  assert.equal(result.status, 200);
});

test("CORS headers are emitted only on the API surfaces, with Vary: Origin", async () => {
  // Security: API responses carry the CORS grant and vary on Origin so shared
  // caches never hand one origin's answer to another
  const apiUrls = [
    runtime.baseUrl + "/system/api/v1/session/connection-settings",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/x/api/v1/site/manifest",
  ];
  for (let i = 0; i < apiUrls.length; i++) {
    const result = await request("GET", apiUrls[i], {
      headers: { origin: "https://editor.example" },
    });
    assert.ok(
      typeof result.headers["access-control-allow-origin"] === "string",
      apiUrls[i] + " carries Access-Control-Allow-Origin",
    );
    assert.ok(
      String(result.headers.vary || "")
        .toLowerCase()
        .indexOf("origin") !== -1,
      apiUrls[i] + " varies on Origin (got: " + result.headers.vary + ")",
    );
    const preflight = await request("OPTIONS", apiUrls[i], {
      headers: { origin: "https://editor.example" },
    });
    assert.ok(
      typeof preflight.headers["access-control-allow-origin"] === "string",
    );
  }
  // static / document responses are same-origin only: no CORS grant
  const docUrls = [
    runtime.baseUrl + "/",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/site.json",
  ];
  for (let i = 0; i < docUrls.length; i++) {
    const result = await request("GET", docUrls[i], {
      headers: { origin: "https://editor.example", accept: "text/html" },
    });
    assert.equal(
      result.headers["access-control-allow-origin"],
      undefined,
      docUrls[i] + " must not carry Access-Control-Allow-Origin",
    );
  }
  const docPreflight = await request(
    "OPTIONS",
    runtime.baseUrl + "/anything/at/all",
    {},
  );
  assert.equal(docPreflight.status, 200);
  assert.equal(docPreflight.headers["access-control-allow-origin"], undefined);
});

test("every response carries a CSP without script 'unsafe-inline'", async () => {
  const paths = ["/", "/_sites/" + SITE_NAME + "/", "/does-not-exist.txt"];
  for (let i = 0; i < paths.length; i++) {
    const result = await request("GET", runtime.baseUrl + paths[i], {});
    const csp = String(result.headers["content-security-policy"] || "");
    assert.ok(/(^|;\s*)default-src /.test(csp), paths[i] + ": " + csp);
    const scriptSrc = (csp.match(/(?:^|;\s*)script-src ([^;]*)/) || [])[1];
    assert.ok(scriptSrc, paths[i] + ": " + csp);
    assert.ok(scriptSrc.indexOf("'unsafe-inline'") === -1, paths[i]);
  }
});

test("CSP carries base-uri and form-action self", async () => {
  const result = await request("GET", runtime.baseUrl + "/", {});
  const csp = String(result.headers["content-security-policy"] || "");
  assert.ok(/(^|;\s*)base-uri 'self'(;|$)/.test(csp), csp);
  assert.ok(/(^|;\s*)form-action 'self'(;|$)/.test(csp), csp);
});

test("CSP sends no frame-ancestors by default so LMS tools can iframe sites", async () => {
  const result = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/",
    { headers: { accept: "text/html" } },
  );
  const csp = String(result.headers["content-security-policy"] || "");
  assert.ok(!/frame-ancestors/.test(csp), csp);
});

test("site pages send no X-Frame-Options; the dashboard only by its own origin", async () => {
  const sitePage = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/",
    { headers: { accept: "text/html" } },
  );
  assert.equal(sitePage.headers["x-frame-options"], undefined);
  assert.ok(
    !/frame-ancestors/.test(
      String(sitePage.headers["content-security-policy"] || ""),
    ),
  );
  for (const dashboardPath of ["/", "/home", "/some-unknown-dashboard-path"]) {
    const dashboard = await request("GET", runtime.baseUrl + dashboardPath, {
      headers: { accept: "text/html" },
    });
    assert.equal(
      dashboard.headers["x-frame-options"],
      "SAMEORIGIN",
      dashboardPath,
    );
    const csp = String(dashboard.headers["content-security-policy"] || "");
    assert.ok(/(^|;\s*)frame-ancestors 'self'(;|$)/.test(csp), csp);
    assert.equal(csp.match(/frame-ancestors/g).length, 1, csp);
    assert.ok(/script-src [^;]*'nonce-/.test(csp), csp);
  }
});

test("config.security.frameAncestors is sanitized into a CSP source list", () => {
  const saved = HAXCMS.config.security;
  try {
    HAXCMS.config.security = {};
    assert.deepEqual(appModule.configuredFrameAncestors(), []);
    HAXCMS.config.security = {
      frameAncestors: ["'self'", "https://*.instructure.com", "bad;value", ""],
    };
    assert.deepEqual(appModule.configuredFrameAncestors(), [
      "'self'",
      "https://*.instructure.com",
    ]);
    HAXCMS.config.security = {
      frameAncestors: "'self' https://lms.example.edu",
    };
    assert.deepEqual(appModule.configuredFrameAncestors(), [
      "'self'",
      "https://lms.example.edu",
    ]);
  } finally {
    HAXCMS.config.security = saved;
  }
});

test("production deployment warnings fire only when allowedHosts / trusted proxies are unset", () => {
  const warningsFor = (production, allowedHosts, trustProxy) =>
    appModule.getProductionDeploymentWarnings({
      isProductionRuntime: () => production,
      getAllowedHosts: () => allowedHosts,
      getTrustProxySetting: () => trustProxy,
    });
  assert.deepEqual(warningsFor(false, [], false), []);
  const both = warningsFor(true, [], false);
  assert.equal(both.length, 2);
  assert.ok(both[0].indexOf("allowedHosts") !== -1);
  assert.ok(both[1].indexOf("trustedProxies") !== -1);
  const hostsOnly = warningsFor(true, ["cms.example.com"], false);
  assert.equal(hostsOnly.length, 1);
  assert.ok(hostsOnly[0].indexOf("trustedProxies") !== -1);
  assert.deepEqual(warningsFor(true, ["cms.example.com"], ["10.0.0.1"]), []);
  assert.deepEqual(warningsFor(true, ["cms.example.com"], 1), []);
});

test("CORS allows the auth headers the editor sends to the site and system APIs", async () => {
  // a cross-origin editor (dev front end on another port) is preflighted; if
  // Authorization is not allowed the browser drops it and every export is
  // answered as anonymous (401 for pdf / docx / epub)
  const urls = [
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/x/api/v1/site/export/pdf",
    runtime.baseUrl + "/system/api/v1/session/connection-settings",
  ];
  for (let i = 0; i < urls.length; i++) {
    const result = await request("OPTIONS", urls[i], {
      headers: {
        origin: runtime.baseUrl,
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization",
      },
    });
    assert.equal(result.status, 200, urls[i]);
    const allowed = String(result.headers["access-control-allow-headers"] || "")
      .toLowerCase()
      .split(",")
      .map(function (h) {
        return h.trim();
      });
    const required = [
      "authorization",
      "x-haxcms-user-token",
      "x-haxcms-site-token",
    ];
    for (let j = 0; j < required.length; j++) {
      assert.ok(
        allowed.indexOf(required[j]) !== -1,
        urls[i] +
          " must allow " +
          required[j] +
          " (got: " +
          allowed.join(", ") +
          ")",
      );
    }
  }
});

test("site binary exports authenticate by bearer token, never by cookies alone", async () => {
  // Pins the contract the editor client must honor: a logged-in browser that
  // sends only its cookies is anonymous to the site API. The export buttons
  // shipped doing exactly that and 401'd while this suite (which always sent
  // a bearer) stayed green.
  const url =
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/x/api/v1/site/export/docx";
  const cookieHeaders = runtime.loginCookie
    ? { cookie: runtime.loginCookie }
    : {};
  const cookieOnly = await request("GET", url, { headers: cookieHeaders });
  assert.equal(
    cookieOnly.status,
    401,
    "cookies alone must not authenticate a binary export",
  );
  assert.ok(
    cookieOnly.bodyText.indexOf(
      "Authentication required for docx site exports",
    ) !== -1,
    cookieOnly.bodyText,
  );
  const withBearer = await request("GET", url, {
    headers: Object.assign({}, cookieHeaders, {
      authorization: "Bearer " + runtime.jwt,
    }),
  });
  assert.equal(withBearer.status, 200, withBearer.bodyText.substring(0, 300));
});

// ---------------------------------------------------------------------------
// multisite redirects + static site assets
// ---------------------------------------------------------------------------
test("/_sites redirects to the dashboard root with a 302", async () => {
  const result = await request("GET", runtime.baseUrl + "/_sites/", {
    maxRedirects: 0,
  });
  assert.equal(result.status, 302);
  assert.equal(result.headers.location, "/");
});

test("/_sites/ keeps the query string and stays on the root path", async () => {
  const queries = ["?a=1&b=2", "?//evil.example", "?%2F%2Fevil.example"];
  for (let i = 0; i < queries.length; i++) {
    const requestUrl = runtime.baseUrl + "/_sites/" + queries[i];
    const result = await request("GET", requestUrl, { maxRedirects: 0 });
    assert.equal(result.status, 302, queries[i]);
    assert.equal(result.headers.location, "/" + queries[i], queries[i]);
    const resolved = new URL(result.headers.location, requestUrl);
    assert.equal(resolved.origin, new URL(runtime.baseUrl).origin, queries[i]);
    assert.equal(resolved.pathname, "/", queries[i]);
  }
});

test("a bare site name redirects to the trailing slash with a 301", async () => {
  const result = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME,
    {
      maxRedirects: 0,
    },
  );
  assert.equal(result.status, 301);
  // relative "./<name>/" target (no open redirect);
  // resolve it the way a browser does against the request URL
  const requestUrl = runtime.baseUrl + "/_sites/" + SITE_NAME + "?x=1";
  const resolved = new URL(result.headers.location, requestUrl);
  assert.equal(resolved.origin, new URL(runtime.baseUrl).origin);
  assert.equal(resolved.pathname, "/_sites/" + SITE_NAME + "/");
});

test("a hostile single-segment site redirect cannot leave this host", async () => {
  const segments = [
    "%5C%5Cevil.example",
    "evil.example:443",
    "javascript:alert(1)",
    "%2F%2Fevil.example",
  ];
  for (let i = 0; i < segments.length; i++) {
    const requestUrl = runtime.baseUrl + "/_sites/" + segments[i];
    const result = await request("GET", requestUrl, { maxRedirects: 0 });
    if (result.status !== 301) {
      continue;
    }
    const resolved = new URL(result.headers.location, requestUrl);
    assert.equal(resolved.origin, new URL(runtime.baseUrl).origin, segments[i]);
    assert.equal(resolved.pathname.indexOf("/_sites/"), 0, segments[i]);
  }
});

test("/favicon.ico answers the icon, for pages that name none", async () => {
  const icon = await request("GET", runtime.baseUrl + "/favicon.ico", {});
  assert.equal(icon.status, 200);
  assert.match(icon.headers["content-type"], /^image\//);
});

test("site static files serve with content types", async () => {
  const manifest = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/site.json",
    {},
  );
  assert.equal(manifest.status, 200);
  assert.ok(
    String(manifest.headers["content-type"] || "").indexOf("json") !== -1,
  );
  const robots = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/robots.txt",
    {},
  );
  assert.equal(robots.status, 200);
  assert.ok(
    String(robots.headers["content-type"] || "").indexOf("text/plain") !== -1,
  );
  const theme = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/theme/style.css",
    {},
  );
  assert.equal(theme.status, 200);
  assert.ok(
    String(theme.headers["content-type"] || "").indexOf("text/css") !== -1,
  );
  const serviceWorker = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/service-worker.js",
    {},
  );
  assert.equal(serviceWorker.status, 200);
});

test("build assets resolve from the public root", async () => {
  const build = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/build.js",
    {},
  );
  assert.equal(build.status, 200);
  const registry = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/wc-registry.json",
    {},
  );
  assert.equal(registry.status, 200);
});

test("build modules get a browser cache lifetime; registry and site data do not", async () => {
  const modulePath =
    "/build/es6/node_modules/@haxtheweb/a11y-collapse/a11y-collapse.js";
  // dashboard path: served by express.static from the public root
  const dashboardModule = await request(
    "GET",
    runtime.baseUrl + modulePath,
    {},
  );
  assert.equal(dashboardModule.status, 200);
  assert.equal(
    dashboardModule.headers["cache-control"],
    "public, max-age=2592000",
  );
  assert.ok(dashboardModule.headers["etag"]);
  // site path: served by the build-asset fallback
  const siteModule = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + modulePath,
    {},
  );
  assert.equal(siteModule.status, 200);
  assert.equal(siteModule.headers["cache-control"], "public, max-age=2592000");
  const registries = [
    "/wc-registry.json",
    "/wc-registry-graph.json",
    "/_sites/" + SITE_NAME + "/wc-registry.json",
    "/_sites/" + SITE_NAME + "/site.json",
    "/_sites/" + SITE_NAME + "/build.js",
  ];
  for (let i = 0; i < registries.length; i++) {
    const result = await request("GET", runtime.baseUrl + registries[i], {});
    assert.equal(result.status, 200, registries[i]);
    assert.notEqual(
      result.headers["cache-control"],
      "public, max-age=2592000",
      registries[i],
    );
  }
  // the magic script carries the build ID, so it must revalidate every load
  for (const magicPath of ["/build.js", "/_sites/" + SITE_NAME + "/build.js"]) {
    const magic = await request("GET", runtime.baseUrl + magicPath, {});
    assert.match(
      magic.headers["cache-control"] || "",
      /max-age=0\b|no-cache/,
      magicPath,
    );
  }
});

test("the wc-registry-graph asset serves from the public root", async () => {
  const result = await request(
    "GET",
    runtime.baseUrl + "/wc-registry-graph.json",
    {},
  );
  assert.equal(result.status, 200);
  assert.ok(
    String(result.headers["content-type"] || "").indexOf("json") !== -1,
  );
});

test("deployment-root agent skills serve with open CORS", async () => {
  const result = await request(
    "GET",
    runtime.baseUrl + "/.well-known/agent-skills/index.json",
    {},
  );
  assert.equal(result.status, 200);
  assert.equal(result.headers["access-control-allow-origin"], "*");
  // compression appends accept-encoding to the Vary header alongside origin
  assert.ok(
    String(result.headers.vary || "")
      .toLowerCase()
      .indexOf("origin") !== -1,
  );
});

test("site well-known api-catalog serves with the linkset content type", async () => {
  const result = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/.well-known/api-catalog",
    {},
  );
  assert.equal(result.status, 200);
  assert.ok(
    String(result.headers["content-type"] || "").indexOf("linkset+json") !== -1,
  );
  const securityTxt = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/.well-known/security.txt",
    {},
  );
  assert.equal(securityTxt.status, 200);
  assert.ok(
    String(securityTxt.headers["content-type"] || "").indexOf("text/plain") !==
      -1,
  );
});

test("the published directory route serves files from _published", async () => {
  const result = await request(
    "GET",
    runtime.baseUrl + "/_published/pub.txt",
    {},
  );
  assert.equal(result.status, 200);
});

// ---------------------------------------------------------------------------
// security middleware
// ---------------------------------------------------------------------------
test("sensitive config files never web-serve and answer 404", async () => {
  const paths = [
    "/_sites/" + SITE_NAME + "/_config/.user",
    "/_sites/" + SITE_NAME + "/_config/userData.json",
    "/_sites/" + SITE_NAME + "/userData.json",
    "/_sites/" + SITE_NAME + "/apiKeys.json",
    "/%5fconfig/.user",
  ];
  for (let i = 0; i < paths.length; i++) {
    const result = await request("GET", runtime.baseUrl + paths[i], {});
    assert.equal(result.status, 404, paths[i]);
  }
});

test("html files in a site files directory force a download disposition", async () => {
  const result = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/files/forced-download.html",
    {},
  );
  assert.equal(result.status, 200);
  assert.equal(
    String(result.headers["content-disposition"] || ""),
    "attachment",
  );
});

// ---------------------------------------------------------------------------
// page variant serving
// ---------------------------------------------------------------------------
test("site pages render the index with replaced managed head content", async () => {
  // an explicit text/html accept header opts out of variant negotiation
  // (a default application/json accept would serve the index.json sidecar)
  const result = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/",
    {
      headers: { accept: "text/html" },
    },
  );
  assert.equal(result.status, 200);
  assert.ok(result.bodyText.indexOf("haxcms-site-builder") !== -1);
  assert.ok(result.bodyText.indexOf("<haxcms-site-builder") !== -1);
  assert.ok(
    String(result.headers["content-type"] || "").indexOf("text/html") !== -1,
  );
});

test("explicit page variants serve sidecar formats with headers", async () => {
  const base = runtime.baseUrl + "/_sites/" + SITE_NAME + "/home";
  const md = await request("GET", base + ".md", {});
  assert.equal(md.status, 200);
  assert.ok(
    String(md.headers["content-type"] || "").indexOf("text/markdown") !== -1,
  );
  assert.ok(
    String(md.headers["content-location"] || "").indexOf("home.md") !== -1,
  );
  const json = await request("GET", base + ".json", {});
  assert.equal(json.status, 200);
  assert.ok(
    String(json.headers["content-type"] || "").indexOf("application/json") !==
      -1,
  );
  const yaml = await request("GET", base + ".yaml", {});
  assert.equal(yaml.status, 200);
  assert.ok(
    String(yaml.headers["content-type"] || "").indexOf("application/yaml") !==
      -1,
  );
  const xml = await request("GET", base + ".xml", {});
  assert.equal(xml.status, 200);
  assert.ok(
    String(xml.headers["content-type"] || "").indexOf("application/xml") !== -1,
  );
});

test("content negotiation serves the markdown variant via the Accept header", async () => {
  const result = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/home",
    {
      headers: { accept: "text/markdown" },
    },
  );
  assert.equal(result.status, 200);
  assert.ok(
    String(result.headers["content-type"] || "").indexOf("text/markdown") !==
      -1,
  );
  assert.ok(
    String(result.headers.vary || "")
      .toLowerCase()
      .indexOf("accept") !== -1,
  );
});

test("a missing page variant answers a 404 plain text body", async () => {
  const result = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/definitely-not-here.md",
    {},
  );
  assert.equal(result.status, 404);
  assert.equal(result.bodyText, "Not found");
});

test("a missing page without an extension renders the page-miss shell at 404", async () => {
  const result = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/definitely-not-here",
    {},
  );
  assert.equal(result.status, 404);
  assert.ok(result.bodyText.indexOf("haxcms-page-miss") !== -1);
  assert.ok(result.bodyText.indexOf("The page miss, it burns!") !== -1);
});

test("the addresses the front end draws itself answer 200 without a page; other x/ addresses are missing", async () => {
  for (const route of [
    "x/displays/search?search=a",
    "x/displays/tags",
    "x/print/",
  ]) {
    const result = await request(
      "GET",
      runtime.baseUrl + "/_sites/" + SITE_NAME + "/" + route,
      {},
    );
    assert.equal(result.status, 200, route);
    assert.ok(result.bodyText.indexOf("haxcms-page-miss") === -1, route);
    assert.match(result.bodyText, /name="robots" content="noindex/);
  }
  const nope = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/" + "x/nope",
    {},
  );
  assert.equal(nope.status, 404);
  assert.ok(nope.bodyText.indexOf("haxcms-page-miss") !== -1);
});

test("an unpublished page gives nothing about itself in the shell or its variants", async () => {
  const site = await HAXCMS.loadSite(SITE_NAME);
  const item = site.manifest.items.find(function (i) {
    return i.slug === "home";
  });
  const marker = "unpublished-shell-marker-3391";
  const pageFile = path.join(site.siteDirectory, item.location);
  const savedBody = fs.readFileSync(pageFile, "utf8");
  const savedTitle = item.title;
  fs.writeFileSync(pageFile, "<p>" + marker + "</p>");
  item.title = "Title " + marker;
  item.description = "Description " + marker;
  item.metadata = Object.assign({}, item.metadata || {}, { published: false });
  await site.manifest.save(false);
  const base = runtime.baseUrl + "/_sites/" + SITE_NAME + "/home";
  try {
    // the shell still answers 200 (an editor reloading the page gets the app)
    // but carries no body, title or description of the page, and is noindex
    const shell = await request("GET", base, {
      headers: { accept: "text/html" },
    });
    assert.equal(shell.status, 200);
    assert.ok(shell.bodyText.indexOf("<haxcms-site-builder") !== -1);
    assert.equal(shell.bodyText.indexOf(marker), -1);
    assert.ok(
      shell.bodyText.indexOf('<meta name="robots" content="noindex') !== -1,
    );
    assert.equal(String(shell.headers.link || "").indexOf("home."), -1);
    // explicit and negotiated variants do not serve it either
    for (const ext of [".md", ".json", ".yaml", ".xml"]) {
      const variant = await request("GET", base + ext, {});
      assert.equal(variant.status, 404, ext);
      assert.equal(variant.bodyText, "Not found");
    }
    const negotiated = await request("GET", base, {
      headers: { accept: "text/markdown" },
    });
    assert.equal(negotiated.bodyText.indexOf(marker), -1);
    assert.ok(
      String(negotiated.headers["content-type"] || "").indexOf("text/html") !==
        -1,
    );
  } finally {
    fs.writeFileSync(pageFile, savedBody);
    const restored = await HAXCMS.loadSite(SITE_NAME);
    const restoredItem = restored.manifest.items.find(function (i) {
      return i.slug === "home";
    });
    restoredItem.title = savedTitle;
    delete restoredItem.description;
    restoredItem.metadata = Object.assign({}, restoredItem.metadata || {}, {
      published: true,
    });
    await restored.manifest.save(false);
  }
  // published again: the shell inlines the page as before
  const again = await request("GET", base, {
    headers: { accept: "text/html" },
  });
  assert.equal(again.status, 200);
  assert.ok(again.bodyText.indexOf('content="index, follow') !== -1);
});

// ---------------------------------------------------------------------------
// site API auth matrix (validateSiteApiRouteAccess)
// ---------------------------------------------------------------------------
test("site API files route enforces the full auth matrix", async () => {
  const url = runtime.baseUrl + "/_sites/" + SITE_NAME + "/x/api/v1/files";
  const noCreds = await request("GET", url, {});
  assert.equal(noCreds.status, 401);
  assert.equal(
    JSON.parse(noCreds.bodyText).data.message,
    "Authorization bearer token or basic credentials are required for this endpoint",
  );
  const badBearer = await request("GET", url, {
    headers: { authorization: "Bearer not-a-real-jwt" },
  });
  assert.equal(badBearer.status, 403);
  assert.equal(
    JSON.parse(badBearer.bodyText).data.message,
    "Invalid bearer token",
  );
  const badBasic = await request("GET", url, {
    headers: {
      authorization:
        "Basic " +
        Buffer.from(TEST_USER_NAME + ":wrong-pass", "utf8").toString("base64"),
    },
  });
  assert.equal(badBasic.status, 401);
  assert.equal(
    JSON.parse(badBasic.bodyText).data.message,
    "Invalid basic authorization credentials",
  );
  const missingSiteToken = await request("GET", url, {
    headers: { authorization: "Bearer " + runtime.jwt },
  });
  assert.equal(missingSiteToken.status, 403);
  assert.equal(
    JSON.parse(missingSiteToken.bodyText).data.message,
    "X-HAXCMS-Site-Token header is required for this endpoint",
  );
  const invalidSiteToken = await request("GET", url, {
    headers: {
      authorization: "Bearer " + runtime.jwt,
      "X-HAXCMS-Site-Token": "invalid-site-token",
    },
  });
  assert.equal(invalidSiteToken.status, 403);
  assert.equal(
    JSON.parse(invalidSiteToken.bodyText).data.message,
    "Invalid X-HAXCMS-Site-Token header",
  );
  const allowed = await request("GET", url, {
    headers: {
      authorization: "Bearer " + runtime.jwt,
      "X-HAXCMS-Site-Token": runtime.siteToken,
    },
  });
  assert.equal(allowed.status, 200, allowed.bodyText);
});

// A page's id is its folder, so a second page under the same id would share
// the first page's file and replace its content.
test("creating a page under an id the site already has is refused and writes nothing", async () => {
  const itemsUrl = runtime.baseUrl + "/_sites/" + SITE_NAME + "/x/api/v1/items";
  const headers = {
    authorization: "Bearer " + runtime.jwt,
    "X-HAXCMS-Site-Token": runtime.siteToken,
  };
  const create = function (body) {
    return request("POST", itemsUrl, {
      headers: headers,
      data: Object.assign({ site: { name: SITE_NAME } }, body),
    });
  };
  const idsNamed = async function (id) {
    const site = await HAXCMS.loadSite(SITE_NAME);
    return site.manifest.items.filter(function (item) {
      return item.id === id;
    });
  };
  const first = await create({
    node: { id: "dup-check", title: "First", contents: "<p>first-body</p>" },
  });
  assert.equal(first.status, 200, first.bodyText);
  const pageFile = path.join(
    runtimeRoot,
    "_sites",
    SITE_NAME,
    "pages",
    "dup-check",
    "index.html",
  );
  const firstBody = fs.readFileSync(pageFile, "utf8");
  // the same id again, as a single page
  const second = await create({
    node: { id: "dup-check", title: "Second", contents: "<p>second-body</p>" },
  });
  assert.equal(second.status, 400, second.bodyText);
  assert.equal(JSON.parse(second.bodyText).data.code, "OUTLINE_INVALID");
  // another spelling of the same stored id
  const respelled = await create({
    node: { id: "../dup-check", title: "Third", contents: "<p>third</p>" },
  });
  assert.equal(respelled.status, 400, respelled.bodyText);
  // the same id again inside a bulk request: no page of that request is made
  const bulkExisting = await create({
    items: [
      { id: "dup-bulk-new", title: "Bulk new", contents: "<p>x</p>" },
      { id: "dup-check", title: "Bulk clash", contents: "<p>bulk-body</p>" },
    ],
  });
  assert.equal(bulkExisting.status, 400, bulkExisting.bodyText);
  // one id twice within a single bulk request
  const bulkTwice = await create({
    items: [
      { id: "dup-twice", title: "One", contents: "<p>one</p>" },
      { id: "dup-twice", title: "Two", contents: "<p>two</p>" },
    ],
  });
  assert.equal(bulkTwice.status, 400, bulkTwice.bodyText);
  assert.equal((await idsNamed("dup-check")).length, 1);
  assert.equal((await idsNamed("dup-check"))[0].title, "First");
  assert.equal((await idsNamed("dup-bulk-new")).length, 0);
  assert.equal((await idsNamed("dup-twice")).length, 0);
  assert.equal(fs.readFileSync(pageFile, "utf8"), firstBody);
  // ids that are free, and requests that name no id, still create pages
  const bulkOk = await create({
    items: [
      { id: "dup-free-a", title: "A", contents: "<p>a</p>" },
      { title: "No id one", contents: "<p>b</p>" },
      { title: "No id two", contents: "<p>c</p>" },
    ],
  });
  assert.equal(bulkOk.status, 200, bulkOk.bodyText);
  assert.equal((await idsNamed("dup-free-a")).length, 1);
});

// haxtheweb/issues#3211: search declares optional auth. Anonymous callers
// (and invalid bearers, which stay public rather than 403) only search
// published, visible pages; a logged-in editor's bearer also searches
// unpublished pages so the Content admin can find them.
test("site API search includes unpublished pages only for a logged-in caller", async () => {
  const site = await HAXCMS.loadSite(SITE_NAME);
  const item = site.manifest.items[0];
  const title = String(item.title);
  item.metadata = Object.assign({}, item.metadata || {}, { published: false });
  await site.manifest.save(false);
  try {
    const url =
      runtime.baseUrl +
      "/_sites/" +
      SITE_NAME +
      "/x/api/v1/search?q=" +
      encodeURIComponent(title);
    const ids = function (result) {
      return JSON.parse(result.bodyText).data.results.map(function (r) {
        return r.id;
      });
    };
    const anon = await request("GET", url, {});
    assert.equal(anon.status, 200, anon.bodyText);
    assert.equal(ids(anon).indexOf(item.id), -1);
    const badBearer = await request("GET", url, {
      headers: { authorization: "Bearer not-a-real-jwt" },
    });
    assert.equal(badBearer.status, 200, badBearer.bodyText);
    assert.equal(ids(badBearer).indexOf(item.id), -1);
    const editor = await request("GET", url, {
      headers: { authorization: "Bearer " + runtime.jwt },
    });
    assert.equal(editor.status, 200, editor.bodyText);
    assert.ok(ids(editor).indexOf(item.id) !== -1, editor.bodyText);
  } finally {
    const restored = await HAXCMS.loadSite(SITE_NAME);
    const restoredItem = restored.manifest.items[0];
    restoredItem.metadata = Object.assign({}, restoredItem.metadata || {}, {
      published: true,
    });
    await restored.manifest.save(false);
  }
});

// ---------------------------------------------------------------------------
// system route auth matrix (systemRouteHandler)
// ---------------------------------------------------------------------------
test("non-open system routes require authentication and reject bad bearers", async () => {
  const url = runtime.baseUrl + "/system/api/v1/status";
  const noCreds = await request("GET", url, {});
  assert.equal(noCreds.status, 401);
  assert.equal(
    JSON.parse(noCreds.bodyText).data.message,
    "Authentication required",
  );
  const badBearer = await request("GET", url, {
    headers: { authorization: "Bearer not-a-real-jwt" },
  });
  assert.equal(badBearer.status, 403);
  assert.equal(
    JSON.parse(badBearer.bodyText).data.message,
    "Invalid bearer token",
  );
});

test("basic authentication satisfies non-open system routes", async () => {
  const url = runtime.baseUrl + "/system/api/v1/status";
  const result = await request("GET", url, {
    headers: {
      authorization:
        "Basic " +
        Buffer.from(TEST_USER_NAME + ":" + TEST_USER_PASSWORD, "utf8").toString(
          "base64",
        ),
      "X-HAXCMS-User-Token": runtime.userToken,
    },
  });
  assert.equal(result.status, 200, result.bodyText);
});

test("authenticated-user system routes require the user token header", async () => {
  const url = runtime.baseUrl + "/system/api/v1/skeletons";
  const missing = await request("PATCH", url, {
    headers: {
      authorization:
        "Basic " +
        Buffer.from(TEST_USER_NAME + ":" + TEST_USER_PASSWORD, "utf8").toString(
          "base64",
        ),
      "content-type": "application/json",
    },
    data: JSON.stringify({ enabledSkeletons: {} }),
  });
  assert.equal(missing.status, 403);
  assert.equal(
    JSON.parse(missing.bodyText).data.message,
    "X-HAXCMS-User-Token header is required for this endpoint",
  );
  const invalid = await request("PATCH", url, {
    headers: {
      authorization:
        "Basic " +
        Buffer.from(TEST_USER_NAME + ":" + TEST_USER_PASSWORD, "utf8").toString(
          "base64",
        ),
      "content-type": "application/json",
      "X-HAXCMS-User-Token": "invalid-user-token",
    },
    data: JSON.stringify({ enabledSkeletons: {} }),
  });
  assert.equal(invalid.status, 403);
  assert.equal(
    JSON.parse(invalid.bodyText).data.message,
    "Invalid X-HAXCMS-User-Token header",
  );
});

test("failed basic auth attempts rate limit with a 429 and Retry-After", async () => {
  const url = runtime.baseUrl + "/system/api/v1/status";
  const badHeader =
    "Basic " +
    Buffer.from("rate-limit-probe:wrong-pass", "utf8").toString("base64");
  // exhaust the configured attempts (default max 5)
  for (let i = 0; i < 5; i++) {
    const result = await request("GET", url, {
      headers: { authorization: badHeader },
    });
    assert.equal(result.status, 401);
  }
  const blocked = await request("GET", url, {
    headers: { authorization: badHeader },
  });
  assert.equal(blocked.status, 429);
  assert.equal(
    JSON.parse(blocked.bodyText).data.message,
    "Too many failed login attempts. Please try again later.",
  );
  assert.ok(Number(blocked.headers["retry-after"]) > 0);
});

// ---------------------------------------------------------------------------
// 405 + Allow dispatch and the error middleware
// ---------------------------------------------------------------------------
test("a registered route with the wrong method answers 405 with Allow", async () => {
  const result = await request(
    "DELETE",
    runtime.baseUrl + "/system/api/v1/status",
    {},
  );
  assert.equal(result.status, 405);
  const allow = String(result.headers.allow || "");
  assert.ok(allow.indexOf("GET") !== -1);
  assert.ok(allow.indexOf("POST") !== -1);
  const body = JSON.parse(result.bodyText);
  assert.equal(body.data.message, "Method not allowed");
  assert.ok(body.data.methods.indexOf("GET") !== -1);
});

// Security (SEC-ROUTE): body-parser failures are client errors answered with the
// {status, message} JSON envelope (never a 500, never logging err.body).
test("malformed JSON bodies reach the error middleware as a 400 JSON envelope", async () => {
  const result = await request(
    "POST",
    runtime.baseUrl + "/system/api/v1/session/login",
    {
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      data: "{ this is not valid json",
    },
  );
  assert.equal(result.status, 400);
  assert.deepEqual(JSON.parse(result.bodyText), {
    status: 400,
    message: "Malformed request body",
  });
});

// ---------------------------------------------------------------------------
// page addresses that look like folders, or hold Unicode letters
// ---------------------------------------------------------------------------
test("a page whose slug has a pages/ or files/ segment, or Unicode letters, is served as a page", async () => {
  const siteDir = path.join(sitesRoot, SITE_NAME);
  const manifestPath = path.join(siteDir, "site.json");
  const original = fs.readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(original);
  const first = manifest.items[0];
  const addItem = function (id, title, slug, parent) {
    manifest.items.push(
      Object.assign({}, first, {
        id: id,
        title: title,
        slug: slug,
        parent: parent,
        order: manifest.items.length,
      }),
    );
  };
  addItem("item-slug-pages", "pages", "pages", null);
  addItem(
    "item-slug-inside",
    "Inside pages",
    "pages/inside-pages",
    "item-slug-pages",
  );
  addItem("item-slug-files", "In files", "guide/files/notes", null);
  addItem("item-slug-unicode", "日本語", "日本語", null);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  try {
    const base = runtime.baseUrl + "/_sites/" + SITE_NAME;
    const pagePaths = [
      "/pages/inside-pages",
      "/guide/files/notes",
      "/" + encodeURIComponent("日本語"),
    ];
    for (let i = 0; i < pagePaths.length; i++) {
      const page = await request("GET", base + pagePaths[i], {
        headers: { accept: "text/html" },
      });
      assert.equal(page.status, 200, pagePaths[i]);
      assert.ok(
        String(page.headers["content-type"] || "").indexOf("text/html") !== -1,
        pagePaths[i],
      );
    }
    // the real folders still answer as folders: a stored page file is served,
    // and a file that is not there is a 404, not a rendered page
    const stored = await request("GET", base + "/" + first.location, {});
    assert.equal(stored.status, 200);
    const missing = await request("GET", base + "/files/not-there.png", {});
    assert.equal(missing.status, 404);
    // a slug nobody has is still a miss
    const miss = await request(
      "GET",
      base + "/" + encodeURIComponent("存在しない"),
      { headers: { accept: "text/html" } },
    );
    assert.equal(miss.status, 404);
  } finally {
    fs.writeFileSync(manifestPath, original);
  }
});

test("a site serves the files its own active plugins wrote, and only those", async (t) => {
  const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
  const site = await HAXCMS.loadSite(SITE_NAME);
  const other = await HAXCMS.createSite("dayfeedoff");
  const user = pluginSystem.userRecord(TEST_USER_NAME);
  const at = (name, file) => `${runtime.baseUrl}/_sites/${name}/${file}`;
  // named in the plugin's manifest, and not a plugin's to give out
  fs.outputFileSync(path.join(site.siteDirectory, "page.html"), "RAW PAGE");
  fs.outputFileSync(path.join(site.siteDirectory, "_config/a.json"), "PRIVATE");
  // there, and in no manifest
  fs.outputFileSync(path.join(site.siteDirectory, "other.ics"), "UNDECLARED");
  fs.outputFileSync(path.join(other.siteDirectory, "day.ics"), "NOT ON HERE");

  assert.equal((await request("GET", at(SITE_NAME, "day.ics"))).status, 404);
  for (const profile of ["self-hosted-multi-site", "haxiam-managed"]) {
    const mocked = t.mock.method(HAXCMS, "getDeploymentProfile", () => profile);
    const on = await pluginSystem.enable(site, "day-feed", { user });
    assert.equal(on.status, 200, JSON.stringify(on.body));

    const feed = await request("GET", at(SITE_NAME, "day.ics?from=calendar"));
    assert.equal(feed.status, 200, profile);
    assert.match(feed.headers["content-type"], /^text\/calendar/);
    assert.match(feed.bodyText, /^BEGIN:VCALENDAR/);
    assert.equal((await request("HEAD", at(SITE_NAME, "day.ics"))).status, 200);
    assert.equal((await request("POST", at(SITE_NAME, "day.ics"))).status, 405);
    assert.equal(
      (await request("GET", at(SITE_NAME, "day-1.json"))).bodyText,
      "{}",
    );
    assert.equal(
      (await request("GET", at(SITE_NAME, "feeds/week.ics"))).bodyText,
      "WEEK",
    );
    for (const [name, file] of [
      [SITE_NAME, "other.ics"],
      [SITE_NAME, "page.html"],
      [SITE_NAME, "_config/a.json"],
      [SITE_NAME, "_config%2fa.json"],
      [SITE_NAME, ".git/config"],
      ["dayfeedoff", "day.ics"],
    ]) {
      const refused = await request("GET", at(name, file));
      assert.ok(refused.status >= 400, `${file}: ${refused.status}`);
      assert.doesNotMatch(
        refused.bodyText,
        /RAW PAGE|PRIVATE|UNDECLARED|NOT ON HERE|\[core\]/,
      );
    }

    const off = await pluginSystem.disable(site, "day-feed", { user });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal((await request("GET", at(SITE_NAME, "day.ics"))).status, 404);
    assert.equal(
      fs.existsSync(path.join(site.siteDirectory, "day.ics")),
      false,
    );
    mocked.mock.restore();
  }
  assert.equal(
    fs.readFileSync(path.join(other.siteDirectory, "day.ics"), "utf8"),
    "NOT ON HERE",
    "another site's files are left alone",
  );
});

// ---------------------------------------------------------------------------
// old page addresses (haxtheweb/issues#3580)
// ---------------------------------------------------------------------------
test("a page saved at a new address answers its old one with a redirect", async () => {
  const site = await HAXCMS.loadSite(SITE_NAME);
  const page = site.manifest.items[0];
  const was = page.slug;
  page.slug = "moved/here";
  await site.manifest.save(false);
  const base = runtime.baseUrl + "/_sites/" + SITE_NAME + "/";
  for (const method of ["GET", "HEAD"]) {
    const res = await request(method, base + was + "?a=1", { maxRedirects: 0 });
    assert.equal(res.status, 301, method);
    assert.equal(res.headers["cache-control"], "no-cache");
    assert.equal(
      new URL(res.headers.location, base + was).href,
      base + "moved/here?a=1",
    );
    assert.equal(res.bodyText, "");
  }
  const variant = await request("GET", base + was + ".json", {
    maxRedirects: 0,
  });
  assert.equal(variant.status, 301);
  assert.equal(
    new URL(variant.headers.location, base + was).href,
    base + "moved/here.json",
  );
  assert.equal((await request("GET", base + was, {})).status, 200);
  assert.equal((await request("GET", base + "never-a-page", {})).status, 404);
  // a new page may use the address: the page wins
  const again = await HAXCMS.loadSite(SITE_NAME);
  again.manifest.items[0].slug = was;
  await again.manifest.save(false);
  const back = await request("GET", base + was, { maxRedirects: 0 });
  assert.equal(back.status, 200);
});

// every way a visitor reaches a site of a multi-site install, self-hosted and
// HAXiam: the answer must lead to the page in the place they came through
for (const profile of ["self-hosted-multi-site", "haxiam-managed"]) {
  test(`an old address leads to the page wherever the site is reached (${profile})`, async (t) => {
    t.mock.method(HAXCMS, "getDeploymentProfile", () => profile);
    await HAXCMS.createSite("moved-" + profile);
    const site = await HAXCMS.loadSite("moved-" + profile);
    const page = site.manifest.items[0];
    page.slug = "first/address";
    await site.manifest.save(false);
    page.slug = "second/address";
    await site.manifest.save(false);
    site.manifest.metadata.site.domain = "https://vanity.example.edu";
    await site.manifest.save(false);
    await siteRedirects.save(site, [
      ...siteRedirects.redirectsOf(site),
      { from: "2019/page.html", item: page.id, source: "import" },
      { from: "apply", url: "https://example.org/apply", source: "manual" },
    ]);
    const direct = `${runtime.baseUrl}/_sites/${site.manifest.metadata.site.name}/`;
    const vanity = await pathProxy(direct, "/");
    const folder = await pathProxy(direct, "/courses/moved/");
    t.after(() => Promise.all([vanity.close(), folder.close()]));
    for (const base of [direct, vanity.url, folder.url]) {
      const leads = async (from, expected) => {
        const res = await request("GET", base + from, { maxRedirects: 0 });
        assert.equal(res.status, 301, base + from);
        assert.equal(res.headers["cache-control"], "no-cache");
        assert.equal(
          new URL(res.headers.location, base + from).href,
          expected,
          base + from,
        );
      };
      await leads("first/address", base + "second/address");
      await leads("first/address/?a=1&b=2", base + "second/address?a=1&b=2");
      await leads("2019/page.html", base + "second/address");
      await leads("apply", "https://example.org/apply");
      assert.equal((await request("GET", base + "second/address")).status, 200);
      const lost = await request("GET", base + "never", { maxRedirects: 0 });
      assert.equal(lost.status, 404);
      const list = "_config/settings/redirects.json";
      assert.equal((await request("GET", base + list)).status, 404);
    }
    // the first site knows nothing of it
    const other = `${runtime.baseUrl}/_sites/${SITE_NAME}/first/address`;
    assert.equal(
      (await request("GET", other, { maxRedirects: 0 })).status,
      404,
    );
  });
}

test("the redirects route lists, adds, deletes and clears, for someone who can edit the site", async () => {
  const site = await HAXCMS.loadSite(SITE_NAME);
  const file = path.join(site.siteDirectory, "_config/settings/redirects.json");
  fs.removeSync(file);
  const page = site.manifest.items[0];
  const api = runtime.baseUrl + "/_sites/" + SITE_NAME + "/x/api/v1";
  const headers = {
    authorization: "Bearer " + runtime.jwt,
    "x-haxcms-site-token": runtime.siteToken,
  };
  const call = async (method, address, data, sent = headers) => {
    const res = await request(method, api + address, {
      headers: sent,
      ...(data === undefined ? {} : { data }),
    });
    return { status: res.status, data: JSON.parse(res.bodyText).data };
  };
  // signed out, and without the site's token
  for (const sent of [{}, { authorization: headers.authorization }]) {
    for (const [method, address] of [
      ["GET", "/redirects"],
      ["POST", "/redirects"],
      ["DELETE", "/redirects?source=auto"],
    ]) {
      const res = await call(
        method,
        address,
        { from: "a", item: page.id },
        sent,
      );
      assert.ok([401, 403].includes(res.status), method + " " + res.status);
    }
  }
  assert.equal(fs.existsSync(file), false);

  assert.deepEqual((await call("GET", "/redirects")).data, {
    redirects: [],
    recording: true,
  });
  const added = await call("POST", "/redirects", {
    from: "/start/",
    item: page.id,
  });
  assert.equal(added.status, 200);
  assert.deepEqual(added.data.redirects, [
    { from: "start", item: page.id, source: "manual" },
  ]);
  const visited = await request(
    "GET",
    runtime.baseUrl + "/_sites/" + SITE_NAME + "/start",
    { maxRedirects: 0 },
  );
  assert.equal(visited.status, 301);
  for (const [sent, status, reason] of [
    [{ from: "start", item: page.id }, 409, "redirect-exists"],
    [{ from: page.slug, item: page.id }, 409, "page-has-address"],
    [{ from: "b", item: "nobody" }, 400, "unknown-page"],
    [{ from: "b", url: "javascript:alert(1)" }, 400, "invalid-redirects"],
    [
      { from: "b", url: "https://example.org/" + "a".repeat(2100) },
      400,
      "invalid-document",
    ],
    [{}, 400, "invalid-redirects"],
  ]) {
    const res = await call("POST", "/redirects", sent);
    assert.equal(res.status, status, reason);
    assert.equal(res.data.reason, reason);
  }

  // the switch is a site setting
  const off = await call("PATCH", "/site/settings", {
    settings: { recordRedirects: false },
  });
  assert.equal(off.data.settings.recordRedirects, false);
  assert.equal((await call("GET", "/redirects")).data.recording, false);
  await call("PATCH", "/site/settings", {
    settings: { recordRedirects: true },
  });

  const moving = await HAXCMS.loadSite(SITE_NAME);
  moving.manifest.items[0].slug = "somewhere/else";
  await moving.manifest.save(false);
  assert.equal((await call("GET", "/redirects")).data.redirects.length, 2);
  for (const bad of ["", "?source=manual", "?from=start&source=auto"]) {
    assert.equal((await call("DELETE", "/redirects" + bad)).status, 400, bad);
  }
  const cleared = await call("DELETE", "/redirects?source=auto");
  assert.deepEqual(
    cleared.data.redirects.map((r) => r.from),
    ["start"],
  );
  assert.equal((await call("DELETE", "/redirects?from=nothing")).status, 404);
  const gone = await call("DELETE", "/redirects?from=start");
  assert.deepEqual(gone.data.redirects, []);
});

// Security (SEC-DOS): one site that cannot be loaded fails its own requests;
// the server, and so every other site, keeps answering.
for (const [name, content, status] of [
  ["no site.json", null, 404],
  ["an empty site.json", "", 500],
  ["a site.json that is not JSON", "<<<<<<< HEAD\n{", 500],
]) {
  test("a site folder with " + name + " does not stop the server", async () => {
    const dir = path.join(sitesRoot, "brokensite");
    fs.ensureDirSync(dir);
    if (content !== null) {
      fs.writeFileSync(path.join(dir, "site.json"), content);
    }
    try {
      for (const address of ["/", "/some-page", "/files/a.txt"]) {
        const broken = await request(
          "GET",
          runtime.baseUrl + "/_sites/brokensite" + address,
        );
        assert.ok(broken.status >= 400, address + " " + broken.status);
        if (address === "/") {
          assert.equal(broken.status, status);
        }
        assert.ok(!broken.bodyText.includes(sitesRoot), "no server path");
      }
      const other = await request(
        "GET",
        runtime.baseUrl + "/_sites/" + SITE_NAME + "/",
      );
      assert.equal(other.status, 200);
    } finally {
      fs.removeSync(dir);
    }
  });
}

test("a site address that cannot be decoded is refused and the server keeps answering", async () => {
  // axios would normalize the address, so send it as is
  const status = await new Promise((resolve, reject) => {
    const url = new URL(runtime.baseUrl);
    require("node:http")
      .get(
        { host: url.hostname, port: url.port, path: "/_sites/%/x" },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      )
      .on("error", reject);
  });
  assert.equal(status, 400);
  assert.equal(await HAXCMS.loadSite("%"), false);
});

// Security (SEC-HEADERS): a page view can carry any Host, so it never decides
// the address written into a site's managed files.
async function refreshedOnView(name, prepare) {
  const from = path.join(sitesRoot, SITE_NAME);
  const dir = path.join(sitesRoot, name);
  fs.copySync(from, dir, { dereference: false });
  const manifest = fs.readJsonSync(path.join(dir, "site.json"));
  // a site this install has no stamp for refreshes on its first view
  manifest.id = require("node:crypto").randomUUID();
  manifest.metadata.site.name = name;
  fs.writeJsonSync(path.join(dir, "site.json"), manifest);
  prepare(dir);
  const res = await request("GET", runtime.baseUrl + "/_sites/" + name + "/", {
    headers: { host: "elsewhere.example" },
  });
  assert.equal(res.status, 200);
  const files = [
    "robots.txt",
    "llms.txt",
    ".well-known/api-catalog",
    ".well-known/security.txt",
    ".well-known/ard.json",
  ].map((file) => fs.readFileSync(path.join(dir, file), "utf8"));
  fs.removeSync(dir);
  for (const text of files) {
    assert.ok(!text.includes("elsewhere.example"));
  }
  return { robots: files[0], catalog: JSON.parse(files[2]) };
}

test("a refresh a page view starts keeps the address the managed files have", async () => {
  const { robots, catalog } = await refreshedOnView("keepaddress", (dir) => {
    fs.writeFileSync(
      path.join(dir, ".well-known", "api-catalog"),
      JSON.stringify({
        linkset: [{ anchor: "https://real.example/_sites/keepaddress/" }],
      }),
    );
  });
  assert.equal(
    catalog.linkset[0].anchor,
    "https://real.example/_sites/keepaddress/",
  );
  assert.match(
    robots,
    /^Sitemap: https:\/\/real\.example\/_sites\/keepaddress\/sitemap\.xml$/m,
  );
});

test("the address comes from robots.txt when there is no API catalog yet", async () => {
  const { catalog } = await refreshedOnView("oldersite", (dir) => {
    fs.removeSync(path.join(dir, ".well-known", "api-catalog"));
    fs.writeFileSync(
      path.join(dir, "robots.txt"),
      "User-agent: *\nSitemap: https://real.example/_sites/oldersite/sitemap.xml\n",
    );
  });
  assert.equal(
    catalog.linkset[0].anchor,
    "https://real.example/_sites/oldersite/",
  );
});

test("a refresh a page view starts writes the site's path when no address is known", async () => {
  const { catalog } = await refreshedOnView("noaddress", (dir) => {
    fs.removeSync(path.join(dir, ".well-known", "api-catalog"));
    fs.removeSync(path.join(dir, "robots.txt"));
  });
  assert.equal(catalog.linkset[0].anchor, "/_sites/noaddress/");
});
