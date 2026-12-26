const fs = require("fs");
const path = require("path");
const JSONOutlineSchema = require("./JSONOutlineSchema.js");
const { SITE_UUID_PATTERN } = require("./pageCheckStatus.js");

/**
 * The last answer for each outside link of a site (haxtheweb/issues#3574), so
 * Reports can say which ones stopped working, and since when.
 *
 * linkChecker.js makes the checks and forgets them after half an hour; this
 * file keeps what they found.
 *
 * Invariants:
 * - The record lives in the private config cascade, outside the site folder:
 *   <config>/siteData/<siteUuid>/links.json. A clone, commit or static build
 *   of the site never carries it, and saveOutline never touches it.
 * - The site UUID is the only part of the path that comes from data, and it
 *   must match SITE_UUID_PATTERN.
 * - Only links that are in the site's pages are kept: every write drops the
 *   others. A link that was not reached (deferred) keeps its last answer.
 * - brokeAt is set only on a link that answered before and now does not. A
 *   link that never worked is broken, but it did not stop working.
 * - When nothing in a check answered, over more than one host, this server is
 *   more likely offline than every site gone: the links are broken for now,
 *   but none of them is said to have stopped working.
 * - A write is atomic (JSONOutlineSchema.writeFileAtomic): a failed write
 *   leaves the previous record as it was.
 * Mirrors haxcms-php lib/LinkRecord.php.
 */

const FILE_NAME = "links.json";
const MAX_LINKS = 5000;
const STATES = ["ok", "redirected", "check", "broken", "skipped"];
const NOT_ANSWERS = ["deferred", "not-in-site"];

function recordPath(configDirectory, siteUuid) {
  const uuid = String(siteUuid || "");
  if (!configDirectory || !SITE_UUID_PATTERN.test(uuid)) {
    return null;
  }
  return path.join(configDirectory, "siteData", uuid, FILE_NAME);
}

function cleanEntry(raw) {
  if (
    !raw ||
    typeof raw !== "object" ||
    typeof raw.href !== "string" ||
    raw.href === "" ||
    !STATES.includes(raw.state) ||
    !Number.isInteger(raw.checked)
  ) {
    return null;
  }
  const entry = {
    href: raw.href,
    state: raw.state,
    reason: typeof raw.reason === "string" ? raw.reason : "",
    status: Number.isInteger(raw.status) ? raw.status : null,
    finalUrl: typeof raw.finalUrl === "string" ? raw.finalUrl : "",
    checked: raw.checked,
  };
  if (entry.state === "broken" && Number.isInteger(raw.brokeAt)) {
    entry.brokeAt = raw.brokeAt;
  }
  return entry;
}

/** The stored answers, oldest check first: [{ href, state, ..., checked }]. */
function readLinks(configDirectory, siteUuid) {
  const file = recordPath(configDirectory, siteUuid);
  if (!file || !fs.existsSync(file)) {
    return [];
  }
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return (data && Array.isArray(data.links) ? data.links : [])
      .map(cleanEntry)
      .filter(Boolean);
  } catch {
    // an unreadable record is treated as none; the next check replaces it
    return [];
  }
}

function writeLinks(configDirectory, siteUuid, links) {
  const file = recordPath(configDirectory, siteUuid);
  if (!file) {
    throw new Error("site has no usable id for link checks");
  }
  const kept = links
    .slice()
    .sort((a, b) => a.checked - b.checked || (a.href < b.href ? -1 : 1))
    .slice(-MAX_LINKS);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  JSONOutlineSchema.writeFileAtomic(
    file,
    JSON.stringify({ version: 1, links: kept }, null, 2),
  );
  return kept;
}

function hostOf(href) {
  try {
    return new URL(href, "https://unknown.invalid").host;
  } catch {
    return "";
  }
}

/** Whether a check looks like this server had no connection. */
function looksOffline(rows) {
  return (
    rows.every((row) => row.status === null) &&
    new Set(rows.map((row) => hostOf(row.href))).size > 1
  );
}

/**
 * Put a check's rows over the stored answers.
 * @param {Array} links stored answers
 * @param {Array} rows linkChecker results
 * @param {Function} inSite (href) => whether a page of the site has it
 */
function mergeRows(links, rows, inSite) {
  const byHref = new Map();
  links.forEach((entry) => {
    if (inSite(entry.href)) {
      byHref.set(entry.href, entry);
    }
  });
  const offline = looksOffline(rows.filter((row) => row.checkedAt));
  rows.forEach((row) => {
    const at = row.checkedAt ? Math.floor(Date.parse(row.checkedAt) / 1000) : 0;
    if (!at || NOT_ANSWERS.includes(row.reason) || !inSite(row.href)) {
      return;
    }
    const before = byHref.get(row.href);
    if (before && before.checked > at) {
      return;
    }
    const entry = cleanEntry({
      href: row.href,
      state: row.state,
      reason: row.reason,
      status: row.status,
      finalUrl: row.finalUrl,
      checked: at,
    });
    if (!entry) {
      return;
    }
    if (entry.state === "broken" && before) {
      if (before.state === "broken") {
        if (before.brokeAt) {
          entry.brokeAt = before.brokeAt;
        }
      } else if (before.state !== "skipped" && !offline) {
        entry.brokeAt = at;
      }
    }
    byHref.set(row.href, entry);
  });
  return Array.from(byHref.values());
}

/** Merge a check's rows into the stored answers and save. Answers them all. */
function updateLinks(configDirectory, siteUuid, rows, inSite) {
  return writeLinks(
    configDirectory,
    siteUuid,
    mergeRows(readLinks(configDirectory, siteUuid), rows, inSite),
  );
}

/** Links that worked and stopped: { count, newest } (unix time of the newest). */
function stoppedWorking(links) {
  const stopped = links.filter((entry) => entry.brokeAt);
  return {
    count: stopped.length,
    newest: stopped.reduce((n, entry) => Math.max(n, entry.brokeAt), 0),
  };
}

/** An answer as the API gives it, in the shape of a check's rows. */
function toRow(entry) {
  return {
    href: entry.href,
    state: entry.state,
    reason: entry.reason,
    status: entry.status,
    finalUrl: entry.finalUrl,
    checkedAt: new Date(entry.checked * 1000).toISOString(),
    brokeAt: entry.brokeAt
      ? new Date(entry.brokeAt * 1000).toISOString()
      : null,
  };
}

module.exports = {
  MAX_LINKS,
  recordPath,
  readLinks,
  writeLinks,
  mergeRows,
  updateLinks,
  stoppedWorking,
  toRow,
};
