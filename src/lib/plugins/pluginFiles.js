"use strict";

// Files a plugin writes into a site's folder (ctx.files.writeManaged) and
// declares in its manifest's managedFiles: a calendar feed, a data export.
//   - fileFor: the file an address under a site asks for, if it is one, so the
//     server sends the file (multi-site; one site served on its own serves its
//     whole folder)
//   - removePluginFiles: takes them away when the plugin is turned off for the
//     site, so no backend and no static copy goes on giving out old ones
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

module.exports = { pluginMayOwn, matches, fileFor, removePluginFiles };
