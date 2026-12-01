"use strict";

// The dashboard page lists every module app-hax loads before its first paint
// (read from wc-registry-graph.json) so the browser fetches them in parallel
// instead of one import level at a time, and puts its connection settings in
// the page instead of loading them with a second request. haxcms-php does the
// same in index.php.
//
// Constraints honored: CommonJS (.cjs), require(), NO optional chaining,
// node:test + node:assert/strict.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  MODULEPRELOAD_START,
  MODULEPRELOAD_END,
  DASHBOARD_PRELOAD_ENTRIES,
  DASHBOARD_PRELOAD_FALLBACK,
  isSafeModulePath,
  buildDashboardModulepreloadPaths,
  renderDashboardModulepreload,
  replaceDashboardModulepreload,
  inlineDashboardConnectionSettings,
} = require("../../src/lib/dashboardIndex.js");

const PUBLIC_DIR = path.join(__dirname, "..", "..", "src", "public");
const PAGE_PATH = path.join(PUBLIC_DIR, "index.html");
const GRAPH_PATH = path.join(PUBLIC_DIR, "wc-registry-graph.json");

function shippedPage() {
  return fs.readFileSync(PAGE_PATH, "utf8");
}

function shippedGraph() {
  return JSON.parse(fs.readFileSync(GRAPH_PATH, "utf8"));
}

test("the shipped page marks its preload block once, with the fallback list in it", () => {
  const page = shippedPage();
  assert.equal(page.split(MODULEPRELOAD_START).length - 1, 1);
  assert.equal(page.split(MODULEPRELOAD_END).length - 1, 1);
  const block = page.substring(
    page.indexOf(MODULEPRELOAD_START),
    page.indexOf(MODULEPRELOAD_END),
  );
  for (const modulePath of DASHBOARD_PRELOAD_FALLBACK) {
    assert.ok(
      block.indexOf("./build/es6/node_modules/" + modulePath + '"') !== -1,
      modulePath + " is in the page's own list",
    );
  }
});

test("the shipped page does not preload a module as a classic script", () => {
  // a preload as=script for a module URL is a second request the module
  // loader never reuses
  const page = shippedPage();
  const scriptPreloads = page.match(
    /<link rel="preload"[^>]*as="script"[^>]*>/g,
  );
  assert.equal(scriptPreloads, null);
});

test("with the shipped graph every module app-hax imports is listed", () => {
  const graph = shippedGraph();
  const paths = buildDashboardModulepreloadPaths(graph);
  for (const entry of DASHBOARD_PRELOAD_ENTRIES) {
    assert.ok(paths.indexOf(entry) !== -1, entry + " is listed");
  }
  // the list is closed under the graph's imports: walking any listed module
  // finds nothing that is not listed
  const listed = new Set(paths);
  for (const modulePath of paths) {
    const idx = graph.paths.indexOf(modulePath);
    if (idx === -1) {
      continue;
    }
    for (const importIdx of graph.adj[String(idx)] || []) {
      assert.ok(
        listed.has(graph.paths[importIdx]),
        graph.paths[importIdx] + " (imported by " + modulePath + ")",
      );
    }
  }
  // the shared core the first paint cannot happen without
  for (const core of [
    "lit/index.js",
    "mobx/dist/mobx.esm.js",
    "@haxtheweb/d-d-d/d-d-d.js",
    "@haxtheweb/app-hax/lib/v2/AppHaxStore.js",
  ]) {
    assert.ok(listed.has(core), core + " is listed");
  }
  assert.ok(paths.length > DASHBOARD_PRELOAD_FALLBACK.length);
  assert.equal(new Set(paths).size, paths.length, "no module twice");
  assert.equal(paths[0], DASHBOARD_PRELOAD_ENTRIES[0], "app-hax first");
});

test("without a usable graph the page's own list is used", () => {
  assert.deepEqual(
    buildDashboardModulepreloadPaths(null),
    DASHBOARD_PRELOAD_FALLBACK,
  );
  assert.deepEqual(
    buildDashboardModulepreloadPaths({}),
    DASHBOARD_PRELOAD_FALLBACK,
  );
  assert.deepEqual(
    buildDashboardModulepreloadPaths({ paths: "x", adj: {} }),
    DASHBOARD_PRELOAD_FALLBACK,
  );
  // a graph that does not know app-hax
  assert.deepEqual(
    buildDashboardModulepreloadPaths({
      paths: ["lit/index.js"],
      adj: { 0: [] },
    }),
    DASHBOARD_PRELOAD_FALLBACK,
  );
});

test("a graph path that is not a plain module path is never written into the page", () => {
  const graph = {
    paths: [
      "@haxtheweb/app-hax/app-hax.js",
      '"><script>alert(1)</script>.js',
      "../../etc/passwd.js",
      "https://evil.example/x.js",
      "/abs/path.js",
      "lit/index.js",
    ],
    adj: { 0: [1, 2, 3, 4, 5] },
  };
  const paths = buildDashboardModulepreloadPaths(graph);
  assert.ok(paths.indexOf("lit/index.js") !== -1);
  for (const p of paths) {
    assert.ok(isSafeModulePath(p), p);
  }
  const markup = renderDashboardModulepreload(
    ["lit/index.js", '"><script>x</script>.js', "a/../b.js"],
    "./",
  );
  assert.equal(markup.indexOf("<script"), -1);
  assert.equal(markup.indexOf(".."), -1);
  assert.equal((markup.match(/<link /g) || []).length, 1);
});

test("the preload block is replaced, and a page without the markers is left alone", () => {
  const page =
    "<head>\n    " +
    MODULEPRELOAD_START +
    "\n    <link old />\n    " +
    MODULEPRELOAD_END +
    "\n</head>";
  const markup = renderDashboardModulepreload(["lit/index.js"], "./");
  const replaced = replaceDashboardModulepreload(page, markup);
  assert.equal(replaced.indexOf("<link old />"), -1);
  assert.ok(
    replaced.indexOf(
      '<link rel="modulepreload" href="./build/es6/node_modules/lit/index.js" crossorigin="anonymous" />',
    ) !== -1,
  );
  assert.ok(replaced.indexOf(MODULEPRELOAD_START) !== -1);
  assert.ok(replaced.indexOf(MODULEPRELOAD_END) !== -1);
  const plain = "<head><link old /></head>";
  assert.equal(replaceDashboardModulepreload(plain, markup), plain);
});

test("the connection settings take the place of their script tag in the shipped page", () => {
  const page = shippedPage();
  const script =
    "window.MicroFrontendRegistryConfig = window.MicroFrontendRegistryConfig || {};\n" +
    'window.appSettings ={"token":"abc"};';
  const inlined = inlineDashboardConnectionSettings(page, script);
  assert.equal(
    inlined.indexOf('src="/system/api/v1/session/connection-settings"'),
    -1,
  );
  const settingsAt = inlined.indexOf(
    '<script data-haxcms-connection-settings="true">',
  );
  assert.ok(settingsAt !== -1);
  // still before both things that can start app-hax
  assert.ok(settingsAt < inlined.indexOf("@haxtheweb/app-hax/app-hax.js'"));
  assert.ok(settingsAt < inlined.indexOf('<script src="./build.js">'));
  assert.ok(inlined.indexOf('window.appSettings ={"token":"abc"};') !== -1);
});

test("no value in the settings can end the script element", () => {
  const page =
    '<body><script data-haxcms-connection-settings="true" src="/x"></script></body>';
  const script =
    'window.appSettings ={"redirectUrl":"/a</script><script>alert(1)</script><!--"};';
  const inlined = inlineDashboardConnectionSettings(page, script);
  assert.equal(inlined.split("</script>").length - 1, 1);
  assert.equal(inlined.indexOf("<!--"), -1);
  // and the value reads back unchanged
  const body = inlined.substring(
    inlined.indexOf(">", inlined.indexOf("<script")) + 1,
    inlined.lastIndexOf("</script>"),
  );
  const sandbox = { window: {} };
  new Function("window", body)(sandbox.window);
  assert.equal(
    sandbox.window.appSettings.redirectUrl,
    "/a</script><script>alert(1)</script><!--",
  );
});

test("without settings the page keeps loading them as a script", () => {
  const page = shippedPage();
  assert.equal(inlineDashboardConnectionSettings(page, ""), page);
  assert.equal(inlineDashboardConnectionSettings(page, null), page);
});
