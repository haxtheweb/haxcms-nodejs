"use strict";

// Unit tests for src/lib/staticPages.js: the HTML a static host serves for
// a site (index.html plus <slug>/index.html per published page), rendered
// with the live route's metadata and content helpers (haxtheweb/issues#3327).
//
// A temp runtime with a seeded _config is created and cwd moved into it
// BEFORE the first require so config discovery and site writes stay inside
// the temp tree; sites are made with the real HAXCMS.createSite.
//
// Constraints honored: CommonJS (.cjs), require(), globalThis (not window), NO
// optional chaining (explicit && guards), node:test + node:assert/strict.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const vm = require("node:vm");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const BOILERPLATE_SYSTEMSETUP = path.join(
  REPO_ROOT,
  "src",
  "boilerplate",
  "systemsetup",
);

const originalCwd = process.cwd();
const originalRoot = process.env.HAXCMS_ROOT;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-static-"));
const runtimeRoot = path.join(tempRoot, "runtime");
const configRoot = path.join(runtimeRoot, "_config");
const sitesRoot = path.join(runtimeRoot, "_sites");

fs.ensureDirSync(sitesRoot);
fs.ensureDirSync(configRoot);
fs.writeFileSync(path.join(configRoot, ".isHAXcmsConfig"), "");
[
  "config.json",
  "my-custom-elements.js",
  "userData.json",
  "config.php",
  ".htaccess",
  ".user-files-htaccess",
].forEach((file) => {
  fs.copySync(
    path.join(BOILERPLATE_SYSTEMSETUP, file),
    path.join(configRoot, file),
  );
});
["tmp", "cache", "user", "user/files", "skeletons", "settings"].forEach(
  (dir) => {
    fs.ensureDirSync(path.join(configRoot, dir));
  },
);
fs.writeFileSync(
  path.join(configRoot, ".user"),
  JSON.stringify({ name: "static-user", password: "static-pass" }),
);
process.chdir(runtimeRoot);
process.env.HAXCMS_ROOT = runtimeRoot + "/";
process.env.GIT_AUTHOR_NAME = "HAXcms Static";
process.env.GIT_AUTHOR_EMAIL = "static@local.invalid";
process.env.GIT_COMMITTER_NAME = "HAXcms Static";
process.env.GIT_COMMITTER_EMAIL = "static@local.invalid";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const {
  REMIX_APP,
  SEARCH_ROUTE,
  deferShellPreloads,
  validStaticCdn,
  STATIC_HOST_LIVE_ONLY,
  WEBMCP_FILE,
  OPENAPI_FILE,
  REGION_INDEX_FILE,
  MAX_PAGE_BYTES,
  capDrawnWeight,
  lightDrawnPage,
  lightPageTitle,
  remixTerms,
  renderStaticPages,
  staticPagePath,
  staticPageBody,
  staticRouteScript,
} = require("../../src/lib/staticPages.js");
const {
  upToSiteRoot,
  rootPageHints,
} = require("../../src/lib/pageFolderHints.js");

// a page file below the site root carries the root copy's "./" preload hints
// written by script after the <base> (pageFolderHints.js)
function asNestedPage(rootHtml) {
  return rootPageHints(rootHtml, "../");
}
// the page as the parser builds it: the hints that script writes, put back
// where it writes them (each href resolves against the <base> from there)
function asParsed(html) {
  return html.replace(
    /<script data-haxcms-page-hints>document\.write\((".*?")\);<\/script>/,
    (m, json) => JSON.parse(json),
  );
}

test.after(() => {
  process.chdir(originalCwd);
  if (originalRoot === undefined) {
    delete process.env.HAXCMS_ROOT;
  } else {
    process.env.HAXCMS_ROOT = originalRoot;
  }
  fs.removeSync(tempRoot);
});

// a page with its content file, in the site's normal layout
function addPage(site, id, fields, content) {
  const location = "pages/" + id + "/index.html";
  fs.ensureDirSync(path.join(site.siteDirectory, "pages", id));
  fs.writeFileSync(path.join(site.siteDirectory, location), content);
  const item = Object.assign(
    {
      id: id,
      indent: 0,
      location: location,
      order: site.manifest.items.length,
      parent: null,
      title: id,
      description: "",
      metadata: {},
    },
    fields,
  );
  site.manifest.items.push(item);
  return item;
}

function byPath(pages, filePath) {
  return pages.find((page) => page.path === filePath);
}

let site;

test.before(async () => {
  site = await HAXCMS.createSite("static-site");
  site.manifest.description = "A site about static publishing.";
  site.manifest.metadata.site.domain = "https://org.github.io/static-site";
  const home = site.manifest.items[0];
  fs.writeFileSync(
    path.join(site.siteDirectory, home.location),
    "<p>Welcome to the static site, with enough words to read.</p>",
  );
  addPage(
    site,
    "item-about",
    { title: "About & us", slug: "about" },
    "<h2>Who</h2><p>We publish things.</p>",
  );
  addPage(
    site,
    "item-team",
    { title: "Team", slug: "about/team" },
    "<h1>Our team</h1><p>People.</p>",
  );
  addPage(
    site,
    "item-draft",
    { title: "Draft", slug: "draft", metadata: { published: false } },
    "<p>Not yet.</p>",
  );
  addPage(
    site,
    "item-hidden",
    { title: "Hidden", slug: "hidden", metadata: { hideInMenu: true } },
    "<p>Reachable by address.</p>",
  );
  addPage(
    site,
    "item-files",
    { title: "Files", slug: "files" },
    "<p>Would land on the files folder.</p>",
  );
  addPage(
    site,
    "item-dotted",
    { title: "Dotted", slug: "../escape" },
    "<p>Not a plain path.</p>",
  );
});

test("every static page carries the view transition markup in its head (#3468)", async () => {
  const { viewTransitionsMarkup } = require("../../src/lib/viewTransitions.js");
  const markup = viewTransitionsMarkup();
  const pages = (await renderStaticPages(site)).filter((page) =>
    /(^|\/)index\.html$/.test(page.path),
  );
  assert.ok(pages.length > 0);
  for (const page of pages) {
    const html = page.html;
    assert.equal(html.split(markup).length - 1, 1, page.path);
    assert.ok(html.indexOf(markup) < html.indexOf("</head>"), page.path);
  }
});

test("renders index.html and one folder page per published page", async () => {
  const pages = await renderStaticPages(site);
  assert.deepEqual(
    pages
      .map((page) => page.path)
      .filter((filePath) => /(^|\/)index\.html$/.test(filePath)),
    [
      "index.html",
      "home/index.html",
      "about/index.html",
      "about/team/index.html",
      "hidden/index.html",
      // the search route, so the search_site form opens a page
      "x/displays/search/index.html",
    ],
  );
});

test("each page carries its own metadata and content without JavaScript", async () => {
  const pages = await renderStaticPages(site);
  const home = byPath(pages, "index.html").html;
  assert.match(home, /<meta name="description" content="[^"]+"/);
  assert.equal(home.indexOf('<meta name="description" content=""'), -1);
  assert.match(home, /<title>[^<]+<\/title>/);
  assert.ok(home.indexOf("application/ld+json") !== -1);
  assert.ok(
    home.indexOf(
      '<link rel="canonical" href="https://org.github.io/static-site/" />',
    ) !== -1,
  );
  assert.ok(home.indexOf("<main>") !== -1);
  assert.ok(home.indexOf("Welcome to the static site") !== -1);
  // the home page is the site's root: no route script
  assert.equal(home.indexOf("data-haxcms-static-route"), -1);

  const about = byPath(pages, "about/index.html").html;
  assert.ok(
    about.indexOf(
      '<link rel="canonical" href="https://org.github.io/static-site/about" />',
    ) !== -1,
  );
  // title escaped into the heading; the page's own h2 follows it
  assert.ok(about.indexOf("<h1>About &amp; us</h1>") !== -1);
  assert.ok(about.indexOf("<h2>Who</h2>") !== -1);
  assert.ok(about.indexOf("data-haxcms-static-route") !== -1);
  // one charset, one title: the shell's defaults were replaced
  assert.equal(about.match(/<meta charset/gi).length, 1);
  assert.equal(about.match(/<title>/gi).length, 1);
  assert.equal(about.indexOf("<title>HAXcms</title>"), -1);

  // content with its own h1 gets no second one
  const team = byPath(pages, "about/team/index.html").html;
  assert.equal(team.match(/<h1>/gi).length, 1);
  assert.ok(team.indexOf("<h1>Our team</h1>") !== -1);
});

test("the shell's scripts are kept and the route script runs first", async () => {
  const pages = await renderStaticPages(site);
  const about = byPath(pages, "about/index.html").html;
  const route = about.indexOf("data-haxcms-static-route");
  const shellBase = about.indexOf("attempt to correctly set the base");
  assert.ok(route !== -1 && shellBase !== -1 && route < shellBase);
  // the import map is written by the shell's build/ check (#3428)
  assert.ok(about.indexOf('importmap.type = "importmap"') !== -1);
  assert.ok(about.indexOf("<haxcms-site-builder") !== -1);
  assert.ok(about.indexOf("build-haxcms.js") !== -1);
});

// haxtheweb/issues#3428: an href in the markup is fetched as soon as the
// browser sees it, before the shell has chosen where build/ is served from,
// so a host without build/ answered every hint with a 404.
test("shell preloads for build/ and wc-registry.json carry no href in the markup", async () => {
  const pages = await renderStaticPages(site);
  const about = byPath(pages, "about/index.html").html;
  const head = about.substring(0, about.indexOf("</head>"));
  assert.equal(head.indexOf(' href="./build/'), -1);
  assert.equal(head.indexOf(' href="./wc-registry.json"'), -1);
  assert.ok(
    head.indexOf(
      '<link rel="modulepreload" data-haxcms-cdn-href="./build/es6/node_modules/@haxtheweb/wc-autoload/wc-autoload.js"',
    ) !== -1,
  );
  assert.ok(head.indexOf('data-haxcms-cdn-href="./wc-registry.json"') !== -1);
  // the script that gives them an address runs after every hint
  const apply = head.indexOf("<script data-haxcms-cdn-preloads>");
  const lastHint = head.lastIndexOf("data-haxcms-cdn-href=");
  assert.ok(apply !== -1 && lastHint !== -1 && lastHint < apply);
  // build.js and build-haxcms.js are site files, never from the CDN; one
  // folder down, the hint is written after the route script's <base> exists
  // (pageFolderHints.js), so the preload scanner never reads it
  assert.equal(head.indexOf(' href="./build.js"'), -1);
  assert.ok(head.indexOf('href=\\"./build.js\\"') !== -1);
  // the deferred hints get their address after the <base>: left as they are
  assert.ok(head.indexOf('data-haxcms-cdn-href="./wc-registry.json"') !== -1);
});

// haxtheweb/issues#3429: site:build-static knows where build/ comes from,
// so the page carries the answer instead of a synchronous check
test("a known CDN replaces the shell's check, its import map and the hint addresses", async () => {
  const cdn = "https://cdn.hax.cloud/cdn/";
  const pages = await renderStaticPages(site, { cdn });
  for (const page of pages) {
    // 404.html is the site's redirect page, not a shell page
    if (!/\.html$/.test(page.path) || page.path === "404.html") {
      continue;
    }
    const head = page.html.substring(0, page.html.indexOf("</head>"));
    assert.equal(head.indexOf("XMLHttpRequest"), -1, page.path);
    assert.ok(
      head.indexOf(
        '<script data-haxcms-cdn-check>globalThis.__appCDN = "https://cdn.hax.cloud/cdn/";</script>',
      ) !== -1,
      page.path,
    );
    const map = /<script type="importmap">([^<]*)<\/script>/.exec(head);
    assert.ok(map, page.path);
    assert.deepEqual(JSON.parse(map[1]), {
      scopes: {
        "./custom/build/": {
          "@haxtheweb/":
            "https://cdn.hax.cloud/cdn/build/es6/node_modules/@haxtheweb/",
        },
      },
    });
    // hints go straight to the CDN; nothing is left for the shell to move
    assert.equal(head.indexOf(' href="./build/'), -1, page.path);
    assert.equal(head.indexOf("data-haxcms-cdn-href"), -1, page.path);
    assert.equal(head.indexOf("data-haxcms-cdn-preloads"), -1, page.path);
    assert.ok(
      head.indexOf(
        'rel="modulepreload" href="https://cdn.hax.cloud/cdn/build/es6/node_modules/@haxtheweb/wc-autoload/wc-autoload.js"',
      ) !== -1,
      page.path,
    );
    assert.ok(
      head.indexOf('href="https://cdn.hax.cloud/cdn/wc-registry.json"') !== -1,
      page.path,
    );
    // the site's own files stay its own: a root page shows the hint, a page
    // file below the root writes it after the <base> (pageFolderHints.js)
    if (upToSiteRoot(page.path) === "") {
      assert.ok(head.indexOf(' href="./build.js"') !== -1, page.path);
    } else {
      assert.ok(head.indexOf(' href="./build.js"') === -1, page.path);
      assert.ok(head.indexOf('href=\\"./build.js\\"') !== -1, page.path);
    }
    // <meta charset> still first
    assert.ok(page.html.indexOf("<meta charset") < 1024, page.path);
  }
});

// haxtheweb/issues#3431: the builder and the theme start loading while the
// page parses, from the place the CDN check (above it) chose
test("every page starts the builder and the theme after the CDN check", async () => {
  const theme = String(
    (site.manifest.metadata.theme && site.manifest.metadata.theme.path) || "",
  );
  const pages = await renderStaticPages(site, {
    cdn: "https://cdn.hax.cloud/cdn/",
  });
  for (const page of pages) {
    // 404.html is the site's redirect page, not a shell page
    if (!/\.html$/.test(page.path) || page.path === "404.html") {
      continue;
    }
    const head = page.html.substring(0, page.html.indexOf("</head>"));
    const boot = head.indexOf("<script data-haxcms-boot>");
    assert.ok(boot !== -1, page.path);
    assert.equal(head.indexOf("<script data-haxcms-boot>", boot + 1), -1);
    assert.ok(head.indexOf("data-haxcms-cdn-check") < boot, page.path);
    assert.ok(head.indexOf('<script type="importmap">') < boot, page.path);
    assert.ok(
      head.indexOf(
        '"@haxtheweb/haxcms-elements/lib/core/haxcms-site-builder.js"',
        boot,
      ) !== -1,
      page.path,
    );
    if (theme) {
      assert.ok(head.indexOf(JSON.stringify(theme), boot) !== -1, page.path);
    }
  }
});

test("a site that ships build/ gets ./ the same way", async () => {
  const pages = await renderStaticPages(site, { cdn: "./" });
  const head = byPath(pages, "about/index.html").html;
  assert.ok(
    head.indexOf(
      '<script data-haxcms-cdn-check>globalThis.__appCDN = "./";</script>',
    ) !== -1,
  );
  assert.ok(
    head.indexOf('"@haxtheweb/":"./build/es6/node_modules/@haxtheweb/"') !== -1,
  );
  // one folder down, the hint is written after the <base>, unchanged
  assert.equal(
    head.indexOf(
      'rel="modulepreload" href="./build/es6/node_modules/@haxtheweb/wc-autoload/wc-autoload.js"',
    ),
    -1,
  );
  assert.ok(
    asParsed(head).indexOf(
      'rel="modulepreload" href="./build/es6/node_modules/@haxtheweb/wc-autoload/wc-autoload.js"',
    ) !== -1,
  );
  assert.equal(head.indexOf("XMLHttpRequest"), -1);
  // the same hints at the site root keep "./"
  const rootHead = byPath(pages, "about.html").html;
  assert.ok(
    rootHead.indexOf(
      'rel="modulepreload" href="./build/es6/node_modules/@haxtheweb/wc-autoload/wc-autoload.js"',
    ) !== -1,
  );
});

test("without a known CDN (or a bad one) the shell keeps its own check", async () => {
  for (const cdn of [
    undefined,
    "",
    "javascript:alert(1)//",
    "http://cdn.example/",
    "https://cdn.example/x",
    'https://e.example/"/',
  ]) {
    const pages = await renderStaticPages(site, { cdn });
    const head = byPath(pages, "about/index.html").html;
    assert.ok(head.indexOf("xhr.open('HEAD'") !== -1, String(cdn));
    assert.ok(head.indexOf("data-haxcms-cdn-preloads") !== -1, String(cdn));
  }
  assert.equal(validStaticCdn("./"), "./");
  assert.equal(
    validStaticCdn("https://cdn.hax.cloud/cdn/"),
    "https://cdn.hax.cloud/cdn/",
  );
  assert.equal(
    validStaticCdn("https://cdn.example:8443/"),
    "https://cdn.example:8443/",
  );
  assert.equal(validStaticCdn("https://cdn.example/x"), null);
  assert.equal(validStaticCdn("http://cdn.example/"), null);
});

// haxtheweb/issues#3428: a browser only looks for <meta charset> in the
// first 1024 bytes; the shell's scripts used to push it ~3 KB down
test("<meta charset> stays the first thing in every page's <head>", async () => {
  const pages = await renderStaticPages(site);
  for (const page of pages) {
    // 404.html is the site's redirect page, not a shell page
    if (!/\.html$/.test(page.path) || page.path === "404.html") {
      continue;
    }
    const at = page.html.indexOf("<meta charset");
    assert.ok(at !== -1, page.path);
    assert.ok(at < 1024, page.path + ": <meta charset> at byte " + at);
    const head = page.html.substring(0, page.html.indexOf("</head>"));
    assert.ok(at < head.indexOf("<script"), page.path);
    // and only once
    assert.equal(head.split("<meta charset").length - 1, 1, page.path);
  }
});

// haxtheweb/issues#3428: a fixed import map always sent custom/build/'s
// @haxtheweb/* imports to the CDN, so a site that ships its own build/ ran
// two copies of every element its custom theme imported.
test("the shell's import map follows the place it chose for build/", () => {
  const template = fs.readFileSync(
    path.join(REPO_ROOT, "src", "boilerplate", "site", "ghpages.html"),
    "utf8",
  );
  // no fixed map in the markup any more
  assert.equal(template.indexOf('<script type="importmap">'), -1);
  const head = template.substring(0, template.indexOf("</head>"));
  const probe = /<script data-haxcms-cdn-check>[\s\S]*?<\/script>/.exec(head);
  assert.ok(probe);
  const code = probe[0]
    .replace(/^<script data-haxcms-cdn-check>/, "")
    .replace(/<\/script>$/, "");
  function run(status) {
    const inserted = [];
    const sandbox = {
      XMLHttpRequest: function () {
        this.open = () => {};
        this.send = () => {
          this.status = status;
        };
      },
      document: {
        createElement: () => ({}),
        currentScript: { after: (el) => inserted.push(el) },
      },
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox);
    assert.equal(inserted.length, 1);
    assert.equal(inserted[0].type, "importmap");
    return {
      cdn: sandbox.__appCDN,
      map: JSON.parse(inserted[0].textContent),
    };
  }
  // no build/ on this host: core and custom/ both come from the CDN
  const viaCdn = run(404);
  assert.equal(viaCdn.cdn, "https://cdn.hax.cloud/cdn/");
  assert.deepEqual(viaCdn.map, {
    scopes: {
      "./custom/build/": {
        "@haxtheweb/":
          "https://cdn.hax.cloud/cdn/build/es6/node_modules/@haxtheweb/",
      },
    },
  });
  // the site ships build/: custom/ uses that same copy
  const local = run(200);
  assert.equal(local.cdn, "./");
  assert.deepEqual(local.map, {
    scopes: {
      "./custom/build/": {
        "@haxtheweb/": "./build/es6/node_modules/@haxtheweb/",
      },
    },
  });
});

// haxtheweb/issues#3428: the server-rendered page is hidden under the
// loading screen (so the theme taking it over isn't a layout shift), and
// without JavaScript the loading screen goes and that page shows
test("the shell hides the rendered page only while loading, and shows it without JS", async () => {
  const pages = await renderStaticPages(site);
  const about = byPath(pages, "about/index.html").html;
  const head = about.substring(0, about.indexOf("</head>"));
  // the theme is named too: themes reveal themselves with their own :host
  // visibility, which overrode the hidden they inherit (haxtheweb/issues#3431)
  assert.ok(
    head.indexOf(
      'body:has(> #loading[aria-busy="true"]) haxcms-site-builder,\n    body:has(> #loading[aria-busy="true"]) haxcms-site-builder > .haxcms-theme-element {\n      visibility: hidden;',
    ) !== -1,
  );
  const noscript = /<noscript>([\s\S]*?)<\/noscript>/.exec(head);
  assert.ok(noscript);
  assert.ok(noscript[1].indexOf("#loading") !== -1);
  assert.ok(noscript[1].indexOf("display: none !important") !== -1);
  assert.ok(noscript[1].indexOf("visibility: visible !important") !== -1);
  // the loading screen starts out busy, so the rule applies from first paint
  assert.ok(
    about.indexOf('<section role="status" id="loading" aria-busy="true">') !==
      -1,
  );
});

test("the shell points each deferred hint at the place it chose for build/", async () => {
  const template = fs.readFileSync(
    path.join(REPO_ROOT, "src", "boilerplate", "site", "ghpages.html"),
    "utf8",
  );
  const match = /<script data-haxcms-cdn-preloads>([\s\S]*?)<\/script>/.exec(
    template,
  );
  assert.ok(match);
  function run(cdn, paths) {
    const links = (
      paths || ["./build/es6/node_modules/lit/index.js", "./wc-registry.json"]
    ).map((value) => {
      const attrs = { "data-haxcms-cdn-href": value };
      return {
        attrs,
        getAttribute: (name) => attrs[name],
        setAttribute: (name, val) => {
          attrs[name] = val;
        },
      };
    });
    const sandbox = {
      document: { querySelectorAll: () => links },
    };
    sandbox.globalThis = sandbox;
    if (cdn) {
      sandbox.__appCDN = cdn;
    }
    vm.runInNewContext(match[1], sandbox);
    return links.map((link) => link.attrs.href);
  }
  assert.deepEqual(run("https://cdn.hax.cloud/cdn/"), [
    "https://cdn.hax.cloud/cdn/build/es6/node_modules/lit/index.js",
    "https://cdn.hax.cloud/cdn/wc-registry.json",
  ]);
  assert.deepEqual(run("./"), [
    "./build/es6/node_modules/lit/index.js",
    "./wc-registry.json",
  ]);
  assert.deepEqual(run(null), [
    "./build/es6/node_modules/lit/index.js",
    "./wc-registry.json",
  ]);
  // only the shell's own files get an address: nothing with a scheme, no
  // other host, no climbing out of build/
  assert.deepEqual(
    run("https://cdn.hax.cloud/cdn/", [
      "javascript:alert(1)",
      "//evil.example/build/x.js",
      "./build/../../x.js",
      "https://evil.example/build/x.js",
      "./custom/build/custom.es6.js",
    ]),
    [undefined, undefined, undefined, undefined, undefined],
  );
});

test("deferShellPreloads only moves build/ and wc-registry.json hints", () => {
  const input = [
    '<link rel="preload" href="./build.js" as="script" />',
    '<link rel="modulepreload" href="./build/es6/node_modules/lit/index.js" crossorigin="anonymous" />',
    '<link rel="preload" href="./wc-registry.json" as="fetch" crossorigin="anonymous" />',
    '<link rel="preload" href="./pages/item-1/index.html" as="fetch" />',
    '<link rel="modulepreload" href="./custom/build/custom.es6.js" />',
    '<link rel="modulepreload" href="https://cdn.hax.cloud/cdn/build/es6/x.js" />',
    '<link rel="icon" href="./build/es6/icon.png" />',
  ].join("\n");
  const out = deferShellPreloads(input).split("\n");
  assert.equal(out[0], '<link rel="preload" href="./build.js" as="script" />');
  assert.equal(
    out[1],
    '<link rel="modulepreload" data-haxcms-cdn-href="./build/es6/node_modules/lit/index.js" crossorigin="anonymous" />',
  );
  assert.equal(
    out[2],
    '<link rel="preload" data-haxcms-cdn-href="./wc-registry.json" as="fetch" crossorigin="anonymous" />',
  );
  assert.equal(
    out[3],
    '<link rel="preload" href="./pages/item-1/index.html" as="fetch" />',
  );
  assert.equal(
    out[4],
    '<link rel="modulepreload" href="./custom/build/custom.es6.js" />',
  );
  assert.equal(
    out[5],
    '<link rel="modulepreload" href="https://cdn.hax.cloud/cdn/build/es6/x.js" />',
  );
  assert.equal(out[6], '<link rel="icon" href="./build/es6/icon.png" />');
});

test("without an absolute address there is no canonical or og:url", async () => {
  const saved = site.manifest.metadata.site.domain;
  site.manifest.metadata.site.domain = "";
  try {
    const pages = await renderStaticPages(site);
    const about = byPath(pages, "about/index.html").html;
    assert.equal(about.indexOf('rel="canonical"'), -1);
    assert.equal(about.indexOf('property="og:url"'), -1);
    // an address passed by the publisher is used instead
    const published = await renderStaticPages(site, {
      domain: "https://static.surge.sh/",
    });
    assert.ok(
      byPath(published, "about/index.html").html.indexOf(
        '<link rel="canonical" href="https://static.surge.sh/about" />',
      ) !== -1,
    );
  } finally {
    site.manifest.metadata.site.domain = saved;
  }
});

// haxtheweb/issues#3427: a static export says where the site lives, so it
// works at a domain root or any number of folders down on any host
test("the home page carries the base path: the address's path when known, ./ otherwise", async () => {
  const pages = await renderStaticPages(site);
  const home = byPath(pages, "index.html").html;
  const meta = home.indexOf(
    '<meta name="haxcms-base-path" content="/static-site/">',
  );
  const shellBase = home.indexOf("attempt to correctly set the base");
  assert.ok(meta !== -1 && shellBase !== -1 && meta < shellBase);
  // folder pages keep their route script and no meta
  assert.equal(
    byPath(pages, "about/index.html").html.indexOf(
      '<meta name="haxcms-base-path" content=',
    ),
    -1,
  );
  // 404.html goes straight to the site's folder
  const notFound = byPath(pages, "404.html");
  assert.ok(notFound);
  assert.ok(
    notFound.html.indexOf(
      '<meta name="haxcms-base-path" content="/static-site/">',
    ) !== -1,
  );
  const saved = site.manifest.metadata.site.domain;
  site.manifest.metadata.site.domain = "";
  try {
    const unknown = await renderStaticPages(site);
    assert.ok(
      byPath(unknown, "index.html").html.indexOf(
        '<meta name="haxcms-base-path" content="./">',
      ) !== -1,
    );
    // the shipped 404.html looks for the site itself
    assert.equal(byPath(unknown, "404.html"), undefined);
    const root = await renderStaticPages(site, {
      domain: "https://example.test",
    });
    assert.ok(
      byPath(root, "index.html").html.indexOf(
        '<meta name="haxcms-base-path" content="/">',
      ) !== -1,
    );
  } finally {
    site.manifest.metadata.site.domain = saved;
  }
});

test("private sites render nothing and the site is not changed", async () => {
  const before = fs.readdirSync(site.siteDirectory).sort();
  await renderStaticPages(site);
  assert.deepEqual(fs.readdirSync(site.siteDirectory).sort(), before);
  site.manifest.metadata.site.settings.private = true;
  try {
    assert.deepEqual(await renderStaticPages(site), []);
  } finally {
    site.manifest.metadata.site.settings.private = false;
  }
  assert.deepEqual(await renderStaticPages(null), []);
});

// every <link rel="alternate"> a rendered page carries is a file in the output
test("each page's alternate formats are copied to <slug>.<format>", async () => {
  const pageDir = path.join(site.siteDirectory, "pages", "item-about");
  fs.writeFileSync(path.join(pageDir, "index.md"), "## Who\n\nWe publish.\n");
  fs.writeFileSync(path.join(pageDir, "index.json"), '{"id":"item-about"}');
  try {
    const pages = await renderStaticPages(site);
    assert.equal(byPath(pages, "about.md").html, "## Who\n\nWe publish.\n");
    assert.equal(byPath(pages, "about.json").html, '{"id":"item-about"}');
    // <slug>.html is the rendered page, not the raw content: static hosts
    // answer /about with about.html
    // the same page; only its preload hints differ, rooted from each file's
    // folder (about.html sits at the root, about/index.html one level down)
    assert.equal(
      byPath(pages, "about/index.html").html,
      asNestedPage(byPath(pages, "about.html").html),
    );
    assert.match(byPath(pages, "about.html").html, /<haxcms-site-builder/);
    for (const page of pages.filter((p) => p.path.endsWith(".html"))) {
      assert.doesNotMatch(
        page.html,
        /<link rel="alternate" type="text\/html"/,
        page.path + " links no raw html alternate",
      );
    }
    // no sidecar, no file
    assert.equal(byPath(pages, "about.yaml"), undefined);
    // unpublished pages and pages that land on site folders get none
    assert.equal(byPath(pages, "draft.html"), undefined);
    assert.equal(byPath(pages, "files.html"), undefined);
    const outputPaths = new Set(pages.map((page) => page.path));
    for (const page of pages) {
      if (!page.path.endsWith("index.html")) {
        continue;
      }
      const hrefs = [
        ...page.html.matchAll(
          /<link rel="alternate" type="(?!text\/markdown" href="llms)[^"]*" href="([^"]+)"/g,
        ),
      ].map((match) => match[1]);
      for (const href of hrefs) {
        const relative = href.replace(/^\/static-site\//, "");
        assert.ok(
          outputPaths.has(relative),
          `${page.path} links ${href}, which is in the output`,
        );
      }
    }
  } finally {
    fs.removeSync(path.join(pageDir, "index.md"));
    fs.removeSync(path.join(pageDir, "index.json"));
  }
});

test("an alternate path the site already has is never replaced", async () => {
  const own = path.join(site.siteDirectory, "about.html");
  fs.writeFileSync(own, "the site's own file");
  try {
    const pages = await renderStaticPages(site);
    assert.equal(byPath(pages, "about.html"), undefined);
    assert.ok(byPath(pages, "about/index.html"));
  } finally {
    fs.removeSync(own);
  }
});

test("llms.txt is the static-host copy: no x/api routes", async () => {
  const pages = await renderStaticPages(site);
  const llms = byPath(pages, "llms.txt");
  assert.ok(llms, "llms.txt is returned");
  // after it the WebMCP script, the discovery catalog, the description of
  // the site's files, the API catalog that names it and the region index
  assert.deepEqual(
    pages.slice(pages.indexOf(llms) + 1).map((page) => page.path),
    [
      WEBMCP_FILE,
      ".well-known/ard.json",
      OPENAPI_FILE,
      ".well-known/api-catalog",
      REGION_INDEX_FILE,
    ],
  );
  assert.equal(llms.html.indexOf("x/api"), -1);
  assert.ok(
    llms.html.indexOf(
      "- [openapi.json](https://org.github.io/static-site/openapi.json): ",
    ) !== -1,
  );
  // the live copy has routes, so it lists no static description
  assert.equal(site.getLLMSTxt("").indexOf("openapi.json"), -1);
  assert.ok(
    llms.html.indexOf("https://org.github.io/static-site/llms-full.txt") !== -1,
  );
  // the live copy keeps the export route
  assert.ok(site.getLLMSTxt("").indexOf("x/api/v1/site/export/html") !== -1);
  assert.deepEqual(
    [...STATIC_HOST_LIVE_ONLY],
    ["llms.txt", ".well-known/api-catalog", ".well-known/ard.json"],
  );
});

// declarative WebMCP: what an agent or scanner reading the HTML finds
function toolForm(html, name) {
  const match = new RegExp(
    `<form[^>]*toolname="${name}"[^>]*>([\\s\\S]*?)</form>`,
  ).exec(html);
  return match ? match : null;
}

test("every rendered page declares search_site and remix_site as forms", async () => {
  const pages = await renderStaticPages(site);
  const rendered = pages.filter((page) => page.path.endsWith("index.html"));
  assert.ok(rendered.length > 2);
  for (const page of rendered) {
    const search = toolForm(page.html, "search_site");
    assert.ok(search, page.path + " declares search_site");
    assert.match(search[0], /action="\/static-site\/x\/displays\/search"/);
    assert.match(search[0], /method="get"/);
    assert.match(search[0], /tooldescription="[^"]+"/);
    assert.match(search[0], /<input[^>]*name="search"[^>]*required/);
    assert.match(search[0], /<label for="haxcms-tool-search">/);
    const remix = toolForm(page.html, "remix_site");
    assert.ok(remix, page.path + " declares remix_site");
    assert.ok(remix[0].indexOf('action="' + REMIX_APP + '"') !== -1);
    assert.match(
      remix[0],
      /<input type="hidden" name="remix" value="https:\/\/org\.github\.io\/static-site\/">/,
    );
    // remix only ever opens HAX in a new tab; the person confirms there
    assert.doesNotMatch(remix[0], /toolautosubmit/);
    assert.match(remix[0], /rel="license"/);
    // inside the content the front end replaces when it boots
    const builder =
      /<haxcms-site-builder[^>]*>([\s\S]*)<\/haxcms-site-builder>/.exec(
        page.html,
      );
    assert.ok(builder && builder[1].indexOf("data-haxcms-agent-tools") !== -1);
  }
});

test("the search page is published at the search route", async () => {
  const pages = await renderStaticPages(site);
  const searchPage = byPath(pages, SEARCH_ROUTE + "/index.html");
  assert.ok(searchPage, "search page returned");
  assert.ok(toolForm(searchPage.html, "search_site"));
  assert.match(searchPage.html, /<h1>Search<\/h1>/);
  assert.match(searchPage.html, /data-haxcms-static-route/);
  assert.match(searchPage.html, /var route = "\/x\/displays\/search";/);
  // the form's own address (no "/") is answered with the same page, one
  // folder nearer the site root
  assert.ok(searchPage.html.indexOf('<base href="../../../" />') !== -1);
  assert.equal(
    byPath(pages, SEARCH_ROUTE + ".html").html,
    searchPage.html.replace(
      '<base href="../../../" />',
      '<base href="../../" />',
    ),
  );
});

test("a site whose own x/ folder exists keeps it; no search page is returned", async () => {
  const own = path.join(site.siteDirectory, "x");
  fs.ensureDirSync(own);
  try {
    const pages = await renderStaticPages(site);
    assert.equal(byPath(pages, SEARCH_ROUTE + "/index.html"), undefined);
  } finally {
    fs.removeSync(own);
  }
});

test("remix_site needs a license that allows derivatives and the site's address", async () => {
  const savedLicense = site.manifest.license;
  const savedDomain = site.manifest.metadata.site.domain;
  try {
    for (const code of [
      "by-nd",
      "by-nc-nd",
      "all-rights-reserved",
      "",
      "made-up",
    ]) {
      site.manifest.license = code;
      const pages = await renderStaticPages(site);
      assert.equal(toolForm(pages[0].html, "remix_site"), null, code);
      assert.ok(toolForm(pages[0].html, "search_site"), code);
    }
    site.manifest.license = "by-sa";
    site.manifest.metadata.site.domain = "";
    const pages = await renderStaticPages(site);
    assert.equal(toolForm(pages[0].html, "remix_site"), null);
    assert.match(
      toolForm(pages[0].html, "search_site")[0],
      // no address known: relative, for a copy in any folder
      /action="\.\/x\/displays\/search"/,
    );
  } finally {
    site.manifest.license = savedLicense;
    site.manifest.metadata.site.domain = savedDomain;
  }
});

test("remixTerms follows the HAX license list", () => {
  assert.deepEqual(remixTerms("by-sa").conditions, [
    "attribution",
    "share-alike",
  ]);
  assert.equal(remixTerms("by-sa").allowed, true);
  assert.deepEqual(remixTerms("by-nc").conditions, [
    "attribution",
    "non-commercial",
  ]);
  assert.equal(remixTerms("cc0").allowed, true);
  assert.deepEqual(remixTerms("cc0").conditions, []);
  assert.equal(remixTerms("mit").allowed, true);
  for (const code of [
    "by-nd",
    "by-nc-nd",
    "all-rights-reserved",
    "",
    null,
    "x",
  ]) {
    assert.equal(remixTerms(code).allowed, false, String(code));
  }
});

test("staticPagePath only accepts plain relative folder paths", () => {
  assert.equal(staticPagePath("about"), "about");
  assert.equal(staticPagePath("/about/team/"), "about/team");
  assert.equal(staticPagePath("café"), "café");
  [
    "",
    "/",
    "../x",
    "a/../b",
    "./a",
    ".well-known",
    "a//b",
    "a\\b",
    "a?b",
    "a#b",
    "a%2fb",
    null,
    5,
  ].forEach((slug) => {
    assert.equal(staticPagePath(slug), "", String(slug));
  });
  assert.equal(staticPagePath("a".repeat(1025)), "");
});

test("staticPageBody escapes the title and wraps the content", () => {
  assert.equal(
    staticPageBody({ title: '<x> "q"' }, "<p>t</p>"),
    "<main>\n<h1>&lt;x&gt; &quot;q&quot;</h1>\n<p>t</p>\n</main>",
  );
  assert.equal(
    staticPageBody({ title: "T" }, '<h1 class="a">Own</h1>'),
    '<main>\n<h1 class="a">Own</h1>\n</main>',
  );
  assert.equal(staticPageBody(null, null), "<main>\n\n</main>");
});

// run the route script against a fake document/location
function runRouteScript(pagePath, pathname) {
  const appended = [];
  const replaced = [];
  const sandbox = {
    document: {
      createElement: () => {
        const attributes = {};
        return {
          setAttribute: (name, value) => {
            attributes[name] = value;
          },
          attributes: attributes,
        };
      },
      head: {
        appendChild: (element) => {
          appended.push(element.attributes.href);
        },
      },
    },
    decodeURIComponent: decodeURIComponent,
  };
  sandbox.globalThis = {
    location: { pathname: pathname, search: "?q=1", hash: "#h" },
    history: {
      state: null,
      replaceState: (state, title, url) => {
        replaced.push(url);
      },
    },
  };
  const markup = staticRouteScript(pagePath);
  const code = markup.replace(/^<script[^>]*>/, "").replace(/<\/script>$/, "");
  vm.runInNewContext(code, sandbox);
  return { base: appended[0], replaced: replaced[0] };
}

test("route script finds the site's base at any depth and host", () => {
  assert.deepEqual(runRouteScript("about", "/about"), {
    base: "/",
    replaced: undefined,
  });
  assert.deepEqual(runRouteScript("about/team", "/repo/about/team/"), {
    base: "/repo/",
    replaced: "/repo/about/team?q=1#h",
  });
  assert.deepEqual(
    runRouteScript("about", "/org/repo/folder/about/index.html"),
    { base: "/org/repo/folder/", replaced: "/org/repo/folder/about?q=1#h" },
  );
  // percent-encoded addresses match the decoded slug
  assert.equal(runRouteScript("café", "/caf%C3%A9").base, "/");
  // an address that isn't this page leaves the shell to work it out
  assert.deepEqual(runRouteScript("about", "/other"), {
    base: undefined,
    replaced: undefined,
  });
  assert.deepEqual(runRouteScript("about", "/notabout"), {
    base: undefined,
    replaced: undefined,
  });
});

test("route script cannot be closed by a slug", () => {
  const markup = staticRouteScript("a</script><b");
  assert.equal(markup.indexOf("</script><b"), -1);
});

// haxtheweb/issues#3431: a caller can draw the site's theme into each page
const SHADOW =
  '<template shadowroot="open" shadowrootmode="open"><style>:host{display:block}</style><header>Site</header><slot></slot></template>';
// as a page carries it: hidden from its first paint until all of it is read
const DRAWN =
  '<template shadowroot="open" shadowrootmode="open">' +
  "<style>@layer haxcms-ssr-paint{:host{visibility:hidden}}</style>" +
  "<style>:host{display:block}</style><header>Site</header><slot></slot>" +
  "<style>@layer haxcms-ssr-paint{:host{visibility:inherit}}</style>" +
  "</template>";
// page content scripts get nonce="" (never authorized by a CSP nonce)
const FONTS_TAG = '<script data-haxcms-ssr-fonts nonce="">';

function withTheme(element, variables, fn) {
  const before = site.manifest.metadata.theme;
  site.manifest.metadata.theme = { element, variables: variables || {} };
  return Promise.resolve(fn()).finally(() => {
    site.manifest.metadata.theme = before;
  });
}

test("renderShell draws the theme with the page content as its light DOM", async () => {
  const calls = [];
  await withTheme("clean-one", { palette: "3" }, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async (context) => {
        calls.push(context);
        return SHADOW;
      },
    });
    const about = byPath(pages, "about/index.html").html;
    // the page title's copy for readers that skip shadow roots comes
    // first in the theme (a script moves it after the content in a
    // browser), then the hold
    const OPEN =
      '<clean-one class="haxcms-theme-element" data-haxcms-ssr="item-about" theme-ready data-palette="3">';
    const opened = about.indexOf(OPEN);
    assert.notEqual(opened, -1);
    assert.match(
      about.slice(opened + OPEN.length, about.indexOf(FONTS_TAG, opened)),
      /^<h1 slot="haxcms-page-title" data-haxcms-page-title>[^<]+<\/h1>$/,
    );
    // the hold hides the theme before its shadow root (a slow device
    // painted it between the two), then the page content: a script is what
    // comes right before the content when nothing runs
    const holdEnd = about.indexOf(
      "</script>",
      about.indexOf(FONTS_TAG, opened),
    );
    assert.equal(
      about.indexOf(DRAWN + "<h2>Who</h2>"),
      holdEnd + "</script>".length,
    );
    // the theme draws the title and the main landmark itself
    const theme = about.substring(
      about.indexOf("<clean-one"),
      about.indexOf("</clean-one>"),
    );
    assert.equal(theme.indexOf("<main>"), -1);
    assert.equal(theme.indexOf("<h1>About"), -1);
    // the tool forms close the page, inside the theme, after the content
    assert.ok(
      about.indexOf("We publish things.</p>") < about.indexOf("toolname="),
    );
    assert.ok(about.indexOf("toolname=") < about.indexOf("</clean-one>"));
    // no loading screen, and the placeholder look skips the drawn theme
    assert.equal(about.indexOf('id="loading"'), -1);
    assert.equal(about.indexOf('class="ld-label"'), -1);
    // its script is still there and copes without it
    assert.ok(about.indexOf("querySelector('#loading')") !== -1);
    assert.ok(
      about.indexOf(
        ".haxcms-theme-element:not(:defined):not([data-haxcms-ssr])",
      ) !== -1,
    );
    assert.equal(
      about
        .replace(/:not\(:defined\):not\(\[data-haxcms-ssr\]\)/g, "")
        .indexOf(".haxcms-theme-element:not(:defined)"),
      -1,
    );
    // the renderer is told what the page writes
    const call = calls.find((c) => c.item && c.item.id === "item-about");
    assert.equal(call.element, "clean-one");
    assert.deepEqual(call.attributes, {
      class: "haxcms-theme-element",
      "data-haxcms-ssr": "item-about",
      "theme-ready": "",
      "data-palette": "3",
    });
    assert.equal(call.content, "<h2>Who</h2><p>We publish things.</p>");
    // pages without an item (search) are never drawn
    assert.ok(calls.every((c) => c.item && typeof c.item.id === "string"));
    const search = byPath(pages, "x/displays/search/index.html").html;
    assert.equal(search.indexOf("data-haxcms-ssr"), -1);
  });
});

test("a page the renderer can't draw is the page without a theme", async () => {
  const answers = {
    "item-about": "<div>not a shadow root</div>",
    "item-team": '<template shadowrootmode="closed"><p>x</p></template>',
    "item-hidden": SHADOW + "<p>after</p>",
  };
  await withTheme("clean-one", {}, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async ({ item }) => {
        if (item.id === "home" || item.id === site.manifest.items[0].id) {
          throw new Error("boom");
        }
        return answers[item.id];
      },
    });
    for (const file of [
      "index.html",
      "about/index.html",
      "about/team/index.html",
      "hidden/index.html",
    ]) {
      const html = byPath(pages, file).html;
      assert.equal(html.indexOf("data-haxcms-ssr="), -1, file);
      assert.ok(html.indexOf("<main>") !== -1, file);
      assert.ok(html.indexOf('id="loading" aria-busy="true"') !== -1, file);
    }
  });
});

test("a theme name that is not a custom element name is never written", async () => {
  for (const bad of ["div", "clean-one><script>", "Clean One", ""]) {
    let called = false;
    await withTheme(bad, {}, async () => {
      const pages = await renderStaticPages(site, {
        renderShell: async () => {
          called = true;
          return SHADOW;
        },
      });
      assert.equal(
        byPath(pages, "about/index.html").html.indexOf("data-haxcms-ssr"),
        -1,
      );
    });
    assert.equal(called, false, bad);
  }
});

test("without renderShell the pages are unchanged", async () => {
  await withTheme("clean-one", {}, async () => {
    const plain = await renderStaticPages(site);
    const about = byPath(plain, "about/index.html").html;
    assert.equal(about.indexOf("data-haxcms-ssr"), -1);
    assert.ok(about.indexOf('id="loading" aria-busy="true"') !== -1);
  });
});

test("a site on another design system is drawn only by a renderer that says which", async () => {
  const before = site.manifest.metadata.theme;
  for (const [designSystem, answer, drawn] of [
    ["future-traveler", SHADOW, false],
    ["future-traveler", { shadow: SHADOW }, false],
    [
      "future-traveler",
      { shadow: SHADOW, designSystem: "future-traveler" },
      true,
    ],
    // a theme that takes no system draws on DDD, as in the browser
    ["future-traveler", { shadow: SHADOW, designSystem: "" }, true],
    ["ddd", SHADOW, true],
    ["", SHADOW, true],
  ]) {
    site.manifest.metadata.theme = { element: "clean-one", designSystem };
    try {
      const pages = await renderStaticPages(site, {
        renderShell: async () => answer,
      });
      assert.equal(
        byPath(pages, "about/index.html").html.indexOf("data-haxcms-ssr") !==
          -1,
        drawn,
        designSystem,
      );
    } finally {
      site.manifest.metadata.theme = before;
    }
  }
});

test("shellStyles go in the head of drawn pages only, and can't close the style", async () => {
  await withTheme("clean-one", {}, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async ({ item }) =>
        item.id === "item-team" ? null : SHADOW,
      shellStyles: ':root{--ddd-x:1px}a::after{content:"</style><script>"}',
    });
    const about = byPath(pages, "about/index.html").html;
    const at = about.indexOf("<style data-haxcms-ssr>");
    assert.ok(at !== -1 && at < about.indexOf("</head>"));
    assert.ok(about.indexOf(":root{--ddd-x:1px}") !== -1);
    assert.equal(about.indexOf("</style><script>"), -1);
    assert.ok(about.indexOf('content:"\\3c /style>\\3c script>"') !== -1);
    assert.equal(about.split("<style data-haxcms-ssr>").length, 2);
    const team = byPath(pages, "about/team/index.html").html;
    assert.equal(team.indexOf("data-haxcms-ssr"), -1);
  });
});

test("drawn pages preload the upright Latin face of each page font, only safe woff2 files", async () => {
  await withTheme("clean-one", {}, async () => {
    // the face the page itself preloads (HAXCMS.js) for DDD's body text
    const ROBOTO =
      "./build/es6/node_modules/@haxtheweb/d-d-d/lib/fonts/roboto/roboto-latin-wght-normal.woff2";
    const face = (family, extra) =>
      `@font-face{font-family:"${family}";font-display:swap;${extra}}`;
    const pages = await renderStaticPages(site, {
      renderShell: async ({ item }) =>
        item.id === "item-team" ? null : SHADOW,
      shellStyles:
        face("I", `src:url(${ROBOTO})`) +
        face(
          "A",
          "src:url(./fonts/a-cyrillic.woff2);unicode-range:U+0400-045F",
        ) +
        face("A", "src:url(./fonts/a-latin.woff2);unicode-range:U+0000-00FF") +
        face("A", "font-style:italic;src:url(./fonts/a-italic.woff2)") +
        face(
          "B",
          'src:url("https://cdn.example.org/b.woff2") format("woff2")',
        ) +
        face("C", "src:url(//elsewhere.example/c.woff2)") +
        face("D", "src:url(javascript:d.woff2)") +
        face("E", "src:url(./fonts/e.ttf)") +
        face("F", "src:url(./fonts/f.woff2);unicode-range:U+00??") +
        face("G", "src:url(./fonts/g.woff2)") +
        face("H", "src:url(./fonts/h.woff2)"),
    });
    const about = asParsed(byPath(pages, "about/index.html").html);
    const head = about.substring(0, about.indexOf("</head>"));
    const hrefs = [
      ...head.matchAll(
        /<link rel="preload" href="([^"]*)" as="font" type="font\/woff2" crossorigin>/g,
      ),
    ].map((m) => m[1]);
    // about/index.html is one folder down: its "./" hints are written after
    // the <base>, so they resolve from the site root (written together, so
    // the order among them and the CDN font doesn't matter)
    assert.deepEqual(hrefs.slice().sort(), [
      "./fonts/a-latin.woff2",
      "./fonts/f.woff2",
      "./fonts/g.woff2",
      "https://cdn.example.org/b.woff2",
    ]);
    // before the styles that name them
    assert.ok(
      head.indexOf('as="font"') < head.indexOf("<style data-haxcms-ssr>"),
    );
    // and the markup the preload scanner reads carries none of them
    const team = byPath(pages, "about/team/index.html").html;
    assert.equal(team.indexOf('href="./fonts/'), -1);
    assert.equal(team.indexOf('href="../fonts/'), -1);
    // a font the page already preloads isn't listed twice
    assert.ok(about.indexOf(`href="${ROBOTO}"`) !== -1);
    assert.equal(about.split(`href="${ROBOTO}"`).length, 2);
  });
});

test("the drawn theme stays hidden while the fonts of it and its content load, for a while at most", async () => {
  await withTheme("clean-one", {}, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async () => SHADOW,
    });
    const about = byPath(pages, "about/index.html").html;
    const SHOW_TAG = '<script data-haxcms-ssr-fonts-show nonce="">';
    const scriptAfter = (tag) => {
      const start = about.indexOf(tag);
      return about.slice(start + tag.length, about.indexOf("</script>", start));
    };
    const hold = scriptAfter(FONTS_TAG);
    const show = scriptAfter(SHOW_TAG);
    // the hold before the shadow root, the show last in the theme,
    // after the page content and the tool forms
    assert.ok(about.indexOf(SHOW_TAG) > about.indexOf("toolname="));
    assert.ok(
      about.indexOf("</clean-one>", about.indexOf(SHOW_TAG)) ===
        about.indexOf("</script>", about.indexOf(SHOW_TAG)) +
          "</script>".length,
    );
    const run = (status, withFonts = true, { early = false } = {}) => {
      const props = {};
      const attrs = {};
      const timers = [];
      const listeners = {};
      let laidOut = 0;
      let ready = null;
      const theme = {
        get offsetWidth() {
          laidOut++;
          return 100;
        },
        style: {
          setProperty: (n, v) => (props[n] = v),
          removeProperty: (n) => delete props[n],
        },
        getAttribute: (n) =>
          n === "style"
            ? Object.keys(props)
                .map((k) => k + ":" + props[k])
                .join(";")
            : null,
        removeAttribute: (n) => (attrs[n] = "removed"),
      };
      const document = {
        readyState: "loading",
        fonts: withFonts
          ? { status, ready: { then: (done) => (ready = done) } }
          : undefined,
        addEventListener: (name, fn) => (listeners[name] = fn),
      };
      const sandbox = {
        document,
        setTimeout: (fn, ms) => timers.push({ fn, ms }),
      };
      document.currentScript = { parentNode: theme, remove: () => {} };
      vm.runInNewContext(hold, sandbox);
      const held = props.visibility;
      const readContent = () => {
        document.currentScript = { parentNode: theme, remove: () => {} };
        vm.runInNewContext(show, sandbox);
      };
      // early: the time runs out while the page content is still being read
      if (!early) {
        readContent();
      }
      return {
        theme,
        props,
        attrs,
        timers,
        held,
        listeners,
        document,
        readContent,
        laidOut: () => laidOut,
        ready: () => ready,
      };
    };
    // no font API: nothing hides
    let r = run("loaded", false);
    assert.equal(r.held, undefined);
    assert.deepEqual(r.timers, []);
    // fonts already in once the content is laid out: shown right away
    r = run("loaded");
    assert.equal(r.held, "hidden");
    assert.equal(r.laidOut(), 1);
    assert.deepEqual(r.props, {});
    assert.equal(r.attrs.style, "removed");
    assert.equal(r.theme.__haxcmsSsrShow, undefined);
    // fonts loading: hidden until they are in
    r = run("loading");
    assert.equal(r.props.visibility, "hidden");
    r.ready()();
    assert.deepEqual(r.props, {});
    // or until the time runs out, which the hold started
    r = run("loading");
    assert.equal(r.timers.length, 1);
    assert.ok(r.timers[0].ms > 0 && r.timers[0].ms <= 1500);
    r.timers[0].fn();
    assert.deepEqual(r.props, {});
    // showing twice does nothing more
    r.ready()();
    assert.deepEqual(r.props, {});
    assert.equal(r.theme.__haxcmsSsrRead, undefined);
    // the time runs out before the page content is read: still hidden (a
    // slow device showed half the content, then grew), then shown once the
    // content is read, without waiting for the fonts
    r = run("loading", true, { early: true });
    r.timers[0].fn();
    assert.equal(r.props.visibility, "hidden");
    assert.equal(r.theme.__haxcmsSsrLate, true);
    r.readContent();
    assert.equal(r.laidOut(), 1);
    assert.deepEqual(r.props, {});
    assert.equal(r.theme.__haxcmsSsrLate, undefined);
    // or once the document is read, if the theme's last script never runs
    r = run("loading", true, { early: true });
    r.timers[0].fn();
    assert.equal(r.props.visibility, "hidden");
    r.listeners.DOMContentLoaded();
    assert.deepEqual(r.props, {});
    // a document already read when the time runs out shows at once
    r = run("loading", true, { early: true });
    r.document.readyState = "interactive";
    r.timers[0].fn();
    assert.deepEqual(r.props, {});
  });
});

test("renderShell can answer the palette the theme drew itself with", async () => {
  await withTheme("clean-one", {}, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async ({ item }) =>
        item.id === "item-team"
          ? { shadow: SHADOW, palette: '5" onload="x' }
          : { shadow: SHADOW, palette: "5" },
    });
    assert.ok(
      byPath(pages, "about/index.html").html.indexOf(
        'data-haxcms-ssr="item-about" theme-ready data-palette="5">',
      ) !== -1,
    );
    const team = byPath(pages, "about/team/index.html").html;
    assert.ok(team.indexOf('data-haxcms-ssr="item-team" theme-ready>') !== -1);
    assert.equal(team.indexOf("onload"), -1);
  });
  // the site's own palette wins
  await withTheme("clean-one", { palette: "3" }, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async () => ({ shadow: SHADOW, palette: "5" }),
    });
    assert.ok(
      byPath(pages, "about/index.html").html.indexOf('data-palette="3">') !==
        -1,
    );
  });
});

test("renderShell's breakpoints size the drawn theme before its first paint", async () => {
  const vm = require("node:vm");
  await withTheme("clean-one", {}, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async ({ item }) => ({
        shadow: SHADOW,
        responsive:
          item.id === "item-team"
            ? { sm: 600, md: "900);alert(1);(", lg: 1200, xl: 1440 }
            : { sm: 600, md: 900, lg: 1200, xl: 1440, menu: true },
      }),
    });
    const about = byPath(pages, "about/index.html").html;
    // page content scripts get nonce="" (never authorized by a CSP nonce);
    // a static host sends no CSP, so it runs
    const tag = '<script data-haxcms-ssr-size nonce="">';
    const start = about.indexOf(tag);
    // before the theme's shadow root, after the page title's copy alone
    assert.ok(
      /theme-ready><h1 slot="haxcms-page-title" data-haxcms-page-title>[^<]+<\/h1>$/.test(
        about.slice(0, start),
      ) && about.indexOf("</script>" + DRAWN) !== -1,
    );
    const code = about.slice(
      start + tag.length,
      about.indexOf("</script>", start),
    );
    // run it against a stand-in theme at each width
    for (const [width, size, open] of [
      [412, "xs", false],
      [700, "sm", false],
      [1000, "md", true],
      [1280, "lg", true],
      [1600, "xl", true],
    ]) {
      const attrs = { "menu-open": "" };
      let removed = false;
      const theme = {
        parentNode: { getBoundingClientRect: () => ({ width }) },
        setAttribute: (n, v) => {
          attrs[n] = v;
        },
        removeAttribute: (n) => {
          delete attrs[n];
        },
      };
      const script = { parentNode: theme, remove: () => (removed = true) };
      vm.runInNewContext(code, { document: { currentScript: script } });
      assert.equal(attrs["responsive-size"], size, String(width));
      assert.equal(attrs["responsive-width"], String(width));
      assert.equal("menu-open" in attrs, open, String(width));
      assert.equal(removed, true);
    }
    // breakpoints that aren't plain ascending numbers write no script
    const team = byPath(pages, "about/team/index.html").html;
    assert.equal(team.indexOf("data-haxcms-ssr-size"), -1);
    assert.equal(team.indexOf("alert"), -1);
    assert.ok(team.indexOf('data-haxcms-ssr="item-team"') !== -1);
  });
  // a theme without the mobile menu only gets its size
  await withTheme("clean-one", {}, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async () => ({
        shadow: SHADOW,
        responsive: { sm: 600, md: 900, lg: 1200, xl: 1440 },
      }),
    });
    const about = byPath(pages, "about/index.html").html;
    assert.ok(about.indexOf("responsive-size") !== -1);
    assert.equal(about.indexOf('"menu-open"'), -1);
  });
});

test("drawn pages keep the elements drawn inside the theme from starting", async () => {
  const vm = require("node:vm");
  await withTheme("clean-one", {}, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async ({ item }) =>
        item.id === "item-team" ? null : SHADOW,
    });
    const about = byPath(pages, "about/index.html").html;
    const tag = "<script data-haxcms-ssr-defer>";
    const at = about.indexOf(tag);
    // in the head, before the shell's own scripts
    assert.ok(at !== -1 && at < about.indexOf("</head>"));
    assert.equal(about.split(tag).length, 2);
    assert.equal(byPath(pages, "about/team/index.html").html.indexOf(tag), -1);
    // run it, then hand it a stand-in LitElement as Lit would
    const code = about.slice(at + tag.length, about.indexOf("</script>", at));
    const sandbox = { globalThis: {} };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox);
    class ReactiveElement {
      static get observedAttributes() {
        return ["a"];
      }
    }
    const calls = [];
    class LitElement extends ReactiveElement {
      connectedCallback() {
        calls.push(["connected", this.name]);
      }
      attributeChangedCallback(n, o, v) {
        calls.push(["attr", this.name, n, v]);
      }
    }
    sandbox.litElementHydrateSupport({ LitElement });
    assert.deepEqual(LitElement.observedAttributes, ["a", "defer-hydration"]);
    const el = (name, deferred) => {
      const e = new LitElement();
      e.name = name;
      e.isConnected = true;
      e.hasAttribute = (n) => deferred && n === "defer-hydration";
      return e;
    };
    const drawn = el("drawn", true);
    drawn.connectedCallback();
    const fresh = el("fresh", false);
    fresh.connectedCallback();
    assert.deepEqual(calls, [["connected", "fresh"]]);
    // starts once the attribute goes
    drawn.attributeChangedCallback("defer-hydration", "", null);
    assert.deepEqual(calls.slice(1), [
      ["connected", "drawn"],
      ["attr", "drawn", "defer-hydration", null],
    ]);
    // an element the server drew clears that copy right before its first
    // render, and Lit renders at the end of the emptied root
    class Drawable {
      createRenderRoot() {
        this.renderOptions = { renderBefore: "server's first child" };
        return this.shadowRoot;
      }
      update() {
        calls.push(["update", this.name, this.renderOptions.renderBefore]);
      }
    }
    class DrawnLit extends Drawable {}
    const sandbox3 = {};
    sandbox3.globalThis = sandbox3;
    vm.runInNewContext(code, sandbox3);
    sandbox3.litElementHydrateSupport({ LitElement: DrawnLit });
    const cleared = [];
    const drawnContent = new DrawnLit();
    drawnContent.name = "content";
    drawnContent.shadowRoot = {
      replaceChildren: () => cleared.push("content"),
    };
    drawnContent.createRenderRoot();
    drawnContent.update();
    drawnContent.update();
    assert.deepEqual(cleared, ["content"]);
    assert.deepEqual(calls.slice(-2), [
      ["update", "content", null],
      ["update", "content", null],
    ]);
    // one with no shadow root yet (drawn in the browser) is left alone
    const plain = new DrawnLit();
    plain.name = "plain";
    plain.shadowRoot = null;
    plain.createRenderRoot();
    plain.update();
    assert.deepEqual(cleared, ["content"]);
    // a hook someone else set first is left alone
    const other = () => {};
    const sandbox2 = { litElementHydrateSupport: other };
    sandbox2.globalThis = sandbox2;
    vm.runInNewContext(code, sandbox2);
    assert.equal(sandbox2.litElementHydrateSupport, other);
  });
});

test("the attributes a drawn theme reflected go on its host, only plain ones", async () => {
  await withTheme("clean-one", { palette: "3" }, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async () => ({
        shadow: SHADOW,
        reflected: {
          landing: "",
          "header-layout": 'split" onload="x',
          onclick: "x",
          "data-haxcms-ssr": "item-other",
          "data-palette": "9",
          class: "other",
          "responsive-size": "xl",
          "Bad Name": "x",
          long: "x".repeat(201),
          count: 3,
        },
      }),
    });
    const about = byPath(pages, "about/index.html").html;
    assert.ok(
      about.indexOf(
        '<clean-one class="haxcms-theme-element" data-haxcms-ssr="item-about" theme-ready data-palette="3" landing header-layout="split&quot; onload=&quot;x">',
      ) !== -1,
    );
    for (const left of [
      "onclick",
      "item-other",
      "other",
      '"xl"',
      "Bad Name",
      "count=",
    ]) {
      const tag = about.substring(
        about.indexOf("<clean-one"),
        about.indexOf(">", about.indexOf("<clean-one")),
      );
      assert.equal(tag.indexOf(left), -1, left);
    }
  });
});

test("a theme's sidebar query opens or closes its navigation before the first paint", async () => {
  await withTheme("clean-one", {}, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async ({ item }) => ({
        shadow: SHADOW,
        responsive:
          item.id === "item-team"
            ? { sidebar: '(max-width: 1px)"); alert(1); ("' }
            : { sidebar: "(max-width: 1024px)" },
      }),
    });
    const about = byPath(pages, "about/index.html").html;
    // open as drawn, for wide screens and without JavaScript
    assert.ok(
      about.indexOf(
        '<clean-one class="haxcms-theme-element" data-haxcms-ssr="item-about" theme-ready sidebar-open>',
      ) !== -1,
    );
    const tag = '<script data-haxcms-ssr-size nonce="">';
    const start = about.indexOf(tag);
    const code = about.slice(
      start + tag.length,
      about.indexOf("</script>", start),
    );
    for (const [matches, open] of [
      [true, false],
      [false, true],
    ]) {
      const attrs = { "sidebar-open": "" };
      const asked = [];
      const theme = {
        setAttribute: (n, v) => (attrs[n] = v),
        removeAttribute: (n) => delete attrs[n],
      };
      vm.runInNewContext(code, {
        document: { currentScript: { parentNode: theme, remove: () => {} } },
        globalThis: {
          matchMedia: (q) => {
            asked.push(q);
            return { matches };
          },
        },
      });
      assert.deepEqual(asked, ["(max-width: 1024px)"]);
      assert.equal("sidebar-open" in attrs, open);
    }
    // anything but a plain max-width writes no script and no attribute
    const team = byPath(pages, "about/team/index.html").html;
    assert.equal(team.indexOf("data-haxcms-ssr-size"), -1);
    assert.equal(team.indexOf("sidebar-open"), -1);
  });
});

test("drawn page content replaces the page's markup; anything else keeps it", async () => {
  await withTheme("clean-one", {}, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async ({ item, content }) => {
        if (item.id === "item-about") {
          return {
            shadow: SHADOW,
            content:
              '<x-drawn><template shadowrootmode="open"><p>d</p></template></x-drawn>' +
              content,
          };
        }
        if (item.id === "item-team") {
          return { shadow: SHADOW, content: "<script>alert(1)</script>" };
        }
        return { shadow: SHADOW, content: 5 };
      },
    });
    const about = byPath(pages, "about/index.html").html;
    assert.ok(
      about.indexOf(
        '<x-drawn><template shadowrootmode="open"><p>d</p></template></x-drawn>',
      ) !== -1,
    );
    assert.ok(about.indexOf("<h2>Who</h2>") !== -1);
    const team = byPath(pages, "about/team/index.html").html;
    assert.equal(team.indexOf("alert(1)"), -1);
  });
});

test("site chrome goes first in the body of drawn pages, then is marked read", async () => {
  await withTheme("clean-one", {}, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async ({ item }) =>
        item.id === "item-team" ? null : SHADOW,
      siteChrome: "<hax-network-bar data-haxcms-network></hax-network-bar>",
    });
    const about = byPath(pages, "about/index.html").html;
    const body = /<body[^>]*>/.exec(about);
    const after = about.substring(body.index + body[0].length);
    assert.ok(
      after.startsWith(
        "<hax-network-bar data-haxcms-network></hax-network-bar><script data-haxcms-ssr-chrome>",
      ),
    );
    // a page without a drawn theme doesn't get it
    assert.equal(
      byPath(pages, "about/team/index.html").html.indexOf(
        "data-haxcms-network",
      ),
      -1,
    );
    // markup with a script or document tags is left out
    const unsafe = await renderStaticPages(site, {
      renderShell: async () => SHADOW,
      siteChrome: "<x-bar></x-bar><script>alert(1)</script>",
    });
    assert.equal(
      byPath(unsafe, "about/index.html").html.indexOf("<x-bar>"),
      -1,
    );
  });
});

// haxtheweb/issues#3131: the public tools registered from the site's own
// script, which readers that only follow same-origin scripts can find
test("every page loads the site's WebMCP script; the script is returned once", async () => {
  const pages = await renderStaticPages(site);
  const scripts = pages.filter((page) => page.path === WEBMCP_FILE);
  assert.equal(scripts.length, 1);
  const script = scripts[0].html;
  assert.ok(script.indexOf("haxcms-webmcp-config") === -1, "config filled in");
  for (const name of [
    "search_site",
    "get_page",
    "get_site_outline",
    "go_to_page",
    "get_remix_options",
    "remix_site",
  ]) {
    assert.ok(script.indexOf('name: "' + name + '"') !== -1, name);
  }
  assert.ok(script.indexOf("modelContext.registerTool(tool") !== -1);
  assert.ok(script.indexOf("haxcms-webmcp-takeover") !== -1);
  // the remix link and license are this site's
  const config = /const CONFIG = (\{.*\});/.exec(script);
  assert.ok(config);
  const parsed = JSON.parse(config[1]);
  assert.equal(parsed.remix.allowed, true);
  assert.equal(
    parsed.remix.link,
    REMIX_APP +
      "?remix=" +
      encodeURIComponent("https://org.github.io/static-site/"),
  );
  // it runs: a browser without modelContext is left alone, one with it
  // gets every tool, and the front end's takeover withdraws them
  const registered = [];
  let aborted = false;
  const listeners = {};
  const fakeDocument = {
    documentElement: { hasAttribute: () => false },
    currentScript: {
      src: "https://org.github.io/static-site/haxcms-webmcp.js",
    },
    baseURI: "https://org.github.io/static-site/about",
    modelContext: {
      registerTool: (tool, options) => {
        registered.push(tool.name);
        options.signal.addEventListener("abort", () => {
          aborted = true;
        });
      },
    },
    addEventListener: (name, fn) => {
      listeners[name] = fn;
    },
  };
  vm.runInNewContext(script, {
    globalThis: { document: fakeDocument },
    AbortController,
    URL,
    JSON,
    Map,
    Set,
    Math,
    Object,
    Array,
    String,
    parseInt,
  });
  assert.equal(registered.length, 6);
  listeners["haxcms-webmcp-takeover"]();
  assert.equal(aborted, true);
  // with the front end already in, nothing is registered
  const none = [];
  fakeDocument.documentElement = { hasAttribute: () => true };
  fakeDocument.modelContext.registerTool = (tool) => none.push(tool);
  vm.runInNewContext(script, {
    globalThis: { document: fakeDocument },
    AbortController,
    URL,
  });
  assert.equal(none.length, 0);
  for (const page of pages.filter((p) => /\.html$/.test(p.path))) {
    if (page.path === "404.html") {
      continue;
    }
    const tags = page.html.match(/<script src="[^"]*haxcms-webmcp\.js"[^>]*>/g);
    assert.ok(tags && tags.length === 1, page.path);
    // from the site's address on every page, so no <base> is needed
    assert.equal(
      tags[0],
      '<script src="/static-site/haxcms-webmcp.js" defer data-haxcms-webmcp-static>',
      page.path,
    );
  }
});

test("without an address the WebMCP script loads from the site root and remix is off", async () => {
  const before = site.manifest.metadata.site.domain;
  site.manifest.metadata.site.domain = "";
  try {
    const pages = await renderStaticPages(site);
    const home = byPath(pages, "index.html").html;
    assert.ok(
      home.indexOf(
        '<script src="./haxcms-webmcp.js" defer data-haxcms-webmcp-static>',
      ) !== -1,
    );
    const script = byPath(pages, WEBMCP_FILE).html;
    const parsed = JSON.parse(/const CONFIG = (\{.*\});/.exec(script)[1]);
    assert.equal(parsed.remix.allowed, false);
    assert.equal(parsed.remix.link, "");
    // no anchored identifiers without an address
    assert.equal(byPath(pages, ".well-known/ard.json"), undefined);
  } finally {
    site.manifest.metadata.site.domain = before;
  }
});

test("a site's own haxcms-webmcp.js is never replaced, and no page loads one", async () => {
  const own = path.join(site.siteDirectory, WEBMCP_FILE);
  fs.writeFileSync(own, "// the site's own\n");
  try {
    const pages = await renderStaticPages(site);
    assert.equal(byPath(pages, WEBMCP_FILE), undefined);
    assert.equal(
      byPath(pages, "index.html").html.indexOf("data-haxcms-webmcp-static"),
      -1,
    );
  } finally {
    fs.removeSync(own);
  }
});

test("the static discovery catalog lists the site's skills, never x/api", async () => {
  const skills = path.join(site.siteDirectory, ".well-known", "agent-skills");
  const hadIndex = fs.existsSync(path.join(skills, "index.json"));
  if (!hadIndex) {
    fs.ensureDirSync(skills);
    fs.writeFileSync(
      path.join(skills, "index.json"),
      JSON.stringify({
        skills: [
          {
            name: "hax-site-structure",
            type: "skill-md",
            description: "Read a HAX site.",
            url: "hax-site-structure/SKILL.md",
          },
          { name: "escape", url: "../../outside.md" },
          { name: "elsewhere", url: "https://example.com/SKILL.md" },
        ],
      }),
    );
  }
  try {
    const pages = await renderStaticPages(site);
    const ard = JSON.parse(byPath(pages, ".well-known/ard.json").html);
    assert.equal(ard.specVersion, "1.0");
    assert.equal(
      ard.host.documentationUrl,
      "https://org.github.io/static-site/llms.txt",
    );
    assert.ok(ard.entries.length > 1);
    // first the description of the site's files, a document the copy ships
    const files = ard.entries.shift();
    assert.equal(
      files.identifier,
      "urn:air:org.github.io:api:static-site.site",
    );
    assert.equal(files.type, "application/vnd.oai.openapi+json");
    assert.equal(files.url, "https://org.github.io/static-site/openapi.json");
    assert.deepEqual(files.auth, { status: "none" });
    assert.ok(byPath(pages, OPENAPI_FILE));
    for (const entry of ard.entries) {
      assert.match(
        entry.identifier,
        /^urn:air:org\.github\.io:skill:static-site\./,
      );
      assert.equal(entry.type, "application/agent-skills+md");
      assert.ok(
        entry.url.startsWith(
          "https://org.github.io/static-site/.well-known/agent-skills/",
        ),
      );
      assert.equal(entry.url.indexOf(".."), -1);
      assert.equal(entry.url.indexOf("example.com"), -1);
    }
    assert.equal(JSON.stringify(ard).indexOf("x/api"), -1);
    // the live copy also lists the site's public API
    const live = JSON.parse(
      site.getArdCatalog("https://org.github.io/static-site/"),
    );
    const api = live.entries.find(
      (entry) => entry.type.indexOf("openapi") !== -1,
    );
    assert.equal(api.identifier, "urn:air:org.github.io:api:static-site.site");
    assert.equal(
      api.url,
      "https://org.github.io/static-site/x/api/openapi.json?profile=public",
    );
    // relative or non-http addresses get no catalog
    assert.equal(site.getArdCatalog("/static-site/"), "");
    assert.equal(site.getArdCatalog("ftp://example.com/"), "");
  } finally {
    if (!hadIndex) {
      fs.removeSync(path.join(skills, "index.json"));
    }
  }
});

test("a private site has no discovery catalog", async () => {
  const settings = site.manifest.metadata.site.settings;
  site.manifest.metadata.site.settings = Object.assign({}, settings, {
    private: true,
  });
  try {
    assert.equal(site.getArdCatalog("https://org.github.io/static-site/"), "");
  } finally {
    site.manifest.metadata.site.settings = settings;
  }
});

// a theme drawing site-active-title's h1 in its own shadow root, as Lit SSR
// writes it (markers, the title's own elements)
const TITLED_SHADOW =
  '<template shadowroot="open" shadowrootmode="open"><style>:host{display:block}</style>' +
  '<header><site-active-title><!--lit-part abc--><h1><div class="title-wrapper"><haxcms-in-place address="page:title:item-about" defer-hydration><span data-in-place-text>About &amp; us</span></haxcms-in-place></div></h1><!--/lit-part--></site-active-title></header>' +
  "<slot></slot></template>";

test("a drawn theme's page title is copied to light DOM, never shown", async () => {
  await withTheme("clean-one", {}, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async () => TITLED_SHADOW,
    });
    const about = byPath(pages, "about/index.html").html;
    const theme = about.substring(
      about.indexOf("<clean-one"),
      about.indexOf("</clean-one>"),
    );
    const shadowEnd = theme.lastIndexOf("</template>");
    // the theme's light DOM: what comes before its shadow root (and its
    // scripts there) and what comes after it
    const light =
      theme.substring(theme.indexOf(">") + 1, theme.indexOf("<script")) +
      theme.substring(shadowEnd);
    // the drawing is as the renderer gave it: its h1 stays where it is
    assert.ok(
      theme.indexOf(
        '<site-active-title><!--lit-part abc--><h1><div class="title-wrapper">',
      ) !== -1,
    );
    assert.equal(theme.indexOf('<slot name="haxcms-page-title"'), -1);
    // one h1 in light DOM: the title's text, in a slot no theme has
    assert.equal(light.split("<h1").length - 1, 1);
    assert.ok(
      light.indexOf(
        '<h1 slot="haxcms-page-title" data-haxcms-page-title>About &amp; us</h1>',
      ) !== -1,
    );
    // written first in the theme, before its scripts and shadow root: read
    // in order, the page's h1 comes before the headings of its content,
    // and the element right before the content is a script, as it was
    const TITLE = '<h1 slot="haxcms-page-title" data-haxcms-page-title>';
    assert.equal(light.indexOf(TITLE), 0);
    assert.equal(theme.indexOf(">" + TITLE), theme.indexOf(">"));
    assert.equal(
      theme.indexOf("</h1><script data-haxcms-ssr-"),
      theme.indexOf("</h1>"),
    );
    assert.ok(light.indexOf(TITLE) < light.indexOf("We publish things.</p>"));
    // the script that moves it sits where the copy belongs in a browser:
    // right after the page content, before the tool forms
    const place = light.indexOf(PLACE_TAG);
    assert.ok(place > light.indexOf("We publish things.</p>"));
    assert.ok(place < light.indexOf("data-haxcms-agent-tools"));
    assert.equal(light.split(PLACE_TAG).length - 1, 1);
  });
});

// the script written after the page content, run on stand-ins for the theme
// and its children
const PLACE_TAG = '<script data-haxcms-page-title-place nonce="">';
function runPlaceScript(html, { withTitle = true, orphan = false } = {}) {
  const start = html.indexOf(PLACE_TAG);
  assert.notEqual(start, -1);
  const code = html.slice(
    start + PLACE_TAG.length,
    html.indexOf("</script>", start),
  );
  const title = { name: "title" };
  const script = { name: "script" };
  const theme = {
    children: withTitle
      ? [title, { name: "content" }, script, { name: "tools" }]
      : [{ name: "content" }, script, { name: "tools" }],
    asked: [],
    querySelector(selector) {
      this.asked.push(selector);
      return withTitle ? title : null;
    },
  };
  script.parentNode = orphan ? null : theme;
  script.replaceWith = (node) => {
    theme.children = theme.children.filter((child) => child !== node);
    theme.children[theme.children.indexOf(script)] = node;
  };
  script.remove = () => {
    theme.children = theme.children.filter((child) => child !== script);
  };
  vm.runInNewContext(code, { document: { currentScript: script } });
  return { theme, names: theme.children.map((child) => child.name) };
}

test("a browser moves the page title copy after the page content as it reads the page", async () => {
  await withTheme("clean-one", {}, async () => {
    const pages = await renderStaticPages(site, {
      renderShell: async () => TITLED_SHADOW,
    });
    const about = byPath(pages, "about/index.html").html;
    // the content keeps its first and last children: the copy takes the
    // script's place, between the content and the tool forms
    const moved = runPlaceScript(about);
    assert.deepEqual(moved.names, ["content", "title", "tools"]);
    // only the theme's own copy, never an h1 of the page content
    assert.deepEqual(moved.theme.asked, [":scope>h1[data-haxcms-page-title]"]);
    // with no copy to move (the front end already took it) or no parent,
    // the script only removes itself
    assert.deepEqual(runPlaceScript(about, { withTitle: false }).names, [
      "content",
      "tools",
    ]);
    assert.doesNotThrow(() => runPlaceScript(about, { orphan: true }));
    // the script stays ahead of the one that shows the theme, so the theme
    // is never shown with the copy still first
    assert.ok(
      about.indexOf(PLACE_TAG) <
        about.indexOf('<script data-haxcms-ssr-fonts-show nonce="">'),
    );
  });
});

test("a page with no title copy carries no script to move one", async () => {
  await withTheme("clean-one", {}, async () => {
    const own = await renderStaticPages(site, {
      renderShell: async ({ content }) => ({
        shadow: SHADOW,
        content: "<h1>Mine</h1>" + content,
      }),
    });
    const about = byPath(own, "about/index.html").html;
    assert.equal(about.indexOf("data-haxcms-page-title"), -1);
    // the theme opens with its scripts and the page content follows its
    // shadow root, as before
    assert.notEqual(about.indexOf("theme-ready><script data-haxcms-ssr-"), -1);
    assert.notEqual(about.indexOf("</template><h1>Mine</h1>"), -1);
  });
});

test("lightPageTitle copies only a title it can read safely", () => {
  // no site-active-title
  assert.equal(lightPageTitle(SHADOW), "");
  assert.equal(lightPageTitle(null), "");
  // site-active-title inside a nested shadow root
  assert.equal(
    lightPageTitle(
      '<template shadowrootmode="open"><site-header><template shadowrootmode="open"><site-active-title><h1>T</h1></site-active-title></template></site-header></template>',
    ),
    "",
  );
  // an h1 after site-active-title, not inside it
  assert.equal(
    lightPageTitle(
      '<template shadowrootmode="open"><site-active-title></site-active-title><h1>T</h1></template>',
    ),
    "",
  );
  // an empty heading
  assert.equal(
    lightPageTitle(
      '<template shadowrootmode="open"><site-active-title><h1> <!--lit-part--> &nbsp;</h1></site-active-title></template>',
    ),
    "",
  );
  // the text only: tags, nested shadow roots (their styles) and scripts go
  const copied = lightPageTitle(
    '<template shadowrootmode="open"><x-y><template shadowrootmode="open">z</template></x-y>' +
      '<site-active-title><h1 class="a"><haxcms-in-place><template shadowrootmode="open"><style>:host{color:red}</style><slot></slot></template>' +
      "<span>Big   &amp; small</span></haxcms-in-place><script>x</script></h1></site-active-title></template>",
  );
  assert.equal(
    copied,
    '<h1 slot="haxcms-page-title" data-haxcms-page-title>Big &amp; small</h1>',
  );
  // broken markup can't open a tag: a stray < or > is text
  assert.equal(
    lightPageTitle(
      '<template shadowrootmode="open"><site-active-title><h1>a > b <c</h1></site-active-title></template>',
    ),
    '<h1 slot="haxcms-page-title" data-haxcms-page-title>a &gt; b &lt;c</h1>',
  );
});

// the bytes haxcms-php writes for the same site (HAXCMSSiteMetadataTest::
// testGetArdCatalogListsSkillsAndThePublicApi)
test("getArdCatalog writes the same bytes as haxcms-php", () => {
  const { HAXCMSSite } = require("../../src/lib/HAXCMS.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-ard-"));
  try {
    fs.ensureDirSync(path.join(dir, ".well-known", "agent-skills"));
    fs.writeFileSync(
      path.join(dir, ".well-known", "agent-skills", "index.json"),
      JSON.stringify({
        skills: [
          {
            name: "hax-site-structure",
            type: "skill-md",
            description: "Read a HAX site.",
            url: "hax-site-structure/SKILL.md",
          },
          { name: "escape", url: "../../outside.md" },
          { name: "elsewhere", url: "https://example.com/SKILL.md" },
        ],
      }),
    );
    const twin = Object.create(HAXCMSSite.prototype);
    twin.siteDirectory = dir;
    twin.name = "metasite";
    twin.manifest = {
      title: "Meta Test Site",
      metadata: { site: { name: "metasite", settings: { private: false } } },
    };
    assert.equal(
      twin.getArdCatalog("https://meta.example.com/sites/meta/"),
      '{\n    "specVersion": "1.0",\n    "host": {\n        "displayName": "Meta Test Site",\n        "documentationUrl": "https://meta.example.com/sites/meta/llms.txt"\n    },\n    "entries": [\n        {\n            "identifier": "urn:air:meta.example.com:api:sites.meta.site",\n            "displayName": "Meta Test Site site API",\n            "type": "application/vnd.oai.openapi+json",\n            "url": "https://meta.example.com/sites/meta/x/api/openapi.json?profile=public",\n            "description": "Read this site\'s pages, outline and search without logging in.",\n            "representativeQueries": [\n                "What is on Meta Test Site?",\n                "Search the pages of Meta Test Site"\n            ],\n            "tags": [\n                "haxcms",\n                "openapi",\n                "read-only"\n            ],\n            "auth": {\n                "status": "none"\n            }\n        },\n        {\n            "identifier": "urn:air:meta.example.com:skill:sites.meta.hax-site-structure",\n            "displayName": "hax-site-structure",\n            "type": "application/agent-skills+md",\n            "url": "https://meta.example.com/sites/meta/.well-known/agent-skills/hax-site-structure/SKILL.md",\n            "tags": [\n                "haxcms",\n                "agent-skill"\n            ],\n            "description": "Read a HAX site.",\n            "representativeQueries": [\n                "How is a HAXcms site laid out on disk?",\n                "Where is a page\'s content kept in a HAX site?"\n            ]\n        }\n    ]\n}\n',
    );
  } finally {
    fs.removeSync(dir);
  }
});

// agents stop reading llms.txt past 100,000 characters: the page list keeps
// to a budget, dropping summaries, then deeper levels, and says where the
// rest is
test("llms.txt keeps a large site's page list under the budget agents read", async () => {
  const before = site.manifest.items;
  const pageSection = (text) =>
    text.substring(text.indexOf("## Pages"), text.indexOf("## Optional"));
  const make = (count, describe) => {
    const items = [];
    for (let i = 0; i < count; i++) {
      const top = i % 10 === 0;
      items.push({
        id: "big-" + i,
        indent: top ? 0 : 1,
        location: "pages/big-" + i + "/index.html",
        order: i,
        parent: top ? null : "big-" + (i - (i % 10)),
        title: "Page number " + i,
        slug: "page-" + i,
        description: describe
          ? "A summary of page " + i + " ".repeat(1) + "x".repeat(200)
          : "",
        metadata: {},
      });
    }
    return items;
  };
  try {
    // small: everything, with summaries, and no note
    site.manifest.items = make(20, true);
    let text = site.getLLMSTxt("https://org.github.io/static-site/");
    assert.equal(text.indexOf("too large to list"), -1);
    assert.ok(text.indexOf("x".repeat(200)) !== -1);
    // summaries don't fit: every page by title, then the note
    site.manifest.items = make(600, true);
    text = site.getLLMSTxt("https://org.github.io/static-site/");
    assert.ok(Buffer.byteLength(pageSection(text), "utf8") < 80000);
    assert.equal(text.indexOf("x".repeat(200)), -1);
    assert.ok(text.indexOf("[Page number 599]") !== -1);
    assert.ok(
      text.indexOf(
        "- [Every page](https://org.github.io/static-site/llms-full.txt): This site is too large to list in full here",
      ) !== -1,
    );
    // titles don't fit either: the top level only
    site.manifest.items = make(3000, false);
    text = site.getLLMSTxt("https://org.github.io/static-site/");
    assert.ok(Buffer.byteLength(pageSection(text), "utf8") < 80000);
    assert.ok(text.indexOf("[Page number 2990]") !== -1);
    assert.equal(text.indexOf("[Page number 2991]"), -1);
    assert.ok(text.indexOf("too large to list") !== -1);
    assert.ok(Buffer.byteLength(text, "utf8") < 90000);
  } finally {
    site.manifest.items = before;
  }
});

test("a drawn page has its region records stamped into the theme's site-region tags (#3408)", async () => {
  const EntityRegistry = require("../../src/lib/EntityRegistry.js");
  const JosIndexStorage = require("../../src/lib/JosIndexStorage.js");
  const storage = new JosIndexStorage(
    new EntityRegistry(site).getDefinition("region"),
    { site },
  );
  await storage.put({
    id: "call-us",
    title: "Call us",
    order: 1,
    metadata: { region: "footerPrimary", visibility: "everywhere", page: null },
    content: "<p>Call 555-0100</p>",
  });
  await storage.put({
    id: "about-only",
    title: "About only",
    order: 0,
    metadata: {
      region: "footerPrimary",
      visibility: "page",
      page: "item-about",
    },
    content: "<p>About &amp; us footer</p>",
  });
  const shadow =
    '<template shadowrootmode="open"><slot></slot>' +
    '<site-region name="footerPrimary"><template shadowrootmode="open"><slot></slot></template></site-region>' +
    '<site-region name="header"></site-region></template>';
  try {
    await withTheme("clean-one", {}, async () => {
      const pages = await renderStaticPages(site, {
        renderShell: async () => shadow,
      });
      const about = byPath(pages, "about/index.html").html;
      assert.ok(
        about.indexOf(
          '<site-region data-haxcms-ssr name="footerPrimary"><template shadowrootmode="open"><slot></slot></template>' +
            '<div class="site-region-wrapper" part="site-region-wrapper-footerPrimary" data-region-entity="about-only"><p>About &amp; us footer</p></div>' +
            '<div class="site-region-wrapper" part="site-region-wrapper-footerPrimary" data-region-entity="call-us"><p>Call 555-0100</p></div>' +
            "</site-region>",
        ) !== -1,
        "about page: both records, in order",
      );
      // a region with no records is left as the theme drew it
      assert.ok(
        about.indexOf('<site-region name="header"></site-region>') !== -1,
      );
      const team = byPath(pages, "about/team/index.html").html;
      assert.equal(team.indexOf('data-region-entity="about-only"'), -1);
      assert.ok(team.indexOf('data-region-entity="call-us"') !== -1);
    });
  } finally {
    await storage.remove("call-us");
    await storage.remove("about-only");
  }
});

test("a remixed site's pages carry its attribution notice, in footerPrimary or before </body> (#2743)", async () => {
  const fsx = require("fs");
  const pathx = require("path");
  const lineage = require("../../src/lib/lineage.js");
  const file = pathx.join(site.siteDirectory, "_config", "lineage.json");
  const entries = [
    {
      title: "Open <Lab>",
      source: "https://lab.example.edu/",
      author: { name: "Lab", url: "https://example.edu/" },
      license: {
        id: "CC-BY-SA-4.0",
        url: "https://creativecommons.org/licenses/by-sa/4.0/",
      },
      modified: false,
      date: "2026-10-01",
    },
  ];
  const notice = lineage.notice(entries);
  assert.ok(notice.indexOf("Open &lt;Lab&gt;") !== -1);
  const shadow =
    '<template shadowrootmode="open"><slot></slot>' +
    '<site-region name="footerPrimary"><template shadowrootmode="open"><slot></slot></template></site-region></template>';
  try {
    await lineage.save(site, entries);
    await withTheme("clean-one", {}, async () => {
      const drawn = await renderStaticPages(site, {
        renderShell: async () => shadow,
      });
      const about = byPath(drawn, "about/index.html").html;
      assert.ok(
        about.indexOf(notice + "</site-region>") !== -1,
        "last child of footerPrimary",
      );
      assert.equal(about.split("data-haxcms-attribution").length, 2);
    });
    const plain = await renderStaticPages(site, {});
    const page = byPath(plain, "about/index.html").html;
    assert.ok(page.indexOf(notice + "</body>") !== -1, "before </body>");
    assert.equal(page.split("data-haxcms-attribution").length, 2);
  } finally {
    fsx.rmSync(file, { force: true });
  }
  const none = await renderStaticPages(site, {});
  assert.equal(
    byPath(none, "about/index.html").html.indexOf("data-haxcms-attribution"),
    -1,
  );
});

// haxtheweb/issues#3550: the files a static copy ships are its readable
// data; openapi.json says how to read them
test("openapi.json describes the files a static copy ships, and only those", async () => {
  const pages = await renderStaticPages(site);
  const doc = JSON.parse(byPath(pages, OPENAPI_FILE).html);
  assert.equal(doc.openapi, "3.1.0");
  assert.deepEqual(doc.servers, [
    {
      url: "https://org.github.io/static-site",
      description: "The published site",
    },
  ]);
  assert.deepEqual(Object.keys(doc.paths), [
    "/site.json",
    "/{slug}.md",
    "/llms.txt",
    "/llms-full.txt",
    "/lunrSearchIndex.json",
  ]);
  const ids = [];
  for (const route of Object.keys(doc.paths)) {
    // files are read, never written
    assert.deepEqual(Object.keys(doc.paths[route]), ["get"]);
    const get = doc.paths[route].get;
    ids.push(get.operationId);
    assert.deepEqual(get.security, []);
    assert.ok(get.responses["200"]);
    // a missing file is the host's own page, said as it is
    assert.deepEqual(Object.keys(get.responses["404"].content), ["text/html"]);
  }
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(JSON.stringify(doc).indexOf("x/api"), -1);
  // every $ref resolves
  const refs = JSON.stringify(doc).match(/#\/components\/schemas\/\w+/g);
  for (const ref of refs) {
    assert.ok(doc.components.schemas[ref.split("/").pop()], ref);
  }
  // the outline it describes is the one the site has
  const outline = doc.components.schemas.SiteOutline;
  for (const key of outline.required) {
    assert.ok(key in site.manifest, key);
  }
  // each page that has a markdown copy is at the described address
  const about = pages.find((page) => page.path === "about.md");
  if (about) {
    assert.ok(doc.paths["/{slug}.md"]);
  }
  // the API catalog names it and the guide, with absolute addresses
  const catalog = JSON.parse(byPath(pages, ".well-known/api-catalog").html);
  assert.deepEqual(catalog, {
    linkset: [
      {
        anchor: "https://org.github.io/static-site/",
        "service-desc": [
          {
            href: "https://org.github.io/static-site/openapi.json",
            type: "application/vnd.oai.openapi+json",
            title: "The files an agent can read on this site",
          },
        ],
        "service-doc": [
          {
            href: "https://org.github.io/static-site/llms.txt",
            type: "text/plain",
          },
        ],
      },
    ],
  });
  // every page links it from its head
  for (const page of pages.filter((p) => p.path.endsWith("index.html"))) {
    assert.ok(
      page.html.indexOf(
        '<link rel="service-desc" type="application/vnd.oai.openapi+json" href="/static-site/openapi.json" />',
      ) !== -1,
      page.path,
    );
  }
});

test("without an address openapi.json is relative and there is no API catalog", async () => {
  const before = site.manifest.metadata.site.domain;
  site.manifest.metadata.site.domain = "";
  try {
    const pages = await renderStaticPages(site);
    const doc = JSON.parse(byPath(pages, OPENAPI_FILE).html);
    assert.equal(doc.servers[0].url, ".");
    assert.equal(byPath(pages, ".well-known/api-catalog"), undefined);
    assert.ok(
      byPath(pages, "index.html").html.indexOf(
        'rel="service-desc" type="application/vnd.oai.openapi+json" href="./openapi.json"',
      ) !== -1,
    );
  } finally {
    site.manifest.metadata.site.domain = before;
  }
});

test("a site's own openapi.json is never replaced, and nothing points at one", async () => {
  const own = path.join(site.siteDirectory, OPENAPI_FILE);
  fs.writeFileSync(own, '{"openapi":"3.1.0"}\n');
  try {
    const pages = await renderStaticPages(site);
    assert.equal(byPath(pages, OPENAPI_FILE), undefined);
    assert.equal(byPath(pages, ".well-known/api-catalog"), undefined);
    assert.equal(
      byPath(pages, "index.html").html.indexOf('rel="service-desc"'),
      -1,
    );
    assert.equal(byPath(pages, "llms.txt").html.indexOf("openapi.json"), -1);
    const ard = byPath(pages, ".well-known/ard.json");
    if (ard) {
      assert.equal(ard.html.indexOf("openapi"), -1);
    }
  } finally {
    fs.removeSync(own);
  }
});

// haxtheweb/issues#3550: site-region asks for the region index on every page
test("a site with no region records gets an empty region index", async () => {
  // tests above save region records
  fs.removeSync(path.join(site.siteDirectory, "_config", "entities"));
  // published at a domain, in a subfolder, or with no known address
  for (const options of [
    {},
    { domain: "https://static.example.com/" },
    { domain: "https://org.github.io/other-folder/" },
  ]) {
    const index = byPath(
      await renderStaticPages(site, options),
      REGION_INDEX_FILE,
    );
    assert.ok(index, "the index is returned");
    assert.deepEqual(JSON.parse(index.html), { items: [] });
  }
  const domain = site.manifest.metadata.site.domain;
  site.manifest.metadata.site.domain = "";
  try {
    assert.ok(byPath(await renderStaticPages(site), REGION_INDEX_FILE));
  } finally {
    site.manifest.metadata.site.domain = domain;
  }
  // it is only in the copy: the site itself is left as it is
  assert.equal(
    fs.existsSync(path.join(site.siteDirectory, REGION_INDEX_FILE)),
    false,
  );
});

test("a site's own region index is never replaced", async () => {
  const own = path.join(site.siteDirectory, REGION_INDEX_FILE);
  fs.outputFileSync(own, '{"items":[{"id":"footer"}]}');
  try {
    assert.equal(
      byPath(await renderStaticPages(site), REGION_INDEX_FILE),
      undefined,
    );
  } finally {
    fs.removeSync(path.join(site.siteDirectory, "_config", "entities"));
  }
});

test("a private site has no openapi.json or API catalog", () => {
  const settings = site.manifest.metadata.site.settings;
  site.manifest.metadata.site.settings = Object.assign({}, settings, {
    private: true,
  });
  try {
    assert.equal(site.getStaticOpenApi("https://example.com/"), "");
    assert.equal(site.getStaticApiCatalog("https://example.com/"), "");
  } finally {
    site.manifest.metadata.site.settings = settings;
  }
  assert.equal(site.getStaticApiCatalog("/relative/"), "");
});

test("getStaticOpenApi and getStaticApiCatalog write the same bytes as haxcms-php", () => {
  const crypto = require("node:crypto");
  const { HAXCMSSite } = require("../../src/lib/HAXCMS.js");
  const twin = Object.create(HAXCMSSite.prototype);
  twin.name = "metasite";
  twin.manifest = {
    title: "Meta Test Site",
    metadata: { site: { name: "metasite", settings: { private: false } } },
  };
  const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");
  // the same two numbers are in haxcms-php's HAXCMSSiteMetadataTest
  assert.equal(
    hash(twin.getStaticOpenApi("https://meta.example.com/sites/meta/")),
    "fb2364b3d23db33a0e1bb10b380f76c4c7154503be5b7e01cfeb4a4c96935fa5",
  );
  assert.equal(
    hash(twin.getStaticApiCatalog("https://meta.example.com/sites/meta/")),
    "a10eec8cc2627ff1edf92ca8fe82258ba4343cabccf82a609e26fc35d63d98ee",
  );
});

// one element drawn many times carries its stylesheet in every copy
function drawnCopies(tag, count, bytes) {
  let out = "";
  for (let i = 0; i < count; i++) {
    out +=
      "<" +
      tag +
      ' n="' +
      i +
      '"><template shadowrootmode="open"><style>' +
      "a".repeat(bytes) +
      "</style><slot></slot></template>copy " +
      i +
      "</" +
      tag +
      ">";
  }
  return out;
}

test("capDrawnWeight leaves a page within the cap as it is", () => {
  const page = "<body>" + drawnCopies("x-card", 40, 100) + "</body>";
  assert.equal(capDrawnWeight(page, MAX_PAGE_BYTES), page);
  assert.equal(capDrawnWeight(page, 0), page);
  assert.equal(capDrawnWeight(null, 10), null);
  assert.equal(MAX_PAGE_BYTES, 768 * 1024);
});

test("capDrawnWeight keeps the first copies of a repeated element drawn", () => {
  const theme =
    '<x-theme data-haxcms-ssr="item-1"><template shadowrootmode="open"><style>' +
    "t".repeat(20000) +
    "</style><slot></slot></template>";
  const once =
    '<x-once><template shadowrootmode="open"><b>once</b></template></x-once>';
  const page =
    "<body>" +
    theme +
    once +
    drawnCopies("x-card", 40, 5000) +
    "</x-theme></body>";
  const capped = capDrawnWeight(page, 120000);
  assert.ok(Buffer.byteLength(capped) <= 120000);
  // 16 copies fit: those stay drawn, the rest keep tag, attributes and text
  assert.equal(capped.split("<style>" + "a".repeat(5000)).length - 1, 16);
  for (let i = 0; i < 40; i++) {
    assert.ok(capped.indexOf('<x-card n="' + i + '">') !== -1);
    assert.ok(capped.indexOf("copy " + i + "</x-card>") !== -1);
  }
  assert.ok(capped.indexOf('<x-card n="16">copy 16</x-card>') !== -1);
  // the theme's own root and an element drawn once are untouched
  assert.ok(capped.indexOf(theme) !== -1);
  assert.ok(capped.indexOf(once) !== -1);
  // a tighter cap keeps fewer
  const tight = capDrawnWeight(page, 60000);
  assert.ok(Buffer.byteLength(tight) <= 60000);
  assert.equal(tight.split("<style>" + "a".repeat(5000)).length - 1, 4);
  assert.ok(tight.indexOf(once) !== -1);
});

test("capDrawnWeight takes the largest roots when one copy of each is still too much", () => {
  const big =
    '<x-big><template shadowrootmode="open"><style>' +
    "b".repeat(50000) +
    '</style><x-inner><template shadowrootmode="open">in</template></x-inner></template>big</x-big>';
  const small =
    '<x-small><template shadowrootmode="open"><i>s</i></template>small</x-small>';
  const theme =
    '<x-theme data-haxcms-ssr="item-1"><template shadowrootmode="open"><style>' +
    "t".repeat(70000) +
    "</style></template>";
  const page = "<body>" + theme + big + small + "</x-theme></body>";
  const capped = capDrawnWeight(page, 80000);
  assert.ok(capped.indexOf("<x-big>big</x-big>") !== -1);
  assert.ok(capped.indexOf(small) !== -1);
  // the theme's root is never taken, even when the page can't fit without it
  const stuck = capDrawnWeight(page, 65536);
  assert.ok(stuck.indexOf(theme) !== -1);
  assert.ok(stuck.indexOf("<x-small>small</x-small>") !== -1);
  // templates that are not shadow roots, or not first in their element, stay
  const plain =
    "<body><x-a><template><p>" +
    "p".repeat(70000) +
    '</p></template></x-a><x-b>text<template shadowrootmode="open">' +
    "q".repeat(70000) +
    "</template></x-b></body>";
  assert.equal(capDrawnWeight(plain, 65536), plain);
});

test("a drawn page over the cap is written within it; text and theme stay", async () => {
  await withTheme("clean-one", {}, async () => {
    // each copy's sheet is its own, so there is nothing to share
    const heavy = Array.from({ length: 60 }, (_, i) =>
      drawnCopies("x-card", 1, 4000)
        .replace("a".repeat(4000), "a".repeat(4000) + "/*" + i + "*/")
        .replace("copy 0<", "copy " + i + "<"),
    ).join("");
    const draw = {
      renderShell: async ({ content }) => ({
        shadow: SHADOW,
        content: content + heavy,
      }),
    };
    const full = byPath(
      await renderStaticPages(site, Object.assign({ maxPageBytes: 0 }, draw)),
      "about/index.html",
    ).html;
    assert.equal(full.split("<style>" + "a".repeat(4000)).length - 1, 60);
    const cap = Math.max(65536, Buffer.byteLength(full) - 100000);
    const capped = byPath(
      await renderStaticPages(site, Object.assign({ maxPageBytes: cap }, draw)),
      "about/index.html",
    ).html;
    assert.ok(Buffer.byteLength(capped) <= cap);
    assert.ok(capped.split("<style>" + "a".repeat(4000)).length - 1 < 60);
    assert.ok(capped.indexOf("copy 59</x-card>") !== -1);
    assert.ok(capped.indexOf(DRAWN) !== -1);
    assert.ok(capped.indexOf("We publish things.</p>") !== -1);
    // the default cap leaves this page alone
    const usual = byPath(
      await renderStaticPages(site, draw),
      "about/index.html",
    ).html;
    assert.equal(usual, full);
  });
});

test("a repeated element's styles are written once in a drawn page (#3560)", async () => {
  await withTheme("clean-one", {}, async () => {
    const css = "a".repeat(20000);
    const draw = {
      renderShell: async ({ content }) => ({
        shadow: SHADOW,
        content: content + drawnCopies("x-card", 60, 20000),
      }),
    };
    const pages = await renderStaticPages(site, draw);
    const about = byPath(pages, "about/index.html").html;
    // 1.2 MB of sheets before; every copy is still drawn, under the cap
    assert.ok(Buffer.byteLength(about) <= MAX_PAGE_BYTES);
    assert.equal(about.split(css).length - 1, 1);
    assert.equal(
      about.split('<template shadowrootmode="open"><haxcms-ssr-style').length -
        1,
      60,
    );
    // the file later copies link with JavaScript off is in the output
    const href = /<noscript><link rel="stylesheet" href="([^"]+)">/.exec(
      about,
    )[1];
    assert.match(
      href,
      /^\/static-site\/files\/haxcms-managed\/ssr\/[0-9a-f]{16}\.css$/,
    );
    const file = href.substring("/static-site/".length);
    assert.equal(byPath(pages, file).html, css);
    assert.equal(pages.filter((page) => page.path === file).length, 1);
    // the script that puts the styles in comes before the body
    assert.ok(
      about.indexOf("<script data-haxcms-ssr-style>") <
        about.indexOf("</head>"),
    );
  });
});

test("without an address the shared styles are linked from each page's own folder (#3560)", async () => {
  await withTheme("clean-one", {}, async () => {
    const known = site.manifest.metadata.site.domain;
    site.manifest.metadata.site.domain = "";
    try {
      const pages = await renderStaticPages(site, {
        renderShell: async ({ content }) => ({
          shadow: SHADOW,
          content: content + drawnCopies("x-card", 3, 5000),
        }),
      });
      const linked = (file) =>
        /rel="stylesheet" href="([^"]*)files\/haxcms-managed\/ssr\//.exec(
          byPath(pages, file).html,
        )[1];
      assert.equal(linked("index.html"), "./");
      assert.equal(linked("about.html"), "./");
      assert.equal(linked("about/index.html"), "../");
      assert.equal(linked("about/team/index.html"), "../../");
      for (const page of pages) {
        assert.equal(String(page.html).indexOf("{haxcms-ssr-styles}"), -1);
      }
    } finally {
      site.manifest.metadata.site.domain = known;
    }
  });
});

test("a page still over the cap once shared is cut back, never the copy others need (#3560)", () => {
  const card = (i) =>
    '<x-card n="' +
    i +
    '"><template shadowrootmode="open"><style>' +
    "a".repeat(3000) +
    "</style><p>" +
    String(i).repeat(3000).substring(0, 3000) +
    "</p></template>copy " +
    i +
    "</x-card>";
  let body = "";
  for (let i = 0; i < 60; i++) {
    body += card(i);
  }
  const page = "<html><head></head><body>" + body + "</body></html>";
  const { html } = lightDrawnPage(page, 100000, "/");
  assert.ok(Buffer.byteLength(html) <= 100000);
  assert.equal(html.split("<style>").length - 1, 1);
  assert.ok(
    html.indexOf("<style>") < html.indexOf('<noscript><link rel="style'),
  );
  for (let i = 0; i < 60; i++) {
    assert.ok(html.indexOf("copy " + i + "</x-card>") !== -1);
  }
  // no cap: every copy stays drawn
  const all = lightDrawnPage(page, 0, "/").html;
  assert.equal(all.split("<template shadowrootmode").length - 1, 60);
});

test("a drawn theme whose h1 can't be copied gets the page title as light DOM", async () => {
  await withTheme("clean-one", {}, async () => {
    // SHADOW draws no site-active-title in its own root
    const pages = await renderStaticPages(site, {
      renderShell: async () => SHADOW,
    });
    const about = byPath(pages, "about/index.html").html;
    const light = about.substring(
      about.indexOf("<clean-one"),
      about.indexOf("</clean-one>"),
    );
    assert.equal(light.split("<h1").length - 1, 1);
    assert.ok(
      /<h1 slot="haxcms-page-title" data-haxcms-page-title>[^<]+<\/h1>/.test(
        light,
      ),
    );
    // before the page content, with the script that moves it after it
    assert.ok(
      light.indexOf("data-haxcms-page-title>") <
        light.indexOf("We publish things.</p>"),
    );
    assert.ok(
      light.indexOf("We publish things.</p>") < light.indexOf(PLACE_TAG),
    );
    // a page whose content has its own h1 gets no second one
    const own = await renderStaticPages(site, {
      renderShell: async ({ content }) => ({
        shadow: SHADOW,
        content: "<h1>Mine</h1>" + content,
      }),
    });
    const aboutOwn = byPath(own, "about/index.html").html;
    assert.equal(aboutOwn.indexOf("data-haxcms-page-title"), -1);
  });
});

// haxtheweb/issues#3550: the site's keywords and the MCP servers it lists
const siteDiscovery = require("../../src/lib/siteDiscovery.js");

test("normalizeKeywords keeps plain, short, distinct keywords in order", () => {
  assert.deepEqual(
    siteDiscovery.normalizeKeywords(
      "HAX, web  components\nOER,hax,, <script>x</script>,{a}",
    ),
    ["HAX", "web components", "OER", "scriptx/script", "a"],
  );
  assert.deepEqual(siteDiscovery.normalizeKeywords(["A", 3, null, "b", "a"]), [
    "A",
    "b",
  ]);
  // counted in characters, at most 12 of them
  assert.deepEqual(siteDiscovery.normalizeKeywords(["é".repeat(64)]), [
    "é".repeat(64),
  ]);
  assert.deepEqual(siteDiscovery.normalizeKeywords(["é".repeat(65)]), []);
  const many = Array.from({ length: 20 }, (_, i) => "k" + i);
  assert.equal(siteDiscovery.normalizeKeywords(many).length, 12);
  assert.deepEqual(siteDiscovery.normalizeKeywords(null), []);
  assert.deepEqual(siteDiscovery.normalizeKeywords({}), []);
});

test("normalizeMcpServers keeps https URLs only, at most four", () => {
  assert.deepEqual(
    siteDiscovery.normalizeMcpServers([
      "https://mcp.hax.cloud/mcp",
      "http://plain.example/mcp",
      "https://user:pw@example.com/mcp",
      "javascript:alert(1)",
      "https://a.example/mcp",
      "https://b.example/mcp",
      "https://c.example/mcp",
      "https://d.example/mcp",
    ]),
    [
      "https://mcp.hax.cloud/mcp",
      "https://a.example/mcp",
      "https://b.example/mcp",
      "https://c.example/mcp",
    ],
  );
  assert.equal(
    siteDiscovery.serverCardPath(0),
    ".well-known/mcp/server-card.json",
  );
  assert.equal(
    siteDiscovery.serverCardPath(2),
    ".well-known/mcp/server-card-3.json",
  );
  const card = siteDiscovery.serverCard("https://mcp.hax.cloud/mcp", "Lab");
  assert.equal(card.name, "cloud.hax.mcp/mcp");
  assert.deepEqual(card.remotes, [
    { type: "streamable-http", url: "https://mcp.hax.cloud/mcp" },
  ]);
  assert.equal(siteDiscovery.isWrittenCard(card), true);
  assert.equal(
    siteDiscovery.isWrittenCard(Object.assign({}, card, { description: "x" })),
    false,
  );
});

async function withDiscovery(values, run) {
  const meta = site.manifest.metadata.site;
  const before = { keywords: meta.keywords, mcp: meta.mcp };
  Object.assign(meta, values);
  try {
    await run();
  } finally {
    for (const key of Object.keys(values)) {
      if (before[key] === undefined) {
        delete meta[key];
      } else {
        meta[key] = before[key];
      }
    }
  }
}

test("keywords go in the head, the WebSite's keywords and the Organization's knowsAbout", async () => {
  await withDiscovery(
    { keywords: ["HAX", "web components", 'a "quoted" <one>'] },
    async () => {
      const pages = await renderStaticPages(site);
      const home = byPath(pages, "index.html").html;
      assert.ok(
        home.indexOf(
          '<meta name="keywords" content="HAX, web components, a quoted one" />',
        ) !== -1,
      );
      const ld = JSON.parse(
        /<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/.exec(
          home,
        )[1],
      );
      const graph = ld["@graph"];
      const webSite = graph.find((node) => node["@type"] === "WebSite");
      const org = graph.find((node) => node["@type"] === "Organization");
      assert.equal(webSite.keywords, "HAX, web components, a quoted one");
      assert.deepEqual(org.knowsAbout, [
        "HAX",
        "web components",
        "a quoted one",
      ]);
    },
  );
  // none set: no tag and no properties
  const plain = byPath(await renderStaticPages(site), "index.html").html;
  assert.equal(plain.indexOf('name="keywords"'), -1);
  assert.equal(plain.indexOf('"knowsAbout"'), -1);
});

test("a site that lists an MCP server gets its card, an ard.json entry and an llms.txt line", async () => {
  await withDiscovery({ mcp: ["https://mcp.hax.cloud/mcp"] }, async () => {
    const pages = await renderStaticPages(site);
    const card = JSON.parse(
      byPath(pages, ".well-known/mcp/server-card.json").html,
    );
    assert.equal(card.name, "cloud.hax.mcp/mcp");
    assert.equal(card.remotes[0].url, "https://mcp.hax.cloud/mcp");
    const ard = JSON.parse(byPath(pages, ".well-known/ard.json").html);
    const entry = ard.entries.find(
      (e) => e.type === "application/mcp-server-card+json",
    );
    assert.equal(
      entry.identifier,
      "urn:air:org.github.io:mcp:static-site.mcp.hax.cloud",
    );
    assert.equal(
      entry.url,
      "https://org.github.io/static-site/.well-known/mcp/server-card.json",
    );
    const llms = byPath(pages, "llms.txt").html;
    assert.ok(
      llms.indexOf(
        "## MCP servers\n- [mcp.hax.cloud](https://mcp.hax.cloud/mcp): ",
      ) !== -1,
    );
    // the live copies list it too
    assert.ok(site.getLLMSTxt("").indexOf("## MCP servers") !== -1);
  });
  // not listed: nothing about MCP anywhere
  const pages = await renderStaticPages(site);
  assert.equal(byPath(pages, ".well-known/mcp/server-card.json"), undefined);
  assert.equal(byPath(pages, "llms.txt").html.indexOf("MCP servers"), -1);
  assert.equal(
    byPath(pages, ".well-known/ard.json").html.indexOf("mcp-server-card"),
    -1,
  );
});

test("server cards: written and cleared on rebuild; a site's own card is never touched", async () => {
  const folder = path.join(site.siteDirectory, ".well-known", "mcp");
  await withDiscovery(
    { mcp: ["https://mcp.hax.cloud/mcp", "https://b.example/mcp"] },
    async () => {
      site.writeMcpServerCards();
      assert.ok(fs.existsSync(path.join(folder, "server-card.json")));
      assert.ok(fs.existsSync(path.join(folder, "server-card-2.json")));
    },
  );
  await withDiscovery({ mcp: ["https://mcp.hax.cloud/mcp"] }, async () => {
    site.writeMcpServerCards();
    assert.ok(fs.existsSync(path.join(folder, "server-card.json")));
    assert.equal(fs.existsSync(path.join(folder, "server-card-2.json")), false);
  });
  // the site's own card stays, listed or not, and the build leaves it alone
  fs.writeFileSync(path.join(folder, "server-card.json"), '{"name":"mine"}');
  try {
    await withDiscovery({ mcp: ["https://mcp.hax.cloud/mcp"] }, async () => {
      site.writeMcpServerCards();
      assert.equal(
        fs.readFileSync(path.join(folder, "server-card.json"), "utf8"),
        '{"name":"mine"}',
      );
      const pages = await renderStaticPages(site);
      assert.equal(
        byPath(pages, ".well-known/mcp/server-card.json"),
        undefined,
      );
    });
    site.writeMcpServerCards();
    assert.ok(fs.existsSync(path.join(folder, "server-card.json")));
  } finally {
    fs.removeSync(folder);
  }
});

test("server cards and an ard.json with an MCP server write the same bytes as haxcms-php", () => {
  const crypto = require("node:crypto");
  const { HAXCMSSite } = require("../../src/lib/HAXCMS.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-mcp-"));
  try {
    const twin = Object.create(HAXCMSSite.prototype);
    twin.siteDirectory = dir;
    twin.name = "metasite";
    twin.manifest = {
      title: "Meta Test Site",
      metadata: {
        site: {
          name: "metasite",
          settings: { private: false },
          mcp: ["https://mcp.hax.cloud/mcp", "https://b.example/mcp"],
        },
      },
    };
    const hash = (text) =>
      crypto.createHash("sha256").update(text).digest("hex");
    const cards = twin.getMcpServerCards();
    assert.deepEqual(
      cards.map((card) => card.path),
      [
        ".well-known/mcp/server-card.json",
        ".well-known/mcp/server-card-2.json",
      ],
    );
    // the same numbers are in haxcms-php's HAXCMSSiteMetadataTest
    assert.equal(
      hash(cards[0].text + cards[1].text),
      "5beb85ec99dbfe54fd0a332ad2361539c624832fb14a23ed89b9543e167e9341",
    );
    assert.equal(
      hash(twin.getArdCatalog("https://meta.example.com/sites/meta/")),
      "b590e48694b4822d0d0bcabc08940084461643048ec03ff3c5800b580c93bfe1",
    );
  } finally {
    fs.removeSync(dir);
  }
});

// ---------------------------------------------------------------------------
// old page addresses (haxtheweb/issues#3580)
// ---------------------------------------------------------------------------
// the files, without what every render writes anew: times, and the id the
// search page gets
function comparable(pages) {
  return pages.map((page) => ({
    path: page.path,
    html: String(page.html)
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|\+00:00)/g, "")
      .replace(/"identifier":"item-[0-9a-f-]{36}"/g, ""),
  }));
}

function withRedirects(t, redirects) {
  const file = path.join(site.siteDirectory, "_config/settings/redirects.json");
  fs.outputJsonSync(file, { redirects });
  t.after(() => fs.removeSync(file));
}

test("a site with no redirects gets nothing for them", async () => {
  const pages = await renderStaticPages(site);
  assert.equal(pages.filter((p) => p.redirect).length, 0);
  assert.equal(byPath(pages, "_redirects"), undefined);
  assert.equal(byPath(pages, "_config/settings/redirects.json"), undefined);
});

test("an old address is a page that sends visitors on, and a rule for hosts that read one", async (t) => {
  const markdown = path.join(site.siteDirectory, "pages/item-about/index.md");
  fs.writeFileSync(markdown, "We publish things.\n");
  t.after(() => fs.removeSync(markdown));
  const plain = await renderStaticPages(site);
  withRedirects(t, [
    { from: "who/we are", item: "item-about", source: "auto" },
    { from: "import/page.html", item: "item-team", source: "import" },
    { from: "apply", url: "https://example.org/apply?a=1&b", source: "manual" },
  ]);
  const pages = await renderStaticPages(site);
  // everything else is as it was
  assert.deepEqual(comparable(pages.slice(0, plain.length)), comparable(plain));
  assert.deepEqual(
    pages.slice(plain.length).map((p) => p.path),
    [
      "who/we are/index.html",
      "who/we are.html",
      "import/page.html",
      "apply/index.html",
      "apply.html",
      "_redirects",
      "_config/settings/redirects.json",
    ],
  );
  const html = byPath(pages, "who/we are/index.html").html;
  assert.match(html, /url=\/static-site\/about"/);
  assert.match(html, /<a href="\/static-site\/about">About &amp; us<\/a>/);
  assert.match(
    html,
    /<link rel="canonical" href="https:\/\/org\.github\.io\/static-site\/about">/,
  );
  assert.match(html, /<meta name="robots" content="noindex">/);
  const away = byPath(pages, "apply.html").html;
  assert.match(away, /url=https:\/\/example\.org\/apply\?a=1&amp;b"/);
  assert.doesNotMatch(away, /<script|canonical/);
  const rules = byPath(pages, "_redirects").html.trim().split("\n");
  assert.ok(
    rules.includes("/static-site/who/we%20are /static-site/about 301!"),
  );
  assert.ok(
    rules.includes("/static-site/apply https://example.org/apply?a=1&b 301!"),
  );
  // an alternate file's old address too, but there is none for a .html one
  assert.ok(
    rules.includes("/static-site/who/we%20are.md /static-site/about.md 301!"),
  );
  assert.equal(rules.filter((r) => r.includes("page.html")).length, 1);
  // nothing that lists the site's pages names an old address
  for (const listing of ["llms.txt", "openapi.json"]) {
    assert.doesNotMatch(byPath(pages, listing).html, /we.are/);
  }
});

test("without a known address the way is relative to each file", async (t) => {
  withRedirects(t, [{ from: "a/old", item: "item-team", source: "auto" }]);
  const domain = site.manifest.metadata.site.domain;
  t.after(() => {
    site.manifest.metadata.site.domain = domain;
  });
  site.manifest.metadata.site.domain = "";
  const pages = await renderStaticPages(site);
  assert.match(
    byPath(pages, "a/old/index.html").html,
    /href="\.\.\/\.\.\/about\/team"/,
  );
  assert.match(byPath(pages, "a/old.html").html, /href="\.\.\/about\/team"/);
  assert.doesNotMatch(byPath(pages, "a/old.html").html, /canonical/);
});

test("a redirect never lands on a page or site file, and never names a page visitors can't see", async (t) => {
  const plain = await renderStaticPages(site);
  withRedirects(t, [
    { from: "was-draft", item: "item-draft", source: "auto" },
    { from: "was-gone", item: "item-none", source: "auto" },
    // in the site, but not in the output (its address is the files folder)
    { from: "was-files", item: "item-files", source: "auto" },
    // a page has it now, exactly or on a host that ignores case
    { from: "about", item: "item-team", source: "auto" },
    { from: "About", item: "item-team", source: "auto" },
    // the page's own alternate file, and a folder the site has
    { from: "about.md", item: "item-team", source: "manual" },
    { from: "pages/old", item: "item-team", source: "manual" },
  ]);
  const pages = await renderStaticPages(site);
  assert.equal(new Set(pages.map((p) => p.path)).size, pages.length);
  assert.deepEqual(comparable(pages.slice(0, plain.length)), comparable(plain));
  const redirectPages = pages.filter((p) => p.redirect).map((p) => p.path);
  for (const file of redirectPages) {
    assert.doesNotMatch(file, /was-|^pages\/|^about\/|^About|^about\.md$/);
  }
  assert.deepEqual(
    JSON.parse(
      byPath(pages, "_config/settings/redirects.json").html,
    ).redirects.map((r) => r.from),
    ["about", "About", "about.md", "pages/old"],
  );
});

// what a visitor's browser does on a host with only the files: follow the
// refresh in the page at the old address, by either name a host gives it
for (const [place, domain, base] of [
  ["a vanity domain", "https://vanity.example.edu", "/"],
  ["a sub-folder", "https://org.github.io/static-site", "/static-site/"],
  ["a domain that isn't known", "", "/"],
  ["a sub-folder that isn't known", "", "/any/where/"],
]) {
  test(`on ${place}, an old address leads to a page that is there`, async (t) => {
    withRedirects(t, [
      { from: "who/we-were", item: "item-about", source: "auto" },
      { from: "2019/team.html", item: "item-team", source: "import" },
    ]);
    const saved = site.manifest.metadata.site.domain;
    site.manifest.metadata.site.domain = domain;
    t.after(() => {
      site.manifest.metadata.site.domain = saved;
    });
    const files = new Map(
      (await renderStaticPages(site)).map((p) => [base + p.path, p.html]),
    );
    for (const [address, file, page] of [
      ["who/we-were/", "who/we-were/index.html", "about"],
      ["who/we-were", "who/we-were.html", "about"],
      ["2019/team.html", "2019/team.html", "about/team"],
    ]) {
      const html = files.get(base + file);
      const [, to] = /http-equiv="refresh" content="0; url=([^"]+)"/.exec(html);
      const target = new URL(to, "https://a.test" + base + address).pathname;
      assert.equal(target, base + page, address);
      assert.ok(files.has(target + "/index.html"), target);
      assert.ok(html.includes(`<a href="${to}">`), "without a refresh too");
    }
    if (domain !== "") {
      const rules = files.get(base + "_redirects").split("\n");
      assert.ok(rules.includes(`${base}who/we-were ${base}about 301!`));
    }
  });
}
