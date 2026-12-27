"use strict";

// Files a plugin writes into a site's folder (ctx.files.writeManaged) and
// declares in its manifest's managedFiles: a calendar feed, a data export.
//   - fileFor: the file an address under a site asks for, if it is one, so the
//     server sends the file (multi-site; one site served on its own serves its
//     whole folder)
//   - removePluginFiles: takes them away when the plugin is turned off for the
//     site, so no backend and no static copy goes on giving out old ones
//   - packageFileFor: a file of a package a plugin unpacked into its folder
//     of files/haxcms-managed/packages/ (a SCORM course)
//
// Security (SEC-ROUTE): only a file that an active plugin declares is ever
// sent this way, and a manifest cannot open up anything else: hidden (.x) and
// private (_x) folders, uploads, page content, pages, code and every file core
// writes itself are never a plugin's, whatever it declares.
//
// Parity: haxcms-php keeps the same rule in HAXCMSPluginFiles. It needs no
// route: the web server sends files that are there.

const fs = require("node:fs");
const path = require("node:path");

// written by core, served by core's own rules
const CORE_FILES = new Set([
  "site.json",
  "manifest.json",
  "robots.txt",
  "llms.txt",
  "rss.xml",
  "atom.xml",
  "sitemap.xml",
  "sitemap-index.xml",
  "lunrsearchindex.json",
  "service-worker.js",
  "browserconfig.xml",
  "push-manifest.json",
  "wc-registry.json",
  "build.js",
  "build-haxcms.js",
  "package.json",
  "package-lock.json",
  "web.config",
]);
const CORE_FOLDERS = new Set([
  "files",
  "pages",
  "theme",
  "custom",
  "build",
  "assets",
  "node_modules",
  "docker",
  "system",
  "x",
]);

/** Whether a path in the site folder may be a plugin's own file at all. */
function pluginMayOwn(file) {
  const segments = file.toLowerCase().split("/");
  const name = segments[segments.length - 1];
  return (
    !/[\\\0]/.test(file) &&
    segments.every((part) => part !== "" && !/^[._]/.test(part)) &&
    !(segments.length > 1 && CORE_FOLDERS.has(segments[0])) &&
    !CORE_FILES.has(name) &&
    // a page goes through the page renderer; code is never sent
    /\.[a-z0-9]+$/.test(name) &&
    !/\.(html?|xhtml|php\d?|phtml|phar)$/.test(name)
  );
}

/** The paths and patterns a manifest declares. */
function patternsOf(manifest) {
  const listed = manifest && manifest.managedFiles;
  return (Array.isArray(listed) ? listed : [])
    .map((entry) => (typeof entry === "string" ? entry : entry && entry.path))
    .filter((pattern) => typeof pattern === "string" && pattern !== "");
}

/** `*` within a folder, `**` across folders: the engine's own rule for writeManaged. */
function matches(pattern, file) {
  const source = pattern
    .replace(/[.+^${}()|[\]\\?]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${source}$`).test(file);
}

function owns(plugin, file) {
  return (
    pluginMayOwn(file) &&
    ((plugin.manifest && plugin.manifest.capabilities) || []).includes(
      "output:managedFiles",
    ) &&
    patternsOf(plugin.manifest).some((pattern) => matches(pattern, file))
  );
}

/**
 * The files a plugin declares that are in the site folder now, as paths inside it.
 * @param {string} siteDirectory
 * @param {object} plugin as the engine has it
 */
function filesOf(siteDirectory, plugin) {
  const folders = new Set(
    patternsOf(plugin.manifest)
      .map((pattern) => path.posix.dirname(pattern))
      // a folder that is itself a pattern is not searched
      .filter((folder) => !folder.includes("*") && !folder.includes("..")),
  );
  const found = [];
  for (const folder of folders) {
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(siteDirectory, folder), {
        withFileTypes: true,
      });
    } catch {
      // never written
    }
    for (const entry of entries) {
      const file = folder === "." ? entry.name : `${folder}/${entry.name}`;
      // a link is not a file here: it is never followed out of the site
      if (entry.isFile() && owns(plugin, file)) {
        found.push(file);
      }
    }
  }
  return found.sort();
}

/**
 * The file, inside the site folder, that an address asks for; null when no active plugin wrote it. The answer comes
 * from the folder's own listing, never from the address.
 * @param {string} siteDirectory
 * @param {object[]} plugins the site's plugins, as the engine has them
 * @param {string} requestPath decoded, below the site: /events.ics
 */
function fileFor(siteDirectory, plugins, requestPath) {
  const wanted = String(requestPath || "").replace(/^\//, "");
  for (const plugin of plugins) {
    if (plugin.status === "active" && owns(plugin, wanted)) {
      const file = filesOf(siteDirectory, plugin).find((x) => x === wanted);
      if (file) {
        return file;
      }
    }
  }
  return null;
}

/**
 * Take a plugin's files out of the site folder. One that another active plugin also declares stays.
 * @returns {string[]} what was removed
 */
function removePluginFiles(siteDirectory, plugin, plugins) {
  const others = plugins.filter(
    (other) =>
      other.status === "active" && other.manifest.id !== plugin.manifest.id,
  );
  const files = filesOf(siteDirectory, plugin).filter(
    (file) => !others.some((other) => owns(other, file)),
  );
  for (const file of files) {
    fs.rmSync(path.join(siteDirectory, file), { force: true });
  }
  return files;
}

// Security (SEC-UPLOAD): a package is somebody else's HTML and JavaScript. It
// runs in an origin of its own: no allow-same-origin, ever, so it cannot reach
// the site's sessions, storage or API, inside a frame or opened on its own.
// Core decides this header; a plugin cannot loosen it.
const PACKAGE_CSP =
  "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads";

// Content types packages are made of. No charset: a page says its own, and a
// script or style follows the page. Anything else is sent as plain bytes.
const PACKAGE_TYPES = {
  html: "text/html",
  htm: "text/html",
  xhtml: "application/xhtml+xml",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  json: "application/json",
  xml: "application/xml",
  txt: "text/plain",
  vtt: "text/vtt",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  wav: "audio/wav",
  mp4: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  pdf: "application/pdf",
};

// Each plugin's packages are in a folder of its own, named by its id. It is
// below haxcms-managed/, so the media library never lists what is in them.
const PACKAGES_DIR = "files/haxcms-managed/packages";

/**
 * A file of a package the plugin unpacked into the site, by its path below the plugin's own package folder; null when
 * there is none, the plugin is off or its manifest does not say `unpacksPackages`. A link is never followed out.
 * @param {string} siteDirectory
 * @param {object} plugin as the engine has it
 * @param {string} requestPath decoded: <package>/index.html
 * @returns {null|{root: string, file: string, type: string}} root and file as res.sendFile takes them
 */
function packageFileFor(siteDirectory, plugin, requestPath) {
  const rel = String(requestPath || "");
  if (
    !siteDirectory ||
    !plugin ||
    plugin.status !== "active" ||
    !plugin.manifest ||
    plugin.manifest.unpacksPackages !== true ||
    !/^[a-z][a-z0-9-]*$/.test(String(plugin.manifest.id)) ||
    !/^[A-Za-z0-9._/-]+$/.test(rel) ||
    rel.split("/").some((part) => part === "" || part.startsWith("."))
  ) {
    return null;
  }
  try {
    const root = fs.realpathSync(
      path.join(siteDirectory, PACKAGES_DIR, String(plugin.manifest.id)),
    );
    const wanted = path.resolve(root, rel);
    if (!wanted.startsWith(root + path.sep)) {
      return null;
    }
    const full = fs.realpathSync(wanted);
    if (!full.startsWith(root + path.sep) || !fs.statSync(full).isFile()) {
      return null;
    }
    const ext = path.extname(full).slice(1).toLowerCase();
    return {
      root,
      file: path.relative(root, full),
      type: Object.hasOwn(PACKAGE_TYPES, ext)
        ? PACKAGE_TYPES[ext]
        : "application/octet-stream",
    };
  } catch {
    return null;
  }
}

/**
 * The headers every package file is sent with. The page runs in an opaque origin, so its own scripts, fonts and data
 * are cross-origin requests to it: CORS and CORP let those through. They are public files either way.
 */
function packageHeaders(type) {
  return {
    "Content-Type": type,
    "Content-Security-Policy": PACKAGE_CSP,
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex",
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Cache-Control": "public, max-age=300",
  };
}

module.exports = {
  pluginMayOwn,
  matches,
  fileFor,
  removePluginFiles,
  packageFileFor,
  packageHeaders,
};
