"use strict";

// In-process integration tests that boot the real server from src/app.js in
// SINGLE-SITE mode: the temp runtime root itself IS a site directory (site.json
// at the root), so systemStructureContext resolves the site and app.js takes
// the single-site serving branch (publicDir = the site directory, page
// variants, static site files, and the site-index render path).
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
const axios = require("axios");
const { installDayFeed } = require("../_helpers/day-feed-plugin.cjs");
const { pathProxy } = require("../_helpers/path-proxy.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const APP_ENTRY_PATH = path.join(REPO_ROOT, "src", "app.js");
const BOILERPLATE_SYSTEMSETUP = path.join(
  REPO_ROOT,
  "src",
  "boilerplate",
  "systemsetup",
);

const TEST_USER_NAME = "app-single-user";
const TEST_USER_PASSWORD = "app-single-pass";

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
};

const originalCwd = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-app-single-"));
// single-site runtime root: _config sibling + site.json at the root
const runtimeRoot = path.join(tempRoot, "runtime");
const configRoot = path.join(runtimeRoot, "_config");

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
fs.ensureDirSync(path.join(configRoot, "settings"));
fs.writeFileSync(
  path.join(configRoot, ".user"),
  JSON.stringify(
    { name: TEST_USER_NAME, password: TEST_USER_PASSWORD },
    null,
    2,
  ),
);

// a minimal but real site at the runtime root: site.json + pages + files
fs.ensureDirSync(path.join(runtimeRoot, "pages", "home"));
fs.ensureDirSync(path.join(runtimeRoot, "pages", "about"));
fs.ensureDirSync(path.join(runtimeRoot, "pages", "scripted"));
// Security (SEC-HEADERS): a page file that reached disk WITHOUT the
// save-time sanitizer (legacy / git-synced / other-backend content). Its
// inline scripts must never receive the per-request CSP nonce. The `$`
// sequences prove page content is spliced literally (no String.replace
// pattern expansion).
fs.writeFileSync(
  path.join(runtimeRoot, "pages", "scripted", "index.html"),
  [
    "<p>Scripted page body</p>",
    "<p>literal-dollars: $& $1 $` $'</p>",
    "<script>globalThis.pwned = 1</script>",
    '<script type="module">globalThis.pwned = 2</script>',
    '<SCRIPT TYPE="text/javascript">globalThis.pwned = 3</SCRIPT>',
    '<meta name="csp-nonce" content="attacker">',
  ].join("\n"),
);
fs.ensureDirSync(path.join(runtimeRoot, "files"));
fs.ensureDirSync(path.join(runtimeRoot, "theme"));
fs.writeFileSync(
  path.join(runtimeRoot, "pages", "home", "index.html"),
  "<p>Home page body</p>",
);
fs.writeFileSync(
  path.join(runtimeRoot, "pages", "about", "index.html"),
  "<p>About page body</p>",
);
fs.writeFileSync(path.join(runtimeRoot, "files", "asset.txt"), "asset body");
fs.writeFileSync(path.join(runtimeRoot, "theme", "style.css"), "body {}");
fs.writeFileSync(path.join(runtimeRoot, "robots.txt"), "User-agent: *");
fs.writeFileSync(path.join(runtimeRoot, "llms.txt"), "# Single Site");
fs.writeFileSync(
  path.join(runtimeRoot, "site.json"),
  JSON.stringify(
    {
      id: "single-site",
      title: "Single Site",
      author: "Single Author",
      description: "single site fixture",
      license: "by-sa",
      metadata: {
        site: { name: "runtime", settings: { canonical: true } },
        // real sites always carry a metadata.author object (newSite seeds one);
        // getSiteMetadata reads metadata.author.socialLink unguarded
        author: { name: "Single Author", socialLink: "" },
        theme: {},
      },
      items: [
        {
          id: "home",
          indent: 0,
          location: "pages/home/index.html",
          slug: "home",
          order: 0,
          parent: "",
          title: "Home",
          description: "home page",
          metadata: { created: 1700000000, updated: 1700000000 },
        },
        {
          id: "about",
          indent: 0,
          location: "pages/about/index.html",
          slug: "about",
          order: 1,
          parent: "",
          title: "About",
          description: "about page",
          metadata: { created: 1700000001, updated: 1700000001 },
        },
        // Security (SEC-PATH), PHP parity: a poisoned manifest location pointing
        // outside the site; its sidecars must never be served
        {
          id: "poisoned",
          indent: 0,
          location: "../outside/secret.html",
          slug: "poisoned",
          order: 2,
          parent: "",
          title: "Poisoned",
          description: "poisoned page",
          metadata: { created: 1700000002, updated: 1700000002 },
        },
        {
          id: "scripted",
          indent: 0,
          location: "pages/scripted/index.html",
          slug: "scripted",
          order: 3,
          parent: "",
          title: "Scripted",
          description: "page with unsanitized inline scripts",
          metadata: { created: 1700000003, updated: 1700000003 },
        },
      ],
    },
    null,
    2,
  ),
);
// files OUTSIDE the site dir that the poisoned item's location points at
fs.ensureDirSync(path.join(tempRoot, "outside"));
for (const ext of ["html", "md", "json", "yaml", "xml"]) {
  fs.writeFileSync(
    path.join(tempRoot, "outside", "secret." + ext),
    "OUTSIDE-SECRET",
  );
}
fs.ensureDirSync(path.join(runtimeRoot, ".well-known"));
fs.writeFileSync(
  path.join(runtimeRoot, ".well-known", "api-catalog"),
  JSON.stringify({ linkset: [] }),
);

// a site index.html with the managed-head marker + site builder shell so the
// single-site render path can replace the managed head + builder content
fs.writeFileSync(
  path.join(runtimeRoot, "index.html"),
  [
    "<html>",
    "<head>",
    '<meta charset="utf-8" />',
    "<style>body { color: red }</style>",
    "</head>",
    "<body>",
    '<haxcms-site-builder id="site"></haxcms-site-builder>',
    "<script>window.app = {}</script>",
    "</body>",
    "</html>",
  ].join("\n"),
);

process.chdir(runtimeRoot);
process.env.HAXCMS_ROOT = runtimeRoot + "/";
process.env.PORT = "0";
delete process.env.HAXCMS_ENABLE_SSL;
delete process.env.NODE_ENV;

globalThis.HAXCMS_RUNTIME_CREDENTIALS = {
  username: TEST_USER_NAME,
  password: TEST_USER_PASSWORD,
};

installDayFeed(runtimeRoot);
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

const baseUrlPromise = appModule.serverReady.then(function (port) {
  return "http://127.0.0.1:" + port;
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
  delete globalThis.HAXCMS_RUNTIME_CREDENTIALS;
  fs.removeSync(tempRoot);
});

test("server boots in single-site mode on an ephemeral port", async () => {
  const baseUrl = await baseUrlPromise;
  assert.equal(HAXCMS.runtimeServerMode, "single-site");
  assert.equal(appModule.serverProtocol, "http");
  assert.ok(baseUrl.indexOf("http://127.0.0.1:") === 0);
});

test("the single-site root renders the index with the CSP nonce", async () => {
  const baseUrl = await baseUrlPromise;
  const result = await request("GET", baseUrl + "/", {
    headers: { accept: "text/html" },
  });
  assert.equal(result.status, 200);
  assert.ok(result.bodyText.indexOf("haxcms-site-builder") !== -1);
  assert.ok(
    String(result.headers["content-type"] || "").indexOf("text/html") !== -1,
  );
  // Security (SEC-HEADERS): the single-site branch registers express.static with
  // index:false so "/" goes through the render path instead of streaming the
  // raw index.html. The raw file carries no nonce, which would leave its
  // inline scripts blocked under the nonce-only script-src.
  const csp = String(result.headers["content-security-policy"] || "");
  const nonceMatch = /'nonce-([^']+)'/.exec(csp);
  assert.ok(nonceMatch, "CSP header carries a per-request nonce");
  const nonce = nonceMatch[1];
  assert.ok(
    !/script-src[^;]*'unsafe-inline'/.test(csp),
    "script-src does not fall back to 'unsafe-inline'",
  );
  // the in-browser recorders encode in a blob: worker and preview from an
  // object URL; blob: stays out of script-src
  assert.ok(
    /(^|;\s*)worker-src 'self' blob:(;|$)/.test(csp),
    "worker-src allows same-origin and blob: workers",
  );
  assert.ok(
    /(^|;\s*)media-src [^;]*\bblob:/.test(csp),
    "media-src allows blob: recording previews",
  );
  assert.ok(
    !/script-src[^;]*\bblob:/.test(csp),
    "script-src does not allow blob:",
  );
  assert.ok(
    result.bodyText.indexOf('<script nonce="' + nonce + '">window.app') !== -1,
    "template inline script on the root carries the real CSP nonce",
  );
  assert.ok(
    result.bodyText.indexOf("<script>window.app") === -1,
    "no un-nonced inline script is streamed for the root",
  );
});

test("site pages render by slug with prev/next metadata", async () => {
  const baseUrl = await baseUrlPromise;
  const result = await request("GET", baseUrl + "/about", {
    headers: { accept: "text/html" },
  });
  assert.equal(result.status, 200);
  assert.ok(result.bodyText.indexOf("About page body") !== -1);
  assert.ok(result.bodyText.indexOf("<haxcms-site-builder") !== -1);
});

test("page variants serve sidecars from the site directory", async () => {
  const baseUrl = await baseUrlPromise;
  const md = await request("GET", baseUrl + "/home.md", {});
  assert.equal(md.status, 200);
  assert.ok(
    String(md.headers["content-type"] || "").indexOf("text/markdown") !== -1,
  );
  const json = await request("GET", baseUrl + "/home.json", {});
  assert.equal(json.status, 200);
  const yaml = await request("GET", baseUrl + "/home.yaml", {});
  assert.equal(yaml.status, 200);
  const xml = await request("GET", baseUrl + "/home.xml", {});
  assert.equal(xml.status, 200);
});

test("page variants never serve files outside the site for a poisoned location", async () => {
  const baseUrl = await baseUrlPromise;
  for (const ext of ["md", "json", "yaml", "xml"]) {
    const result = await request("GET", baseUrl + "/poisoned." + ext, {});
    assert.equal(result.status, 404, ext);
    assert.equal(result.bodyText.indexOf("OUTSIDE-SECRET"), -1, ext);
  }
  const negotiated = await request("GET", baseUrl + "/poisoned", {
    headers: { accept: "text/markdown" },
  });
  assert.equal(negotiated.bodyText.indexOf("OUTSIDE-SECRET"), -1);
  // and nothing was written next to the outside file
  assert.deepEqual(fs.readdirSync(path.join(tempRoot, "outside")).sort(), [
    "secret.html",
    "secret.json",
    "secret.md",
    "secret.xml",
    "secret.yaml",
  ]);
});

test("page-content inline scripts never receive the CSP nonce", async () => {
  const baseUrl = await baseUrlPromise;
  const result = await request("GET", baseUrl + "/scripted", {
    headers: { accept: "text/html" },
  });
  assert.equal(result.status, 200);
  const csp = String(result.headers["content-security-policy"] || "");
  const nonceMatch = /'nonce-([^']+)'/.exec(csp);
  assert.ok(nonceMatch, "CSP header carries a per-request nonce");
  const nonce = nonceMatch[1];
  const body = result.bodyText;
  const builderStart = body.indexOf("<haxcms-site-builder");
  const builderEnd = body.indexOf("</haxcms-site-builder>");
  assert.ok(builderStart !== -1 && builderEnd > builderStart);
  const builderRegion = body.substring(builderStart, builderEnd);
  const outsideBuilder =
    body.substring(0, builderStart) + body.substring(builderEnd);
  // trusted template script (outside the builder) is stamped
  assert.ok(
    outsideBuilder.indexOf('<script nonce="' + nonce + '">window.app') !== -1,
    "template inline script carries the real nonce",
  );
  // untrusted page-content scripts are present but never carry the nonce
  assert.ok(builderRegion.indexOf("globalThis.pwned = 1") !== -1);
  assert.equal(
    builderRegion.indexOf(nonce),
    -1,
    "no real nonce inside page content",
  );
  const contentScriptTags = builderRegion.match(/<script[^>]*>/gi) || [];
  assert.equal(contentScriptTags.length, 3);
  for (let i = 0; i < contentScriptTags.length; i++) {
    assert.ok(/\snonce=""/.test(contentScriptTags[i]), contentScriptTags[i]);
  }
  // the real csp-nonce meta is still injected into <head> even though the
  // page content contains a decoy meta with the same name
  const headRegion = body.substring(0, body.search(/<\/head>/i));
  assert.ok(
    headRegion.indexOf('<meta name="csp-nonce" content="' + nonce + '">') !==
      -1,
  );
  // page content is spliced literally (no $-pattern expansion)
  assert.ok(builderRegion.indexOf("literal-dollars: $& $1 $` $'") !== -1);
});

test("the addresses the front end draws itself answer 200 without a page; other x/ addresses are missing", async () => {
  const baseUrl = await baseUrlPromise;
  for (const route of [
    "x/displays/search?search=a",
    "x/displays/tags",
    "x/print/",
  ]) {
    const result = await request("GET", baseUrl + "/" + route, {});
    assert.equal(result.status, 200, route);
    assert.ok(result.bodyText.indexOf("haxcms-page-miss") === -1, route);
    assert.match(result.bodyText, /name="robots" content="noindex/);
  }
  const nope = await request("GET", baseUrl + "/" + "x/nope", {});
  assert.equal(nope.status, 404);
  assert.ok(nope.bodyText.indexOf("haxcms-page-miss") !== -1);
});

test("a missing single-site page renders the page-miss shell at 404", async () => {
  const baseUrl = await baseUrlPromise;
  const result = await request("GET", baseUrl + "/definitely-not-here", {
    headers: { accept: "text/html" },
  });
  assert.equal(result.status, 404);
  assert.ok(result.bodyText.indexOf("haxcms-page-miss") !== -1);
  const explicit = await request(
    "GET",
    baseUrl + "/definitely-not-here.md",
    {},
  );
  assert.equal(explicit.status, 404);
  assert.equal(explicit.bodyText, "Not found");
});

test("a query string never routes a page request to the static file branch", async () => {
  const baseUrl = await baseUrlPromise;
  // the static branch would answer 404 (no /about file on disk); the page
  // branch renders the page by its slug
  const result = await request("GET", baseUrl + "/about?x=/files/", {
    headers: { accept: "text/html" },
  });
  assert.equal(result.status, 200);
  assert.ok(result.bodyText.indexOf("nonce=") !== -1);
  const build = await request("GET", baseUrl + "/about?x=/build.js", {
    headers: { accept: "text/html" },
  });
  assert.equal(build.status, 200);
  assert.ok(build.bodyText.indexOf("nonce=") !== -1);
});

test("single-site static files serve with managed charset headers", async () => {
  const baseUrl = await baseUrlPromise;
  const manifest = await request("GET", baseUrl + "/site.json", {});
  assert.equal(manifest.status, 200);
  assert.ok(
    String(manifest.headers["content-type"] || "").indexOf("json") !== -1,
  );
  const robots = await request("GET", baseUrl + "/robots.txt", {});
  assert.equal(robots.status, 200);
  assert.ok(
    String(robots.headers["content-type"] || "").indexOf("charset=utf-8") !==
      -1,
  );
  const file = await request("GET", baseUrl + "/files/asset.txt", {});
  assert.equal(file.status, 200);
  const page = await request("GET", baseUrl + "/pages/home/index.html", {});
  assert.equal(page.status, 200);
  const theme = await request("GET", baseUrl + "/theme/style.css", {});
  assert.equal(theme.status, 200);
  const apiCatalog = await request(
    "GET",
    baseUrl + "/.well-known/api-catalog",
    {},
  );
  // express.static wins before the app-level well-known handler here, so the
  // extension-less file serves with a fallback content type
  assert.equal(apiCatalog.status, 200);
});

test("single-site never serves the site's packaging files", async () => {
  const baseUrl = await baseUrlPromise;
  fs.ensureDirSync(path.join(runtimeRoot, "docker"));
  fs.writeFileSync(
    path.join(runtimeRoot, "Dockerfile"),
    "FROM private-packaging\n",
  );
  fs.writeFileSync(
    path.join(runtimeRoot, "package.json"),
    JSON.stringify({ name: "private-packaging" }),
  );
  fs.writeFileSync(
    path.join(runtimeRoot, "docker", "haxcms-site.conf"),
    "# private-packaging\n",
  );
  fs.writeFileSync(
    path.join(runtimeRoot, "files", "package.json"),
    JSON.stringify({ name: "public-upload" }),
  );
  const attempts = [
    "/Dockerfile",
    "/%44ockerfile",
    "/package.json",
    "/package%2ejson",
    "/docker/haxcms-site.conf",
  ];
  for (let i = 0; i < attempts.length; i++) {
    const res = await request("GET", baseUrl + attempts[i], {});
    assert.equal(res.status, 404, attempts[i]);
    assert.doesNotMatch(res.bodyText, /private-packaging/, attempts[i]);
  }
  // an upload with the same name still serves
  const upload = await request("GET", baseUrl + "/files/package.json", {});
  assert.equal(upload.status, 200);
  assert.match(upload.bodyText, /public-upload/);
});

test("single-site build assets fall back to the public root", async () => {
  const baseUrl = await baseUrlPromise;
  const build = await request("GET", baseUrl + "/build.js", {});
  assert.equal(build.status, 200);
  const registry = await request("GET", baseUrl + "/wc-registry.json", {});
  assert.equal(registry.status, 200);
});

test("single-site build modules get a browser cache lifetime; registry and site data do not", async () => {
  const baseUrl = await baseUrlPromise;
  const module = await request(
    "GET",
    baseUrl +
      "/build/es6/node_modules/@haxtheweb/a11y-collapse/a11y-collapse.js",
    {},
  );
  assert.equal(module.status, 200);
  assert.equal(module.headers["cache-control"], "public, max-age=2592000");
  const uncached = ["/wc-registry.json", "/build.js", "/site.json"];
  for (let i = 0; i < uncached.length; i++) {
    const result = await request("GET", baseUrl + uncached[i], {});
    assert.equal(result.status, 200, uncached[i]);
    assert.notEqual(
      result.headers["cache-control"],
      "public, max-age=2592000",
      uncached[i],
    );
  }
  // the magic script carries the build ID, so it must revalidate every load
  const magic = await request("GET", baseUrl + "/build.js", {});
  assert.match(magic.headers["cache-control"] || "", /max-age=0\b|no-cache/);
});

test("site API paths pass through to the site routes", async () => {
  const baseUrl = await baseUrlPromise;
  const result = await request("GET", baseUrl + "/x/api/v1/files", {});
  // unauthenticated access to the files route rejects before the handler
  assert.equal(result.status, 401);
});

// Security (SEC-ROUTE): malformed / oversized JSON bodies answer 400/413 JSON and
// the raw request body never reaches the logs.
test("malformed JSON body returns 400 envelope and does not log the raw body", async (t) => {
  const baseUrl = await baseUrlPromise;
  const logged = [];
  const capture = function () {
    logged.push(
      Array.prototype.map
        .call(arguments, function (a) {
          if (a && typeof a === "object") {
            try {
              return JSON.stringify(a) + " " + String(a.body || "");
            } catch {
              return String(a);
            }
          }
          return String(a);
        })
        .join(" "),
    );
  };
  t.mock.method(console, "error", capture);
  t.mock.method(console, "warn", capture);
  t.mock.method(console, "log", capture);
  const secret = "SUPERSECRETBODYMARKER";
  const response = await axios({
    method: "POST",
    url: baseUrl + "/system/api/v1/session/login",
    headers: { "Content-Type": "application/json" },
    data: '{"password":"' + secret + '", broken' + "x".repeat(500),
    transformRequest: [
      function (d) {
        return d;
      },
    ],
    validateStatus: function () {
      return true;
    },
  });
  assert.equal(response.status, 400);
  assert.deepEqual(response.data, {
    status: 400,
    message: "Malformed request body",
  });
  const all = logged.join("\n");
  assert.equal(all.indexOf(secret), -1, "raw body must not be logged");
  assert.equal(all.indexOf("x".repeat(200)), -1, "log output is truncated");
});

test("pages added or renamed after boot resolve without a restart", async (t) => {
  const baseUrl = await baseUrlPromise;
  const siteJsonPath = path.join(runtimeRoot, "site.json");
  const original = fs.readFileSync(siteJsonPath, "utf8");
  t.after(() => {
    fs.writeFileSync(siteJsonPath, original);
    fs.removeSync(path.join(runtimeRoot, "pages", "fresh"));
  });
  // the page-view route has served from its loaded copy
  const before = await request("GET", baseUrl + "/fresh", {
    headers: { accept: "text/html" },
  });
  assert.equal(before.status, 404);
  // a save elsewhere (API, CLI, git pull) rewrites site.json
  const manifest = JSON.parse(original);
  manifest.items.find((i) => i.id === "about").title = "About Renamed";
  manifest.items.push({
    id: "fresh",
    indent: 0,
    location: "pages/fresh/index.html",
    slug: "fresh",
    order: 9,
    parent: "",
    title: "Fresh Page",
    description: "added after boot",
    metadata: { created: 1700000009, updated: 1700000009 },
  });
  fs.ensureDirSync(path.join(runtimeRoot, "pages", "fresh"));
  fs.writeFileSync(
    path.join(runtimeRoot, "pages", "fresh", "index.html"),
    "<p>Fresh page body</p>",
  );
  fs.writeFileSync(siteJsonPath, JSON.stringify(manifest, null, 2));
  const fresh = await request("GET", baseUrl + "/fresh", {
    headers: { accept: "text/html" },
  });
  assert.equal(fresh.status, 200);
  assert.ok(fresh.bodyText.indexOf("Fresh page body") !== -1);
  assert.equal(fresh.bodyText.indexOf("haxcms-page-miss"), -1);
  const markdown = await request("GET", baseUrl + "/fresh.md", {});
  assert.equal(markdown.status, 200);
  const about = await request("GET", baseUrl + "/about", {
    headers: { accept: "text/html" },
  });
  assert.equal(about.status, 200);
  assert.ok(about.bodyText.indexOf("About Renamed") !== -1);
});

test("an old page address answers with a redirect, on a site served on its own", async (t) => {
  const baseUrl = await baseUrlPromise;
  const siteJsonPath = path.join(runtimeRoot, "site.json");
  const original = fs.readFileSync(siteJsonPath, "utf8");
  t.after(() => {
    fs.writeFileSync(siteJsonPath, original);
    fs.removeSync(path.join(runtimeRoot, "_config/settings/redirects.json"));
  });
  const { HAXCMSSite } = require(path.join(REPO_ROOT, "src/lib/HAXCMS.js"));
  const site = new HAXCMSSite();
  await site.loadSingle(runtimeRoot);
  site.manifest.items.find((i) => i.id === "about").slug = "who/we-are";
  await site.manifest.save(false);
  const res = await fetch(baseUrl + "/about?a=1", { redirect: "manual" });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("cache-control"), "no-cache");
  assert.equal(res.headers.get("location"), "./who/we-are?a=1");
  assert.equal((await fetch(baseUrl + "/about")).status, 200);
  // the same site as a folder of a larger website
  const folder = await pathProxy(baseUrl + "/", "/departments/art/");
  t.after(() => folder.close());
  const inFolder = await fetch(folder.url + "about?a=1");
  assert.equal(inFolder.url, folder.url + "who/we-are?a=1");
  assert.equal(inFolder.status, 200);
});

test("a half-written site.json keeps serving the last good copy, then recovers", async (t) => {
  const baseUrl = await baseUrlPromise;
  const siteJsonPath = path.join(runtimeRoot, "site.json");
  const original = fs.readFileSync(siteJsonPath, "utf8");
  t.after(() => fs.writeFileSync(siteJsonPath, original));
  // load a known-good copy first
  const good = await request("GET", baseUrl + "/about", {
    headers: { accept: "text/html" },
  });
  assert.equal(good.status, 200);
  // caught mid-write: truncated JSON
  fs.writeFileSync(siteJsonPath, original.slice(0, 40));
  const during = await request("GET", baseUrl + "/about", {
    headers: { accept: "text/html" },
  });
  assert.equal(during.status, 200);
  assert.ok(during.bodyText.indexOf("About page body") !== -1);
  // the write completes with a change; the next request picks it up
  const manifest = JSON.parse(original);
  manifest.items.find((i) => i.id === "about").title = "About After Recovery";
  fs.writeFileSync(siteJsonPath, JSON.stringify(manifest, null, 2));
  const after = await request("GET", baseUrl + "/about", {
    headers: { accept: "text/html" },
  });
  assert.equal(after.status, 200);
  assert.ok(after.bodyText.indexOf("About After Recovery") !== -1);
});

test("a plugin's files are served while it is on and gone once it is off", async (t) => {
  const baseUrl = await baseUrlPromise;
  const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
  const { systemStructureContext } = require("../../src/lib/HAXCMS.js");
  // its records go in this run's own folder, outside the site
  // (as ~/.haxcmsconfig is), never in the real one
  pluginSystem.configure({
    root: runtimeRoot,
    configDirectory: path.join(tempRoot, "plugin-config"),
  });
  t.after(() => pluginSystem.configure({}));
  const site = await systemStructureContext(runtimeRoot);
  const user = pluginSystem.userRecord(TEST_USER_NAME);
  const on = await pluginSystem.enable(site, "day-feed", { user });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  const feed = await request("GET", baseUrl + "/day.ics", {});
  assert.equal(feed.status, 200);
  assert.match(feed.headers["content-type"], /^text\/calendar/);
  // a static copy is made from this folder, so it carries the file until then
  assert.ok(fs.existsSync(path.join(runtimeRoot, "day.ics")));
  const off = await pluginSystem.disable(site, "day-feed", { user });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal((await request("GET", baseUrl + "/day.ics", {})).status, 404);
  assert.equal(fs.existsSync(path.join(runtimeRoot, "day.ics")), false);
});

// haxtheweb/issues#2910: a site at the root has no list of sites in front of
// it, so the system's own screens have a page of their own, and there is
// never a second site. haxcms-php answers the same (SingleSiteTest).
const loginAndTokens = async (baseUrl) => {
  const login = await axios.post(baseUrl + "/system/api/v1/session/login", {
    username: TEST_USER_NAME,
    password: TEST_USER_PASSWORD,
  });
  const headers = { authorization: "Bearer " + login.data.jwt };
  const script = await request(
    "GET",
    baseUrl + "/system/api/v1/session/connection-settings",
    { headers: Object.assign({ referer: baseUrl + "/about" }, headers) },
  );
  const settings = JSON.parse(
    /window\.appSettings =(\{.*\});/.exec(script.bodyText)[1],
  );
  headers["X-HAXCMS-User-Token"] = settings.userToken;
  return { headers, settings };
};

test("one site: the editor is sent to the system's screens", async () => {
  const baseUrl = await baseUrlPromise;
  const { settings } = await loginAndTokens(baseUrl);
  assert.equal(settings.singleSite, true);
  assert.equal(settings.backLink, "/system/workbench/?admin=admin");
  assert.equal(settings.siteApiBasePath, "/x/api");
  assert.equal(settings.siteRename, undefined);
  for (const address of [
    "/system/workbench/",
    "/system/workbench?admin=admin",
  ]) {
    const page = await request("GET", baseUrl + address);
    assert.equal(page.status, 200, address);
    assert.match(page.bodyText, /<app-hax single-site="\/" base-path="\/"/);
    assert.match(
      page.headers["content-security-policy"],
      /frame-ancestors 'self'/,
    );
    assert.match(page.headers["content-type"], /text\/html/);
  }
  const site = await request("GET", baseUrl + "/about");
  assert.equal(site.bodyText.indexOf("single-site="), -1);
});

test("one site: the list is that site, and no second one is made", async () => {
  const baseUrl = await baseUrlPromise;
  const { headers } = await loginAndTokens(baseUrl);
  const api = baseUrl + "/system/api/v1/";
  const list = await axios.get(api + "sites", { headers });
  assert.deepEqual(
    list.data.data.items.map((site) => [site.id, site.location, site.slug]),
    [["single-site", "/", "/"]],
  );
  const refused = {
    sites: { site: { name: "second" } },
    "sites/runtime/clone": { site: { name: "runtime" } },
  };
  for (const route of Object.keys(refused)) {
    const answer = await axios.post(api + route, refused[route], {
      headers,
      validateStatus: () => true,
    });
    assert.equal(answer.status, 409, route);
    assert.match(answer.data.data.message, /holds one site/);
  }
  assert.equal(fs.existsSync(path.join(runtimeRoot, "_sites")), false);
});
