"use strict";

// The dashboard page (public/index.html, app-hax) can render nothing until
// every module app-hax imports has loaded. Unbundled, those imports are found
// one level at a time: the browser learns about a module only after the one
// importing it arrives, so a deep import tree costs one round trip per level
// before the first paint. The server already knows the whole tree from
// wc-registry-graph.json (the file sites use for their shell preloads), so it
// lists every module in the page up front and the browser fetches them in
// parallel.
//
// haxcms-php does the same in index.php (HAXCMS::buildDashboardModulepreloadPaths);
// change both together.

// The page marks the preload block it ships so the server can replace it.
// What is between the markers is the list used when there is no graph.
const MODULEPRELOAD_START = "<!-- haxcms:dashboard-modulepreload -->";
const MODULEPRELOAD_END = "<!-- /haxcms:dashboard-modulepreload -->";

// What the dashboard needs before its first paint: app-hax and everything it
// imports, the element autoloader the page runs (build.js), and the modules
// app-hax imports as soon as it renders (firstUpdated).
const DASHBOARD_PRELOAD_ENTRIES = [
  "@haxtheweb/app-hax/app-hax.js",
  "@haxtheweb/wc-autoload/wc-autoload.js",
  "@haxtheweb/dynamic-import-registry/dynamic-import-registry.js",
  "@haxtheweb/app-hax/lib/v2/app-hax-toast.js",
  "@haxtheweb/app-hax/lib/v2/app-hax-darkmode-toggle.js",
  "@haxtheweb/haxcms-elements/lib/core/ui/app-hax-user-menu-button.js",
];

// Used when wc-registry-graph.json is missing (older CDN builds, private
// address space): the list the page has always shipped.
const DASHBOARD_PRELOAD_FALLBACK = [
  "@haxtheweb/dynamic-import-registry/dynamic-import-registry.js",
  "@haxtheweb/wc-autoload/wc-autoload.js",
  "@haxtheweb/app-hax/app-hax.js",
  "lit/index.js",
  "mobx/dist/mobx.esm.js",
  "@haxtheweb/app-hax/lib/v2/AppHaxStore.js",
  "@haxtheweb/app-hax/lib/v2/AppHaxBackendAPI.js",
  "@haxtheweb/app-hax/lib/v2/AppHaxRouter.js",
];

// Security: a graph path is written into an href attribute, so only plain
// registry-relative module paths are used: letters, digits and ._-@/ only,
// no parent-directory segment, no leading slash, ending in .js or .mjs.
function isSafeModulePath(value) {
  if (typeof value !== "string" || value === "") {
    return false;
  }
  if (!/^[A-Za-z0-9@._\-/]+\.m?js$/.test(value)) {
    return false;
  }
  if (value.charAt(0) === "/" || value.indexOf("//") !== -1) {
    return false;
  }
  const segments = value.split("/");
  for (let i = 0; i < segments.length; i++) {
    if (segments[i] === ".." || segments[i] === ".") {
      return false;
    }
  }
  return true;
}

const pathsCache = new WeakMap();

/**
 * Every module the dashboard loads before its first paint, in the order a
 * breadth-first walk of the import graph reaches them (entries first, then
 * what they import). Falls back to the fixed list without a usable graph.
 * @param {{paths: string[], adj: Object<string, number[]>}} graph
 * @returns {string[]} registry-relative paths ("@haxtheweb/.../x.js")
 */
function buildDashboardModulepreloadPaths(graph) {
  if (
    !graph ||
    typeof graph !== "object" ||
    !Array.isArray(graph.paths) ||
    !graph.adj ||
    typeof graph.adj !== "object"
  ) {
    return DASHBOARD_PRELOAD_FALLBACK.slice();
  }
  if (pathsCache.has(graph)) {
    return pathsCache.get(graph).slice();
  }
  const paths = graph.paths;
  const adj = graph.adj;
  const pathToIdx = {};
  for (let i = 0; i < paths.length; i++) {
    pathToIdx[String(paths[i])] = i;
  }
  const result = [];
  const seen = {};
  const queue = [];
  for (let i = 0; i < DASHBOARD_PRELOAD_ENTRIES.length; i++) {
    const entry = DASHBOARD_PRELOAD_ENTRIES[i];
    if (!seen[entry]) {
      seen[entry] = true;
      result.push(entry);
      if (pathToIdx[entry] !== undefined) {
        queue.push(pathToIdx[entry]);
      }
    }
  }
  // a graph that does not know app-hax is not one to trust for the dashboard
  if (pathToIdx[DASHBOARD_PRELOAD_ENTRIES[0]] === undefined) {
    return DASHBOARD_PRELOAD_FALLBACK.slice();
  }
  for (let q = 0; q < queue.length; q++) {
    const imports = adj[String(queue[q])];
    if (!Array.isArray(imports)) {
      continue;
    }
    for (let j = 0; j < imports.length; j++) {
      const idx = imports[j];
      const importPath = paths[idx] !== undefined ? String(paths[idx]) : "";
      if (importPath === "" || seen[importPath]) {
        continue;
      }
      seen[importPath] = true;
      result.push(importPath);
      queue.push(idx);
    }
  }
  const safe = result.filter(isSafeModulePath);
  pathsCache.set(graph, safe);
  return safe.slice();
}

/**
 * The modulepreload links for the given registry-relative paths.
 * @param {string[]} paths
 * @param {string} base prefix in front of build/ ("./" or a CDN URL)
 * @returns {string}
 */
function renderDashboardModulepreload(paths, base) {
  const prefix =
    (typeof base === "string" ? base : "./") + "build/es6/node_modules/";
  let output = "";
  for (let i = 0; i < paths.length; i++) {
    if (!isSafeModulePath(paths[i])) {
      continue;
    }
    output +=
      '    <link rel="modulepreload" href="' +
      prefix +
      paths[i] +
      '" crossorigin="anonymous" />\n';
  }
  return output;
}

/**
 * Replace the page's marked preload block. A page without the markers is
 * returned unchanged.
 * @param {string} indexFile
 * @param {string} markup
 * @returns {string}
 */
function replaceDashboardModulepreload(indexFile, markup) {
  const output = String(indexFile || "");
  const start = output.indexOf(MODULEPRELOAD_START);
  if (start === -1) {
    return output;
  }
  const end = output.indexOf(MODULEPRELOAD_END, start);
  if (end === -1) {
    return output;
  }
  return (
    output.substring(0, start + MODULEPRELOAD_START.length) +
    "\n" +
    String(markup || "") +
    "    " +
    output.substring(end)
  );
}

// The page's connection settings tag, loaded from the server by default.
const CONNECTION_SETTINGS_TAG_PATTERN =
  /<script\s+data-haxcms-connection-settings="true"[^>]*>\s*<\/script>/;

/**
 * Put the connection settings script in the page in place of the tag that
 * loads it, so the page does not wait on a second request before app-hax can
 * start. It stays where the tag was: before anything that can start app-hax.
 * Security: "<" is written as < so no value in the settings can close
 * the script element or open a comment; the settings script has no "<"
 * outside its string values, where < reads back as "<".
 * @param {string} indexFile
 * @param {string} script the connection-settings JavaScript
 * @returns {string}
 */
function inlineDashboardConnectionSettings(indexFile, script) {
  const output = String(indexFile || "");
  if (typeof script !== "string" || script === "") {
    return output;
  }
  const safeScript = script.replace(/</g, "\\u003c");
  return output.replace(CONNECTION_SETTINGS_TAG_PATTERN, function () {
    return (
      '<script data-haxcms-connection-settings="true">' +
      safeScript +
      "</script>"
    );
  });
}

module.exports = {
  MODULEPRELOAD_START,
  MODULEPRELOAD_END,
  DASHBOARD_PRELOAD_ENTRIES,
  DASHBOARD_PRELOAD_FALLBACK,
  isSafeModulePath,
  buildDashboardModulepreloadPaths,
  renderDashboardModulepreload,
  replaceDashboardModulepreload,
  inlineDashboardConnectionSettings,
};
