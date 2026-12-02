const fs = require("fs");
const path = require("path");
const JSONOutlineSchema = require("./JSONOutlineSchema.js");

/**
 * Page check status kept per site, for the workbench (haxtheweb/issues#3455).
 *
 * Page check runs in the browser (insights-analyzer.js), never here. The
 * editor reports a page's counts after it saves, and a site Insights scan
 * reports every page it scanned (POST x/api/v1/site/page-check). This file
 * stores those reports and rolls them up for listSites.
 *
 * Invariants:
 * - The record lives in the private config cascade, outside the site
 *   folder: <config>/siteData/<siteUuid>/page-check.json. A clone, commit
 *   or static build of the site never carries it, and saveOutline never
 *   touches it.
 * - The site UUID is the only part of the path that comes from data, and it
 *   must match SITE_UUID_PATTERN, so the record can never resolve outside
 *   <config>/siteData.
 * - Only ids of pages in the site's outline are stored or counted; counts
 *   are whole numbers from 0 to MAX_COUNT.
 * - A write is atomic (JSONOutlineSchema.writeFileAtomic): a failed write
 *   leaves the previous record as it was.
 * Mirrors haxcms-php lib/PageCheckStatus.php.
 */

const SITE_UUID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_COUNT = 100000;
const SOURCES = ["save", "insights"];
const FILE_NAME = "page-check.json";

function emptyRecord() {
  return { version: 1, pages: {} };
}

/**
 * Where a site's record lives, or null when the UUID cannot be used.
 */
function recordPath(configDirectory, siteUuid) {
  const uuid = String(siteUuid || "");
  if (!configDirectory || !SITE_UUID_PATTERN.test(uuid)) {
    return null;
  }
  return path.join(configDirectory, "siteData", uuid, FILE_NAME);
}

/**
 * The stored record, or an empty one when there is none or it cannot be read.
 */
function readRecord(configDirectory, siteUuid) {
  const file = recordPath(configDirectory, siteUuid);
  if (!file || !fs.existsSync(file)) {
    return emptyRecord();
  }
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      data &&
      typeof data === "object" &&
      data.pages &&
      typeof data.pages === "object" &&
      !Array.isArray(data.pages)
    ) {
      return { version: 1, pages: data.pages };
    }
  } catch {
    // an unreadable record is treated as none; the next report replaces it
  }
  return emptyRecord();
}

function toCount(value) {
  if (typeof value === "boolean") {
    return 0;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    return 0;
  }
  return Math.min(MAX_COUNT, Math.floor(n));
}

function itemIds(items) {
  const ids = new Set();
  (Array.isArray(items) ? items : []).forEach((item) => {
    if (item && item.id) {
      ids.add(String(item.id));
    }
  });
  return ids;
}

/**
 * Check a report body. Answers { error } or { source, pages } where pages
 * holds only ids found in the outline.
 */
function validateReport(body, items) {
  const data = body && typeof body === "object" ? body : {};
  const source = data.source === undefined ? "save" : data.source;
  if (!SOURCES.includes(source)) {
    return { error: "invalid source value (save or insights)" };
  }
  const pages = data.pages;
  if (!pages || typeof pages !== "object" || Array.isArray(pages)) {
    return { error: "pages is required" };
  }
  const known = itemIds(items);
  const kept = {};
  Object.keys(pages).forEach((id) => {
    const entry = pages[id];
    if (!known.has(id) || !entry || typeof entry !== "object") {
      return;
    }
    kept[id] = { fix: toCount(entry.fix), check: toCount(entry.check) };
  });
  if (Object.keys(kept).length === 0) {
    return { error: "invalid pages value (no page of this site)" };
  }
  return { source: source, pages: kept };
}

/**
 * Store a validated report, merged over what is stored. Answers the record.
 * Throws when the record cannot be written; the previous record is kept.
 */
function writeReport(configDirectory, siteUuid, report, now) {
  const file = recordPath(configDirectory, siteUuid);
  if (!file) {
    throw new Error("site has no usable id for page check status");
  }
  const record = readRecord(configDirectory, siteUuid);
  const checked = Number.isFinite(now) ? now : Math.floor(Date.now() / 1000);
  Object.keys(report.pages).forEach((id) => {
    record.pages[id] = {
      fix: report.pages[id].fix,
      check: report.pages[id].check,
      checked: checked,
      source: report.source,
    };
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  JSONOutlineSchema.writeFileAtomic(file, JSON.stringify(record, null, 2));
  return record;
}

/**
 * Roll a record up over the pages still in the outline. Answers null when
 * none of them has been checked.
 */
function summarize(record, items) {
  const pages = record && record.pages ? record.pages : {};
  const known = itemIds(items);
  let fix = 0;
  let check = 0;
  let pagesChecked = 0;
  let checked = 0;
  known.forEach((id) => {
    const entry = pages[id];
    if (!entry || typeof entry !== "object") {
      return;
    }
    pagesChecked++;
    fix += toCount(entry.fix);
    check += toCount(entry.check);
    const when = typeof entry.checked === "boolean" ? 0 : Number(entry.checked);
    if (Number.isFinite(when) && when > 0) {
      checked = Math.max(checked, Math.floor(when));
    }
  });
  if (pagesChecked === 0) {
    return null;
  }
  return {
    state: fix > 0 ? "fix" : check > 0 ? "check" : "clear",
    fix: fix,
    check: check,
    pagesChecked: pagesChecked,
    pagesTotal: known.size,
    checked: checked,
  };
}

module.exports = {
  SITE_UUID_PATTERN,
  MAX_COUNT,
  recordPath,
  readRecord,
  validateReport,
  writeReport,
  summarize,
};
