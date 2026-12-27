const fs = require("fs");
const path = require("path");
const JSONOutlineSchema = require("./JSONOutlineSchema.js");
const { SITE_UUID_PATTERN } = require("./pageCheckStatus.js");

/**
 * What Reports (Insights) keeps per site (haxtheweb/issues#3574): the
 * settings people changed, and the totals of past scans.
 *
 * The scan itself runs in the browser (insights-analyzer.js), never here.
 * After a whole-site scan the browser sends its totals; this file keeps one
 * set per day so Reports can show what changed. Nothing here is needed to
 * run a scan, and no server-side scheduler or CLI is involved.
 *
 * Invariants:
 * - The record lives in the private config cascade, outside the site folder:
 *   <config>/siteData/<siteUuid>/insights.json. A clone, commit or static
 *   build of the site never carries it, and saveOutline never touches it.
 * - The site UUID is the only part of the path that comes from data, and it
 *   must match SITE_UUID_PATTERN.
 * - Only the settings in SETTINGS are stored, each a whole number within its
 *   range. A setting that is not stored means "the default", which the
 *   front end's rules own.
 * - Only the totals in TOTALS are stored: whole numbers, no page titles,
 *   addresses or people. One entry per UTC day, at most MAX_SCANS.
 * - A write is atomic (JSONOutlineSchema.writeFileAtomic): a failed write
 *   leaves the previous record as it was.
 * Mirrors haxcms-php lib/InsightsStore.php.
 */

const FILE_NAME = "insights.json";
const MAX_SCANS = 400;
const MAX_TOTAL = 1000000000;
const DAY = 86400;

// name: [lowest, highest]
const SETTINGS = {
  longPageParagraphs: [1, 500],
  paragraphsPerHeadingWarn: [1, 100],
  thinMaxWords: [1, 5000],
  ageWarningYears: [1, 50],
  ageDangerYears: [1, 50],
  // the bell reminds about pages not saved for this many days; not stored = off
  reminderDays: [30, 3650],
  // Reports scans again when the last one is this many days old; not stored = off
  rescanDays: [1, 365],
  // outside links are checked again when the last answer is this many days old,
  // and the bell says which stopped working; not stored = off
  linkRecheckDays: [1, 365],
};

// name: highest
const TOTALS = {
  pages: MAX_TOTAL,
  words: MAX_TOTAL,
  paragraphs: MAX_TOTAL,
  images: MAX_TOTAL,
  videos: MAX_TOTAL,
  accessibilityErrors: MAX_TOTAL,
  fix: MAX_TOTAL,
  check: MAX_TOTAL,
  score: 100,
};

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function has(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function inRange(value, range) {
  return Number.isInteger(value) && value >= range[0] && value <= range[1];
}

/** Where a site's record lives, or null when the UUID cannot be used. */
function recordPath(configDirectory, siteUuid) {
  const uuid = String(siteUuid || "");
  if (!configDirectory || !SITE_UUID_PATTERN.test(uuid)) {
    return null;
  }
  return path.join(configDirectory, "siteData", uuid, FILE_NAME);
}

function cleanSettings(raw) {
  const settings = {};
  Object.keys(SETTINGS).forEach((key) => {
    if (isObject(raw) && has(raw, key) && inRange(raw[key], SETTINGS[key])) {
      settings[key] = raw[key];
    }
  });
  return settings;
}

function cleanScan(raw) {
  if (!isObject(raw) || !Number.isInteger(raw.at) || raw.at <= 0) {
    return null;
  }
  const scan = { at: raw.at };
  Object.keys(TOTALS).forEach((key) => {
    if (has(raw, key) && inRange(raw[key], [0, TOTALS[key]])) {
      scan[key] = raw[key];
    }
  });
  return scan;
}

/**
 * The stored record, or an empty one when there is none or it cannot be
 * read: { version, settings, scans }, scans oldest first.
 */
function readRecord(configDirectory, siteUuid) {
  const file = recordPath(configDirectory, siteUuid);
  let data = null;
  if (file && fs.existsSync(file)) {
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      // an unreadable record is treated as none; the next write replaces it
    }
  }
  const raw = isObject(data) ? data : {};
  return {
    version: 1,
    settings: cleanSettings(raw.settings),
    scans: (Array.isArray(raw.scans) ? raw.scans : [])
      .map(cleanScan)
      .filter(Boolean)
      .slice(-MAX_SCANS),
  };
}

function writeRecord(configDirectory, siteUuid, record) {
  const file = recordPath(configDirectory, siteUuid);
  if (!file) {
    throw new Error("site has no usable id for insights");
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  JSONOutlineSchema.writeFileAtomic(file, JSON.stringify(record, null, 2));
  return record;
}

/**
 * Check a settings change: { <setting>: whole number, or null for the
 * default }. Answers { error } or { changes }.
 */
function validateSettings(body) {
  const changes = isObject(body) ? body.settings : null;
  if (!isObject(changes) || Object.keys(changes).length === 0) {
    return { error: "settings is required" };
  }
  const bad = Object.keys(changes).find(
    (key) =>
      !has(SETTINGS, key) ||
      (changes[key] !== null && !inRange(changes[key], SETTINGS[key])),
  );
  if (bad !== undefined) {
    return {
      error: has(SETTINGS, bad)
        ? `invalid ${bad} value (a whole number from ${SETTINGS[bad][0]} to ${SETTINGS[bad][1]}, or null for the default)`
        : "invalid settings value (unknown setting)",
    };
  }
  return { changes };
}

/** Save checked setting changes. Answers the record, or { error }. */
function saveSettings(configDirectory, siteUuid, changes) {
  const record = readRecord(configDirectory, siteUuid);
  const next = { ...record.settings };
  Object.keys(changes).forEach((key) => {
    if (changes[key] === null) {
      delete next[key];
    } else {
      next[key] = changes[key];
    }
  });
  if (
    has(next, "ageWarningYears") &&
    has(next, "ageDangerYears") &&
    next.ageDangerYears < next.ageWarningYears
  ) {
    return {
      error: "invalid ageDangerYears value (lower than ageWarningYears)",
    };
  }
  record.settings = cleanSettings(next);
  return writeRecord(configDirectory, siteUuid, record);
}

/** Check a scan's totals. Answers { error } or { totals }. */
function validateScan(body) {
  const raw = isObject(body) ? body.totals : null;
  if (!isObject(raw)) {
    return { error: "totals is required" };
  }
  const bad = Object.keys(raw).find(
    (key) => !has(TOTALS, key) || !inRange(raw[key], [0, TOTALS[key]]),
  );
  if (bad !== undefined) {
    return {
      error: has(TOTALS, bad)
        ? `invalid ${bad} value (a whole number from 0 to ${TOTALS[bad]})`
        : "invalid totals value (unknown total)",
    };
  }
  if (!has(raw, "pages")) {
    return { error: "invalid totals value (pages is required)" };
  }
  return { totals: raw };
}

/** Keep a scan's checked totals; a later scan on the same UTC day replaces it. */
function addScan(configDirectory, siteUuid, totals, now) {
  const at = Number.isInteger(now) ? now : Math.floor(Date.now() / 1000);
  const record = readRecord(configDirectory, siteUuid);
  const day = Math.floor(at / DAY);
  record.scans = record.scans
    .filter((scan) => Math.floor(scan.at / DAY) !== day)
    .concat([cleanScan({ ...totals, at })])
    .sort((a, b) => a.at - b.at)
    .slice(-MAX_SCANS);
  return writeRecord(configDirectory, siteUuid, record);
}

/**
 * How many published pages were last saved more than `days` ago. A page with
 * no usable date is not counted.
 */
function stalePages(items, days, now) {
  const before = now - days * DAY;
  return (Array.isArray(items) ? items : []).filter((item) => {
    const metadata = item && isObject(item.metadata) ? item.metadata : {};
    // older sites hold the date as a string of digits
    const updated = /^\d{1,15}$/.test(String(metadata.updated))
      ? Number(metadata.updated)
      : 0;
    return metadata.published !== false && updated > 0 && updated < before;
  }).length;
}

module.exports = {
  SETTINGS,
  TOTALS,
  MAX_SCANS,
  recordPath,
  readRecord,
  validateSettings,
  saveSettings,
  validateScan,
  addScan,
  stalePages,
};
