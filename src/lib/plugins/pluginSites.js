"use strict";

// What ctx.sites reads (spec/13 section 4a; haxtheweb/issues#1210): the sites
// of this HAXcms, for a system plugin with the sites:read capability. Reading
// only. The engine checks the capability and decides which fields a plugin
// sees; this decides which sites the person asking can open: the ones the
// workbench lists for them. Mirrored in haxcms-php HAXCMSPluginSites.php.

const fs = require("fs");
const path = require("path");
const process = require("process");
const { resolveContainedPath } = require("../pathConfinement.js");
const { remixedFrom } = require("../siteRecords.js");

// a site's name is one folder in the sites folder, never a path
function isSiteName(name) {
  return (
    typeof name === "string" &&
    name !== "" &&
    !name.startsWith(".") &&
    !/[/\\\0]/.test(name)
  );
}

// Security (SEC-ROUTE): on HAXiam the sites folder read here must be the
// user's own (their sites, and those shared with them as links in it);
// anywhere else nothing is readable. A self-hosted HAXcms has one sites
// folder and every signed-in user opens all of it, as listSites answers.
function readsTheirFolder(haxcms, user) {
  if (!haxcms.isIAMEnabled()) {
    return true;
  }
  const root = String(haxcms.HAXCMS_ROOT || "").replace(/\\/g, "/");
  const tenant = /\/users\/([^/]+)(\/|$)/.exec(root);
  return !!tenant && tenant[1] === haxcms.generateMachineName(user.id);
}

function publicUrl(site, name) {
  const domain =
    site.metadata && site.metadata.site && site.metadata.site.domain;
  if (typeof domain === "string" && domain !== "") {
    return domain.endsWith("/") ? domain : `${domain}/`;
  }
  const base = process.env.HAXCMS_PUBLIC_URL;
  if (!base) {
    return null;
  }
  const sites = process.env.HAXCMS_SITES_PATH || "sites";
  return `${base.endsWith("/") ? base.slice(0, -1) : base}/${sites}/${name}/`;
}

/**
 * The sites `user` can open: all of them, or the one named.
 * @param {object} haxcms the HAXCMS singleton
 * @param {object|null} user the signed-in user record, or null
 * @param {string|null} [name]
 * @returns {Array<{name: string, path: string, url: string|null, folder: string, site: object, remixedFrom: object|null}>}
 */
function openableSites(haxcms, user, name = null) {
  if (!user || !user.id || !readsTheirFolder(haxcms, user)) {
    return [];
  }
  const root = path.join(haxcms.HAXCMS_ROOT, haxcms.sitesDirectory);
  let names = [name];
  if (name === null) {
    try {
      names = fs.readdirSync(root);
    } catch {
      // a single site has no sites folder: nothing to read across
      return [];
    }
  }
  const out = [];
  for (const folderName of names) {
    if (!isSiteName(folderName)) {
      continue;
    }
    const folder = path.join(root, folderName);
    let site;
    try {
      site = JSON.parse(
        fs.readFileSync(path.join(folder, "site.json"), "utf8"),
      );
    } catch {
      continue;
    }
    if (!site || typeof site !== "object" || !Array.isArray(site.items)) {
      continue;
    }
    out.push({
      name: folderName,
      path: `${haxcms.basePath}${haxcms.sitesDirectory}/${folderName}/`,
      url: publicUrl(site, folderName),
      folder,
      site,
      remixedFrom: site.metadata ? remixedFrom(site, folder) : null,
    });
  }
  return out;
}

/**
 * The stored HTML of one page of a site openableSites returned, or null.
 * Security (SEC-PATH): only a page file under the site's own pages/ folder.
 * @param {{folder: string}} site
 * @param {{location?: string}} item the page's entry in site.json
 * @returns {string|null}
 */
function siteContent(site, item) {
  const location = item && item.location;
  if (typeof location !== "string" || !/^pages\/.+\.html$/.test(location)) {
    return null;
  }
  const pages = resolveContainedPath(site.folder, "pages");
  const full = pages
    ? resolveContainedPath(pages, location.slice("pages/".length))
    : false;
  if (!full) {
    return null;
  }
  try {
    return fs.readFileSync(full, "utf8");
  } catch {
    return null;
  }
}

module.exports = { openableSites, siteContent };
