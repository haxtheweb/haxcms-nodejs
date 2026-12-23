"use strict";

// A site's address (haxtheweb/issues#3548): changing the folder and machine
// name a live site is served from, and what the old address answers after.
// Kept the same in haxcms-php (lib/SiteAddress.php).
//
// Invariants:
// - a new name is always the machine name createSite would give it, so
//   loadSite can find the folder again; the caller is told the cleaned name.
//   A name with no letter or digit, one in RESERVED_NAMES or longer than
//   MAX_NAME_LENGTH, and one a folder already has are refused;
// - a rename is all or nothing: whatever fails, the folder goes back to its
//   old name with the files the rename rewrites as they were;
// - in site.json only metadata.site.name changes. Page content is never
//   rewritten, even where it holds the old address;
// - a site that is a link to someone else's folder cannot be renamed: only
//   the folder's owner can;
// - the site's private data follows it: the new folder is recorded as its
//   owner before the old name can be used by another site;
// - renaming is off on a managed host (HAXiam) unless its config says
//   "siteRename": true, and off anywhere with "siteRename": false. A server
//   that serves one site has no address to change;
// - an old address redirects only while no site has that name, and only to a
//   site that exists. The target is a relative path built from a stored
//   machine name, so it can never leave this host.

const fs = require("fs");
const path = require("path");
const { writeFileAtomic } = require("./ConfigStorage.js");
const { claimSiteData } = require("./storageResolver.js");
const { systemTransaction, withSiteWriteLock } = require("./siteWriteLock.js");
const { resolveContainedPath } = require("./pathConfinement.js");
const { systemConfigDirectory } = require("./systemConfigStore.js");
const publishing = require("./publishing.js");
const coreLog = require("./coreLog.js");

const MAX_NAME_LENGTH = 100;
// Folder names inside a site that the servers route by: a site with one of
// these names would have its own pages answered as those files. The rest are
// HAXcms's own folders next to or above the sites.
const RESERVED_NAMES = [
  "api",
  "assets",
  "build",
  "custom",
  "dist",
  "files",
  "node_modules",
  "pages",
  "sites",
  "system",
  "theme",
  "x",
];
const REDIRECTS_FILE = "siteRedirects.json";
const STORED_NAME = /^[a-z0-9]+([-_][a-z0-9]+)*$/;

const MESSAGES = {
  invalid: "A site address needs at least one letter or number",
  "too-long": `A site address can be at most ${MAX_NAME_LENGTH} characters`,
  reserved: "That address is reserved by HAXcms",
  same: "That is already this site's address",
  taken: "A site already has that address",
  "not-owner": "Only the owner of this site can change its address",
  disabled: "Changing a site's address is turned off on this server",
  busy: "This site is busy saving another change; try again",
  failed: "The address could not be changed. The site is where it was",
};
const STATUS = {
  taken: 409,
  "not-owner": 403,
  disabled: 403,
  busy: 503,
  failed: 500,
};

class SiteAddressError extends Error {
  constructor(code) {
    super(MESSAGES[code] || MESSAGES.failed);
    this.name = "SiteAddressError";
    this.code = code;
    this.status = STATUS[code] || 400;
  }
}

/** Whether sites on this server can be renamed at all. */
function isRenameEnabled(haxcms) {
  if (
    haxcms.runtimeServerMode === "single-site" ||
    (!haxcms.runtimeServerMode && haxcms.operatingContext === "single")
  ) {
    return false;
  }
  const setting = haxcms.config ? haxcms.config.siteRename : undefined;
  if (typeof setting === "boolean") {
    return setting;
  }
  return (
    !haxcms.isIAMEnabled() && haxcms.getDeploymentProfile() !== "haxiam-managed"
  );
}

/** The machine name a typed name becomes; "" when nothing usable is left. */
function cleanSiteName(haxcms, rawName) {
  // a typed name is not URL encoded: "%" is one more character to replace
  const raw = typeof rawName === "string" ? rawName.replace(/%/g, "-") : "";
  return /[a-z0-9]/i.test(raw) ? haxcms.generateMachineName(raw) : "";
}

// lstat, not exists: a link whose target is gone still holds the name
function nameIsTaken(sitesRoot, name) {
  try {
    fs.lstatSync(path.join(sitesRoot, name));
    return true;
  } catch {
    return false;
  }
}

/** Why a cleaned name can't be used for the site in currentName, or "". */
function nameProblem(sitesRoot, currentName, name) {
  if (name === "") {
    return "invalid";
  }
  if (name.length > MAX_NAME_LENGTH) {
    return "too-long";
  }
  if (RESERVED_NAMES.indexOf(name) !== -1) {
    return "reserved";
  }
  if (name === currentName) {
    return "same";
  }
  return nameIsTaken(sitesRoot, name) ? "taken" : "";
}

function sitePlace(site) {
  const directory = path.resolve(site.siteDirectory);
  return { root: path.dirname(directory), name: path.basename(directory) };
}

function isLink(target) {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

// a remote as it can be shown: no user name or password in it
function shownRemote(url) {
  return String(url)
    .trim()
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1");
}

/**
 * What else points at this site's address and is not changed by a rename:
 * [{ type: "domain" | "gitRemote" | "publishTarget", value }].
 */
function addressNotices(site) {
  const notices = [];
  const add = (type, value) => {
    if (
      typeof value === "string" &&
      value.trim() !== "" &&
      !notices.some((n) => n.type === type && n.value === value.trim())
    ) {
      notices.push({ type, value: value.trim() });
    }
  };
  const meta = (site.manifest.metadata && site.manifest.metadata.site) || {};
  add("domain", meta.domain);
  if (meta.git && typeof meta.git.url === "string") {
    add("gitRemote", shownRemote(meta.git.url));
  }
  try {
    const config = fs.readFileSync(
      path.join(site.siteDirectory, ".git", "config"),
      "utf8",
    );
    for (const line of config.split("\n")) {
      const entry = line.trim();
      if (/^url\s*=/.test(entry)) {
        add("gitRemote", shownRemote(entry.substring(entry.indexOf("=") + 1)));
      }
    }
  } catch {
    // not a git repo of its own
  }
  try {
    const stored = publishing.load(site);
    for (const row of (stored && stored.waypoints) || []) {
      if (row.on === true) {
        add("publishTarget", row.address || row.waypoint);
      }
    }
  } catch {
    // no readable publishing settings: nothing to list
  }
  return notices;
}

/** What renaming this site to rawName would do; changes nothing. */
function checkRename(haxcms, site, rawName) {
  const place = sitePlace(site);
  const answer = {
    name: place.name,
    newName: "",
    valid: false,
    problem: "",
    message: "",
    notices: addressNotices(site),
  };
  if (isLink(site.siteDirectory)) {
    answer.problem = "not-owner";
  } else if (rawName !== undefined && rawName !== null && rawName !== "") {
    answer.newName = cleanSiteName(haxcms, rawName);
    answer.problem = nameProblem(place.root, place.name, answer.newName);
    answer.valid = answer.problem === "";
  }
  answer.message = MESSAGES[answer.problem] || "";
  return answer;
}

function redirectsPath(haxcms) {
  return path.join(systemConfigDirectory(haxcms), "settings", REDIRECTS_FILE);
}

/** old name => current name; only entries that are both machine names. */
function readRedirects(haxcms) {
  const redirects = new Map();
  let stored = null;
  try {
    stored = JSON.parse(fs.readFileSync(redirectsPath(haxcms), "utf8"));
  } catch {
    return redirects;
  }
  const entries =
    stored && stored.redirects && typeof stored.redirects === "object"
      ? Object.entries(stored.redirects)
      : [];
  for (const [from, to] of entries) {
    if (from !== "" && typeof to === "string" && STORED_NAME.test(to)) {
      redirects.set(from, to);
    }
  }
  return redirects;
}

// Earlier addresses of the same site keep working in one hop, and the name
// the site now has is no longer an old one.
function recordRename(haxcms, from, to, keepOld) {
  const redirects = readRedirects(haxcms);
  const before = JSON.stringify([...redirects]);
  redirects.delete(to);
  for (const [old, target] of redirects) {
    if (target === from) {
      redirects.set(old, to);
    }
  }
  redirects.delete(from);
  if (keepOld) {
    redirects.set(from, to);
  }
  if (JSON.stringify([...redirects]) === before) {
    return;
  }
  const sorted = [...redirects].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  writeFileAtomic(
    redirectsPath(haxcms),
    `${JSON.stringify({ redirects: Object.fromEntries(sorted) }, null, 2)}\n`,
  );
}

/**
 * Where a request under an old site address goes, relative to that request,
 * or "" when it goes nowhere.
 * @param {string} requestPath the path below the sites folder, as requested
 *   (still encoded): "/old-name/some/page"
 */
function redirectFor(haxcms, sitesRoot, requestPath) {
  const parts = String(requestPath || "")
    .replace(/^\/+/, "")
    .split("/");
  // the site API is never redirected: its callers hold a token for one site
  if (parts[0] === "" || parts[1] === "x") {
    return "";
  }
  let name = "";
  try {
    name = haxcms.cleanTitle(decodeURIComponent(parts[0]), false);
  } catch {
    return "";
  }
  if (nameIsTaken(sitesRoot, name)) {
    return "";
  }
  const target = readRedirects(haxcms).get(name);
  if (!target || !fs.existsSync(path.join(sitesRoot, target, "site.json"))) {
    return "";
  }
  return (
    "./" +
    "../".repeat(parts.length - 1) +
    target +
    "/" +
    parts.slice(1).join("/")
  );
}

// the files a rename rewrites: those directly in the site folder, the ones
// in .well-known, and the upload index
function snapshotFiles(directory) {
  const saved = new Map();
  const readFolder = (relative) => {
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(directory, relative), {
        withFileTypes: true,
      });
    } catch {
      return;
    }
    for (const entry of entries) {
      const file = path.join(relative, entry.name);
      if (entry.isFile()) {
        saved.set(file, fs.readFileSync(path.join(directory, file)));
      } else if (entry.isDirectory() && relative.startsWith(".well-known")) {
        readFolder(file);
      }
    }
  };
  readFolder("");
  readFolder(".well-known");
  const index = path.join("files", "files.json");
  if (fs.existsSync(path.join(directory, index))) {
    saved.set(index, fs.readFileSync(path.join(directory, index)));
  }
  return saved;
}

function restoreFiles(directory, saved) {
  for (const file of snapshotFiles(directory).keys()) {
    if (!saved.has(file)) {
      fs.unlinkSync(path.join(directory, file));
    }
  }
  for (const [file, contents] of saved) {
    const target = path.join(directory, file);
    if (!fs.existsSync(target) || !fs.readFileSync(target).equals(contents)) {
      fs.writeFileSync(target, contents);
    }
  }
}

// files.json holds each upload's full address; the ids stay as they are
function rewriteFilesIndex(haxcms, directory, from, to) {
  const file = path.join(directory, "files", "files.json");
  if (!fs.existsSync(file)) {
    return;
  }
  let index = null;
  try {
    index = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // unreadable: it is rebuilt the next time files are listed
    return;
  }
  if (!index || !index.data || !Array.isArray(index.data.files)) {
    return;
  }
  const folders = [
    String(haxcms.sitesDirectory || "").replace(/^\/+|\/+$/g, ""),
    "sites",
    "_sites",
  ];
  index.site = to;
  for (const record of index.data.files) {
    if (!record || typeof record.fullUrl !== "string") {
      continue;
    }
    for (const folder of folders) {
      const old = `/${folder}/${from}/files/`;
      const at = record.fullUrl.indexOf(old);
      if (at !== -1) {
        record.fullUrl =
          record.fullUrl.substring(0, at) +
          `/${folder}/${to}/files/` +
          record.fullUrl.substring(at + old.length);
        break;
      }
    }
  }
  writeFileAtomic(file, JSON.stringify(index, null, 2));
}

// the rebuild keeps going past a file it cannot write; a rename does not
function checkManifest(site, directory, name) {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(directory, "manifest.json"), "utf8"),
  );
  const scope = site.getPWAScopePath();
  if (
    manifest.short_name !== name ||
    manifest.id !== scope ||
    manifest.scope !== scope ||
    manifest.start_url !== scope
  ) {
    throw new Error("manifest.json was not updated");
  }
}

async function moveSite(haxcms, site, place, name, options) {
  const from = path.join(place.root, place.name);
  const to = resolveContainedPath(place.root, name);
  if (to === false) {
    throw new SiteAddressError("invalid");
  }
  const systemDirectory = systemConfigDirectory(haxcms);
  const saved = snapshotFiles(from);
  fs.renameSync(from, to);
  try {
    const moved = new site.constructor();
    await moved.load(place.root, options.basePath || site.basePath, name);
    moved.manifest.metadata.site.name = name;
    await moved.manifest.save(false);
    rewriteFilesIndex(haxcms, to, place.name, name);
    claimMovedData(moved, systemDirectory);
    await moved.rebuildManagedFiles();
    await moved.updateAlternateFormats();
    checkManifest(moved, to, name);
    recordRename(haxcms, place.name, name, options.redirect !== false);
    return moved;
  } catch (error) {
    coreLog.writeFailed("renaming", from, error);
    fs.renameSync(to, from);
    restoreFiles(from, saved);
    claimMovedData(site, systemDirectory);
    throw new SiteAddressError("failed");
  }
}

// only a site with an id of the usual form has private data to follow it
function claimMovedData(site, systemDirectory) {
  try {
    claimSiteData(site, { systemDirectory });
  } catch (error) {
    if (!error || error.name !== "StorageResolverError") {
      throw error;
    }
  }
}

/**
 * Rename a site: its folder, metadata.site.name and every generated file.
 * @param {object} haxcms the HAXCMS instance
 * @param {object} site the loaded site
 * @param {string} rawName the name as typed
 * @param {object} options { redirect (default true): keep the old address
 *   working, basePath: the web path sites are under, if not the site's own }
 * @returns {Promise<object>} { name, previousName, redirect, notices, site }
 */
async function renameSite(haxcms, site, rawName, options = {}) {
  const place = sitePlace(site);
  if (isLink(site.siteDirectory)) {
    throw new SiteAddressError("not-owner");
  }
  const name = cleanSiteName(haxcms, rawName);
  const notices = addressNotices(site);
  let moved;
  try {
    // no save to this site is in progress, and no other rename is choosing
    // the same name
    moved = await withSiteWriteLock(place.name, () =>
      systemTransaction(
        () => {
          const problem = nameProblem(place.root, place.name, name);
          if (problem !== "") {
            throw new SiteAddressError(problem);
          }
          return moveSite(haxcms, site, place, name, options);
        },
        { systemDirectory: systemConfigDirectory(haxcms) },
      ),
    );
  } catch (error) {
    if (error instanceof SiteAddressError) {
      throw error;
    }
    if (error && error.status === 503) {
      throw new SiteAddressError("busy");
    }
    coreLog.writeFailed("renaming", site.siteDirectory, error);
    throw new SiteAddressError("failed");
  }
  if (moved && moved.busy === true) {
    throw new SiteAddressError("busy");
  }
  await moved.gitCommit(
    `Site address changed from ${place.name} to ${name}`,
    "renameSite",
  );
  return {
    name,
    previousName: place.name,
    redirect: options.redirect !== false,
    notices,
    site: moved,
  };
}

module.exports = {
  MAX_NAME_LENGTH,
  RESERVED_NAMES,
  SiteAddressError,
  isRenameEnabled,
  cleanSiteName,
  nameProblem,
  addressNotices,
  checkRename,
  readRedirects,
  redirectFor,
  renameSite,
};
