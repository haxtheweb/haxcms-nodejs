const fs = require("fs-extra");
const path = require("path");
const { HAXCMS } = require("../../../lib/HAXCMS.js");
const { refuseSecondSite } = require("../../../lib/singleSite.js");
const { moveFolder } = require("../../../lib/moveFolder.js");
const { resolveContainedPath } = require("../../../lib/pathConfinement.js");
const pageCheckStatus = require("../../../lib/pageCheckStatus.js");
const downloadSite = require("./downloadSite.js");
// plugin platform: site.before.restore / site.after.restore (spec/06)
const pluginSystem = require("../../../lib/plugins/pluginSystem.js");

/**
 * Archived sites for the workbench (haxtheweb/issues#3455): list what
 * archiveSite moved into <root>/_archived, restore one, or download one as a
 * zip without restoring it.
 *
 * Invariants:
 * - Only folders directly inside <root>/_archived are listed, restored or
 *   downloaded,
 *   and both ends of a restore are realpath-checked inside their roots
 *   (resolveContainedPath), so a crafted name cannot move anything else.
 * - A restore never overwrites: when a live site already has the archived
 *   site's name the request answers 409 and nothing moves.
 * - A download leaves the archive where it is; the zip gets the same
 *   unguessable published name downloadSite gives a live site's export.
 * - A site is restored under its own machine name (metadata.site.name), so
 *   an archive renamed name-1 on a collision comes back as name.
 * - A restore asks plugins first (site.before.restore): on a veto nothing
 *   moves. Once the folder has moved they are told (site.after.restore). Both
 *   go to the system engine, with the name the site has once restored.
 * - Under HAXiam the roots are the signed-in user's own (HAXCMS_ROOT is
 *   scoped to them); a root that is not answers 403.
 * Mirrors haxcms-php lib/systemRoutes/v1/archivedSites.php.
 */

function archivedRoot() {
  return `${HAXCMS.HAXCMS_ROOT}${HAXCMS.archivedDirectory}`;
}
function sitesRoot() {
  return `${HAXCMS.HAXCMS_ROOT}${HAXCMS.sitesDirectory}`;
}

// Security (SEC-PATH): one path segment, normalized the way loadSite does
function folderName(rawName = "") {
  let name = String(rawName || "");
  try {
    name = decodeURIComponent(name);
  } catch {
    return "";
  }
  name = HAXCMS.cleanTitle(name, false);
  if (
    typeof name !== "string" ||
    name === "" ||
    name === "." ||
    name === ".." ||
    name.indexOf("/") !== -1 ||
    name.indexOf("\\") !== -1
  ) {
    return "";
  }
  return name;
}

// Security (SEC-ROUTE): under HAXiam only the signed-in user's own root
function rootBelongsToUser(req) {
  if (typeof HAXCMS.isIAMEnabled !== "function" || !HAXCMS.isIAMEnabled()) {
    return true;
  }
  const rawUser =
    typeof HAXCMS.getRequestAuthenticatedUserName === "function"
      ? HAXCMS.getRequestAuthenticatedUserName(req)
      : "";
  const user = rawUser ? HAXCMS.generateMachineName(rawUser) : "";
  if (user === "") {
    return false;
  }
  const root = String(HAXCMS.HAXCMS_ROOT || "").replace(/\\/g, "/");
  const escaped = user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("/users/" + escaped + "(/|$)").test(root);
}

function readManifest(folder) {
  try {
    const site = JSON.parse(
      fs.readFileSync(path.join(folder, "site.json"), "utf8"),
    );
    return site && typeof site === "object" ? site : null;
  } catch {
    return null;
  }
}

function denied(res) {
  return res.status(403).json({
    status: 403,
    data: { message: "Access denied to site" },
  });
}

/**
 * GET /system/api/v1/archived-sites
 * Same shape as listSites; each item carries archivedName (its folder) and
 * metadata.site.status.archived = true.
 */
async function listArchivedSites(req, res) {
  if (!rootBelongsToUser(req)) {
    return denied(res);
  }
  const data = {
    id: "archived-sites",
    title: "Archived sites",
    author: "me",
    description: "Sites you archived; restore one to work on it again",
    license: "by-sa",
    metadata: { pageCount: 0 },
    items: [],
  };
  const root = archivedRoot();
  if (await fs.pathExists(root)) {
    const names = (await fs.readdir(root)).sort();
    for (const name of names) {
      const folder = resolveContainedPath(root, name);
      if (folder === false || name.indexOf(".") === 0) {
        continue;
      }
      let stat = null;
      try {
        stat = fs.statSync(folder);
      } catch {
        stat = null;
      }
      const site = stat && stat.isDirectory() ? readManifest(folder) : null;
      if (!site || !site.metadata || typeof site.metadata !== "object") {
        continue;
      }
      site.archivedName = name;
      site.metadata.pageCount = Array.isArray(site.items)
        ? site.items.length
        : 0;
      if (!site.metadata.site || typeof site.metadata.site !== "object") {
        site.metadata.site = {};
      }
      const status = { archived: true };
      const pageCheck = pageCheckStatus.summarize(
        pageCheckStatus.readRecord(HAXCMS.configDirectory, site.id),
        site.items,
      );
      if (pageCheck) {
        status.pageCheck = pageCheck;
      }
      site.metadata.site.status = status;
      delete site.items;
      data.items.push(site);
    }
  }
  return res.send({ status: 200, data: data });
}

// The archived folder a request names, with its manifest; null when there is none
async function archivedFromRequest(req) {
  const raw =
    req && req.params && typeof req.params.archivedName === "string"
      ? req.params.archivedName
      : "";
  const archivedName = folderName(raw);
  const source =
    archivedName === ""
      ? false
      : resolveContainedPath(archivedRoot(), archivedName);
  const manifest =
    source !== false && (await fs.pathExists(path.join(source, "site.json")))
      ? readManifest(source)
      : null;
  return manifest ? { archivedName, source, manifest } : null;
}

function notFound(res) {
  return res.status(404).json({
    status: 404,
    data: { message: "Site not found" },
  });
}

/**
 * POST /system/api/v1/archived-sites/{archivedName}/restore
 */
async function restoreArchivedSite(req, res) {
  if (!rootBelongsToUser(req)) {
    return denied(res);
  }
  const found = await archivedFromRequest(req);
  if (!found) {
    return notFound(res);
  }
  if (refuseSecondSite(HAXCMS, res)) {
    return;
  }
  const { archivedName, source, manifest } = found;
  let name = folderName(
    manifest.metadata &&
      manifest.metadata.site &&
      typeof manifest.metadata.site.name === "string"
      ? manifest.metadata.site.name
      : "",
  );
  if (name === "") {
    name = archivedName;
  }
  const live = sitesRoot();
  await fs.ensureDir(live);
  if (await fs.pathExists(path.join(live, name))) {
    return res.status(409).json({
      status: 409,
      data: { message: `A site named "${name}" already exists` },
    });
  }
  const destination = resolveContainedPath(live, name);
  if (destination === false) {
    return res.status(500).json({
      status: 500,
      data: { message: "Unable to restore site" },
    });
  }
  const pluginOpts = {
    user: pluginSystem.userRecord(HAXCMS.getActiveUserName()),
  };
  // the site as it will be once restored: its own name, and where it lands
  const pluginSubject = pluginSystem.siteSummary({
    manifest: manifest,
    name: name,
    siteDirectory: destination,
  });
  pluginSubject.name = name;
  const pre = await pluginSystem.event(
    null,
    "site.before.restore",
    pluginSubject,
    pluginOpts,
  );
  if (pre.veto) {
    const status = pre.veto.status || 409;
    return res.status(status).json({
      status: status,
      data: { message: pre.veto.message, plugin: pre.veto.plugin },
    });
  }
  await moveFolder(source, destination);
  // the folder has moved: the system engine hears that the site is back
  await pluginSystem.event(
    null,
    "site.after.restore",
    pluginSubject,
    pluginOpts,
  );
  return res.send({
    status: 200,
    data: {
      name: name,
      archivedName: archivedName,
      detail: "Site restored",
    },
  });
}

/**
 * POST /system/api/v1/archived-sites/{archivedName}/download
 * Zips the archived site, as downloadSite does for a live one, and answers
 * the same { link, name }. The archive itself does not move.
 */
async function downloadArchivedSite(req, res) {
  if (!rootBelongsToUser(req)) {
    return denied(res);
  }
  const found = await archivedFromRequest(req);
  if (!found) {
    return notFound(res);
  }
  const { archivedName, source } = found;
  const published = `${HAXCMS.HAXCMS_ROOT}${HAXCMS.publishedDirectory}`;
  try {
    await fs.ensureDir(published);
    const archiveFileName =
      downloadSite.buildPublishedArchiveName(archivedName);
    await downloadSite.zipDirectory(
      await fs.realpath(source),
      path.join(published, archiveFileName),
    );
    return res.send({
      status: 200,
      data: {
        link: `${HAXCMS.basePath}${HAXCMS.publishedDirectory}/${archiveFileName}`,
        name: `${archivedName}.zip`,
      },
    });
  } catch {
    return res.status(500).json({
      status: 500,
      data: { message: "Unable to download site" },
    });
  }
}

module.exports = {
  listArchivedSites,
  restoreArchivedSite,
  downloadArchivedSite,
};
