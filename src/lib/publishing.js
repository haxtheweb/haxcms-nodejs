"use strict";

// A site's publishing settings: its Waypoint wiring (haxtheweb/issues#3483,
// #3422). Which Waypoints the site is set up with, whether each is locked by
// the install or optional, whether an optional one is on, and what each last
// reported (status, address, job). Spec and conformance cases
// (publishing.json):
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#publishing-the-publishing-entity
// Waypoint names follow waypoint-schema (<supplier machineName>#<id>).
// Kept identical in haxcms-php (HAXCMSPublishing.php).
//
// Invariants:
// - the record is stored only through ConfigStorage at siteData scope
//   (<system _config>/siteData/<site uuid>/publishing.json): private, never
//   in the site folder, cloned, published or served as a file, written
//   atomically inside the site write lock;
// - it never holds a credential: sign-ins stay with each Waypoint supplier,
//   and an address that carries a user name or password is refused;
// - labels (name, icon, destination, access) are not stored; they come from
//   the supplier when shown, so they can't go stale or be spoofed here;
// - the site API (save) can turn optional Waypoints on and off, add or
//   remove optional ones and record results, but can't add, change or
//   remove a locked one (waypoint-locked); only the install side
//   (setLocked) writes locked Waypoints;
// - nothing is written unless every rule holds: unique well-formed names,
//   locked ones on and set by the install or a Kit, http(s) addresses, and
//   a canonical Waypoint that is listed and on.

const EntityRegistry = require("./EntityRegistry.js");
const ConfigStorage = require("./ConfigStorage.js");
const { systemConfigStorage } = require("./systemConfigStore.js");

const KEY = "publishing";
// waypoint-schema's own rules: a supplier machineName
// (waypoint-supplier.schema.json), # and a Waypoint id
const WAYPOINT =
  /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?#[a-z0-9][a-z0-9-]{0,62}$/;
// waypoint-schema's job id (job.schema.json)
const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;
const SETTING_FIELDS = ["waypoint", "mode", "setBy", "on"];

class PublishingError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "PublishingError";
    this.code = code;
    this.status = code === "waypoint-locked" ? 409 : 400;
  }
}

const isObject = (value) =>
  !!value && typeof value === "object" && !Array.isArray(value);

// Security (SEC-SANITIZE): an address is shown as a link, so it is an
// http(s) address or nothing; one that carries a user name or password is
// refused, so a credential can never be stored here.
function isSafeAddress(value) {
  if (typeof value !== "string" || value === "") {
    return false;
  }
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}

// an RFC 3339 date-time that names a real day and time
function isDateTime(value) {
  const m = typeof value === "string" ? DATE_TIME.exec(value) : null;
  if (!m) {
    return false;
  }
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= days[month - 1] &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    Number(m[7] || 0) <= 23 &&
    Number(m[8] || 0) <= 59
  );
}

// the rules beyond the value schema; null when the document keeps them
function publishingProblem(doc) {
  const waypoints = doc.waypoints;
  const seen = new Set();
  for (let i = 0; i < waypoints.length; i++) {
    const row = waypoints[i];
    const where = `waypoint ${i + 1}`;
    if (!WAYPOINT.test(row.waypoint)) {
      return `${where} is not named <supplier>#<id>`;
    }
    if (seen.has(row.waypoint)) {
      return `${where} (${row.waypoint}) is listed twice`;
    }
    seen.add(row.waypoint);
    if (row.mode === "locked" && row.on !== true) {
      return `${where} is locked, so it is on`;
    }
    if (row.mode === "locked" && row.setBy === "site") {
      return `${where} is locked, so it is set by the install or a Kit`;
    }
    if (row.address != null && !isSafeAddress(row.address)) {
      return `${where} has an address that is not a plain http or https address`;
    }
    if (row.job != null && !JOB_ID.test(row.job)) {
      return `${where} has a job id that is not a waypoint-schema job id`;
    }
    if (row.updated != null && !isDateTime(row.updated)) {
      return `${where} has an updated that is not a date-time`;
    }
  }
  if (doc.canonical != null) {
    const row = waypoints.find((w) => w.waypoint === doc.canonical);
    if (!row) {
      return "the canonical Waypoint is not listed";
    }
    if (row.on !== true) {
      return "the canonical Waypoint is not on";
    }
  }
  return null;
}

function checkDocument(doc) {
  const problem = publishingProblem(doc);
  if (problem) {
    throw new PublishingError("invalid-publishing", problem);
  }
}

function storageFor(site) {
  const definition = new EntityRegistry(site).getDefinition("publishing");
  const id =
    site && site.manifest && site.manifest.id != null
      ? String(site.manifest.id)
      : site && site.id != null
        ? String(site.id)
        : "";
  return new ConfigStorage(definition, {
    site: { siteDirectory: site.siteDirectory, id },
  });
}

// a document with every optional field present, so both backends store the
// same bytes whatever a caller left out
function normalize(doc) {
  const rows =
    isObject(doc) && Array.isArray(doc.waypoints) ? doc.waypoints : [];
  return {
    waypoints: rows.filter(isObject).map((row) => ({
      waypoint: row.waypoint,
      mode: row.mode,
      setBy: row.setBy,
      on: row.on,
      status: row.status === undefined ? null : row.status,
      address: row.address === undefined ? null : row.address,
      job: row.job === undefined ? null : row.job,
      updated: row.updated === undefined ? null : row.updated,
    })),
    canonical:
      isObject(doc) && doc.canonical !== undefined ? doc.canonical : null,
  };
}

const EMPTY = { waypoints: [], canonical: null };

function settingsOf(row) {
  const out = {};
  for (const field of SETTING_FIELDS) {
    out[field] = row[field];
  }
  return out;
}

/**
 * Save a site's publishing settings from the site API (the Workbench,
 * Site settings). Locked Waypoints keep their settings and stay listed
 * (waypoint-locked otherwise); their reported fields may be updated.
 * @param {object} site a HAXCMSSite
 * @param {object} doc { waypoints, canonical }
 * @returns {Promise<object>} the stored document
 */
async function save(site, doc) {
  const storage = storageFor(site);
  // the value schema first (invalid-document), then the publishing rules
  storage.prepare(KEY, doc);
  const next = normalize(doc);
  checkDocument(next);
  let stored = null;
  await storage.update(KEY, (current) => {
    const before = current ? normalize(current) : EMPTY;
    for (const row of before.waypoints) {
      if (row.mode !== "locked") {
        continue;
      }
      const after = next.waypoints.find((w) => w.waypoint === row.waypoint);
      if (
        !after ||
        JSON.stringify(settingsOf(after)) !== JSON.stringify(settingsOf(row))
      ) {
        throw new PublishingError(
          "waypoint-locked",
          `${row.waypoint} is set up by the install and can't be changed or removed here`,
        );
      }
    }
    for (const row of next.waypoints) {
      const was = before.waypoints.find((w) => w.waypoint === row.waypoint);
      if (row.mode === "locked" && (!was || was.mode !== "locked")) {
        throw new PublishingError(
          "waypoint-locked",
          `${row.waypoint} can only be locked by the install`,
        );
      }
    }
    stored = next;
    return next;
  });
  return stored;
}

/**
 * Set the Waypoints the install locks for this site (HAXiam, a supplier):
 * the install side, never the site API. Every locked Waypoint is replaced by
 * the given list; optional ones and every reported field are kept, and an
 * optional Waypoint the install now locks becomes locked.
 * @param {object} site a HAXCMSSite
 * @param {object[]} locked [{ waypoint, setBy }] setBy install or kit
 * @returns {Promise<object>} the stored document
 */
async function setLocked(site, locked) {
  const storage = storageFor(site);
  const list = Array.isArray(locked) ? locked : [];
  let stored = null;
  await storage.update(KEY, (current) => {
    const before = current ? normalize(current) : EMPTY;
    const waypoints = [];
    for (const item of list) {
      const was = before.waypoints.find(
        (w) => isObject(item) && w.waypoint === item.waypoint,
      );
      waypoints.push({
        waypoint: isObject(item) ? item.waypoint : item,
        mode: "locked",
        setBy: isObject(item) && item.setBy === "kit" ? "kit" : "install",
        on: true,
        status: was ? was.status : null,
        address: was ? was.address : null,
        job: was ? was.job : null,
        updated: was ? was.updated : null,
      });
    }
    for (const row of before.waypoints) {
      if (
        row.mode === "optional" &&
        !waypoints.some((w) => w.waypoint === row.waypoint)
      ) {
        waypoints.push(row);
      }
    }
    const next = { waypoints, canonical: before.canonical };
    if (
      next.canonical != null &&
      !waypoints.some((w) => w.waypoint === next.canonical && w.on)
    ) {
      next.canonical = null;
    }
    storage.prepare(KEY, next);
    checkDocument(next);
    stored = next;
    return next;
  });
  return stored;
}

/**
 * Lock the Waypoints this install sets up for every new site: the
 * lockedWaypoints system setting (<systemConfig>/settings/lockedWaypoints.json,
 * { "lockedWaypoints": ["<supplier>#<id>", ...] }). createSite calls it; no
 * setting means nothing is locked and nothing is written. A name that breaks
 * the rules is left out and reported, so one typo never drops the others.
 * @param {object} site a HAXCMSSite
 * @param {object} haxcms the HAXCMS instance (its configDirectory)
 * @returns {Promise<object[]>} what was left out, [{ type, id, reason }]
 */
async function applyInstallLocks(site, haxcms) {
  const warnings = [];
  const doc = systemConfigStorage(haxcms).read("lockedWaypoints");
  const list =
    isObject(doc) && Array.isArray(doc.lockedWaypoints)
      ? doc.lockedWaypoints
      : [];
  const names = [];
  for (const name of list) {
    if (typeof name !== "string" || !WAYPOINT.test(name)) {
      warnings.push({
        type: "waypoint",
        id: typeof name === "string" ? name.slice(0, 317) : "",
        reason: "invalid-name",
      });
    } else if (!names.includes(name)) {
      names.push(name);
    }
  }
  if (names.length > 0) {
    try {
      await setLocked(
        site,
        names.map((waypoint) => ({ waypoint, setBy: "install" })),
      );
    } catch (e) {
      if (!e || typeof e.code !== "string") {
        throw e;
      }
      warnings.push({
        type: "waypoint",
        id: "lockedWaypoints",
        reason: e.code,
      });
    }
  }
  return warnings;
}

/** The stored document, or null. */
function load(site) {
  const doc = storageFor(site).read(KEY);
  return doc ? normalize(doc) : null;
}

/** The site's settings, empty when it has none. */
function settingsFor(site) {
  return load(site) || { waypoints: [], canonical: null };
}

module.exports = {
  KEY,
  PublishingError,
  applyInstallLocks,
  isSafeAddress,
  load,
  save,
  setLocked,
  settingsFor,
};
