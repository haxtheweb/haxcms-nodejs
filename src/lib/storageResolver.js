"use strict";

// The one storage resolver (haxtheweb/issues#3447, #3055 Phase 4). It is the
// only code that turns an entity scope into a folder, so public versus
// private is decided in one place. Spec and conformance cases:
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md
//
// Invariant: a private scope (siteData, system, user) never resolves to a
// folder inside the site folder, so nothing private is ever written where a
// clone, commit or static build would pick it up. The resolver creates
// nothing; storage creates the folders it writes to.
//
// Invariant: a path under the site scope stays in the site. A site folder
// arrives from a clone, an import or an upload, so pathIn() refuses a
// location when the site's _config, any folder under it on the way to the
// file, or the file itself is a symbolic link. A link in a site's _config
// can never make a read return a private file or a write land outside the
// site. The private scopes belong to whoever runs HAXcms; links there are
// theirs to make.
//
// Invariant: private site data belongs to one site folder. siteData/<uuid>
// is keyed by the id in site.json, which is public and authored, so an id
// alone never reaches it: the folder that first took the site's lock is
// recorded in siteData/<uuid>/.haxcms-owner.json, and resolving siteData
// for another site folder with that id is refused while the recorded
// folder still exists. A renamed or moved site keeps its data, because a
// record whose folder is gone can be taken over.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const SCOPES = ["site", "siteData", "system", "user"];
const PRIVATE_SCOPES = ["siteData", "system", "user"];
// a site's site.json id; refused otherwise so it can never name a folder
// outside siteData/
const SITE_UUID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

class StorageResolverError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "StorageResolverError";
    this.code = code;
  }
}

// the real path of a folder that may not exist yet: resolve the deepest part
// that does, then add the rest back
function realPathOf(target) {
  let current = path.resolve(String(target));
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.join(current, ...rest);
      }
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isInside(child, parent) {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function siteDirectoryOf(site) {
  if (!site) {
    return "";
  }
  if (typeof site.siteDirectory === "string" && site.siteDirectory) {
    return site.siteDirectory;
  }
  if (typeof site.directory === "string" && site.directory && site.name) {
    return path.join(site.directory, site.name);
  }
  return "";
}

function siteUuidOf(site) {
  if (site && site.manifest && site.manifest.id != null) {
    return String(site.manifest.id);
  }
  if (site && site.id != null) {
    return String(site.id);
  }
  return "";
}

function defaultSystemDirectory() {
  try {
    // required lazily: HAXCMS.js is large and requires this module's callers
    const { HAXCMS } = require("./HAXCMS.js");
    if (
      HAXCMS &&
      typeof HAXCMS.configDirectory === "string" &&
      HAXCMS.configDirectory
    ) {
      return HAXCMS.configDirectory;
    }
  } catch {
    // fall through to the same default the config modules use
  }
  return path.join(process.cwd(), "_config");
}

/**
 * Resolve a scope to the folder its data lives in.
 * @param {string} scope site | siteData | system | user
 * @param {object} context { site, user, systemDirectory }
 *   site: a HAXCMSSite (siteDirectory, manifest.id) or { siteDirectory, id }
 *   systemDirectory: the HAXcms-level _config (defaults to HAXCMS.configDirectory)
 * @returns {{ scope: string, directory: string, public: boolean }}
 */
function resolveStorage(scope, context = {}) {
  scope = String(scope || "");
  if (SCOPES.indexOf(scope) === -1) {
    throw new StorageResolverError("unknown-scope", `unknown scope "${scope}"`);
  }
  const ctx = context || {};
  const system = path.resolve(ctx.systemDirectory || defaultSystemDirectory());
  const needsSite = scope === "site" || scope === "siteData";
  const siteDirectory = siteDirectoryOf(ctx.site);
  if (needsSite && !siteDirectory) {
    throw new StorageResolverError(
      "site-required",
      `scope "${scope}" needs a site`,
    );
  }
  let directory;
  if (scope === "site") {
    directory = path.join(path.resolve(siteDirectory), "_config");
  } else if (scope === "siteData") {
    const uuid = siteUuidOf(ctx.site);
    if (!SITE_UUID_PATTERN.test(uuid)) {
      throw new StorageResolverError(
        "invalid-site-uuid",
        "the site id cannot name a storage folder",
      );
    }
    directory = path.join(system, "siteData", uuid);
  } else if (scope === "user") {
    // one folder today; HAXiam resolves it per user later without
    // changing callers
    directory = path.join(system, "user");
  } else {
    directory = system;
  }
  const isPrivate = PRIVATE_SCOPES.indexOf(scope) !== -1;
  if (
    isPrivate &&
    siteDirectory &&
    isInside(realPathOf(directory), realPathOf(siteDirectory))
  ) {
    throw new StorageResolverError(
      "private-inside-site",
      `private scope "${scope}" would be stored inside the site folder`,
    );
  }
  if (scope === "siteData" && claimedByAnother(directory, siteDirectory)) {
    throw claimedError();
  }
  return { scope, directory, public: !isPrivate };
}

const OWNER_FILE_NAME = ".haxcms-owner.json";

// the same folder, whatever way each path names it
function sameFolder(a, b) {
  return realPathOf(a) === realPathOf(b);
}

// the site folder a siteData folder is recorded for, or null
function recordedOwner(siteDataDirectory) {
  try {
    const record = JSON.parse(
      fs.readFileSync(path.join(siteDataDirectory, OWNER_FILE_NAME), "utf8"),
    );
    return record && typeof record.directory === "string" && record.directory
      ? record.directory
      : null;
  } catch {
    return null;
  }
}

// true when another site folder that still exists holds this site's id
function claimedByAnother(siteDataDirectory, siteDirectory) {
  const owner = recordedOwner(siteDataDirectory);
  if (owner === null || sameFolder(owner, siteDirectory)) {
    return false;
  }
  try {
    return fs.statSync(owner).isDirectory();
  } catch {
    return false;
  }
}

function claimedError() {
  return new StorageResolverError(
    "site-id-claimed",
    "another site already uses this site's id; this site needs an id of its own",
  );
}

/**
 * Record a site folder as the owner of its siteData folder. Storage calls
 * this once it holds the site's lock, so two folders with one id cannot
 * both become the owner.
 * @param {object} site
 * @param {object} context as for resolveStorage
 */
function claimSiteData(site, context = {}) {
  const { directory } = resolveStorage(
    "siteData",
    Object.assign({}, context, { site }),
  );
  const siteDirectory = path.resolve(siteDirectoryOf(site));
  const owner = recordedOwner(directory);
  if (owner !== null && sameFolder(owner, siteDirectory)) {
    return;
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const record = path.join(directory, OWNER_FILE_NAME);
  const temp = `${record}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(
      temp,
      `${JSON.stringify({ directory: siteDirectory }, null, 2)}\n`,
      { flag: "wx", mode: 0o600 },
    );
    fs.renameSync(temp, record);
  } catch (e) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // never made
    }
    throw e;
  }
}

// a location is a plain relative path: no empty, "." or ".." segment
function locationSegments(relativePath) {
  const location = String(relativePath == null ? "" : relativePath);
  const segments = location.split("/");
  if (
    location === "" ||
    location.includes("\0") ||
    location.includes("\\") ||
    /^[A-Za-z]:/.test(location) ||
    segments.some((s) => s === "" || s === "." || s === "..")
  ) {
    throw new StorageResolverError(
      "unsafe-path",
      "a storage location is a relative path inside its scope",
    );
  }
  return segments;
}

/**
 * The file at relativePath under the folder a scope resolves to. The only
 * way storage turns a location into a file.
 * @param {string} scope site | siteData | system | user
 * @param {string} relativePath "/"-separated, relative to the scope folder
 * @param {object} context as for resolveStorage
 * @returns {string} the absolute path
 */
function pathIn(scope, relativePath, context = {}) {
  const resolved = resolveStorage(scope, context);
  const segments = locationSegments(relativePath);
  const target = path.join(resolved.directory, ...segments);
  if (scope === "site") {
    // walk from the site folder down: _config, each folder, the file
    let current = path.resolve(siteDirectoryOf((context || {}).site));
    for (const segment of ["_config", ...segments]) {
      current = path.join(current, segment);
      let stat;
      try {
        stat = fs.lstatSync(current);
      } catch (e) {
        if (e && e.code === "ENOENT") {
          break;
        }
        throw e;
      }
      if (stat.isSymbolicLink()) {
        throw new StorageResolverError(
          "unsafe-path",
          "a link inside a site's _config is never followed",
        );
      }
    }
  }
  return target;
}

module.exports = {
  resolveStorage,
  pathIn,
  claimSiteData,
  OWNER_FILE_NAME,
  StorageResolverError,
  SCOPES,
  PRIVATE_SCOPES,
  SITE_UUID_PATTERN,
  siteUuidOf,
  siteDirectoryOf,
};
