"use strict";

// Old page addresses that still work (haxtheweb/issues#3580): the redirects
// entity, where a path leads, and what a moved page leaves behind.
// Spec and conformance cases (redirects.json):
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#redirects-the-redirects-entity
// Kept identical in haxcms-php (SiteRedirects.php).
//
// Invariants:
// - redirects are stored only through ConfigStorage at site scope
//   (<site>/_config/settings/redirects.json). The file is public, so an entry never
//   says who made it or when;
// - an automatic redirect names a page of the same site by its id, never an
//   address, so it can't leave the site and never makes a chain;
// - an address that leaves the site is http(s) with a plain host, and only
//   ever comes from what was stored, never from the request;
// - a page always wins over a redirect at its address;
// - a redirect to a page that is unpublished or gone answers exactly as no
//   redirect does, so it never says that the page exists.

const EntityRegistry = require("./EntityRegistry.js");
const ConfigStorage = require("./ConfigStorage.js");

const KEY = "redirects";
const SOURCES = ["auto", "import", "manual"];
const MAX_ENTRIES = 1000;
const MAX_PATH_LENGTH = 512;
// a config document holds 262144 bytes; every entry is counted as its text
// plus more than its JSON around it takes
const MAX_BYTES = 240000;
const ENTRY_BYTES = 100;

const NOT_IN_A_PATH = /[\u0000-\u001f\u007f\\?#<>"]/;
const HTTP_URL =
  /^https?:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:[/?#][^\u0000-\u0020\u007f"<>\\]*)?$/i;

class RedirectsError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "RedirectsError";
    this.code = code;
    this.status = 400;
  }
}

const isObject = (value) =>
  !!value && typeof value === "object" && !Array.isArray(value);

const isText = (value) => typeof value === "string" && value !== "";

/**
 * A page address as redirects keep it: without its outer slashes.
 * @param {string} value
 * @returns {string|null} null when it can't be the address of a page
 */
function normalizePath(value) {
  if (typeof value !== "string" || NOT_IN_A_PATH.test(value)) {
    return null;
  }
  const path = value.replace(/^\//, "").replace(/\/$/, "");
  if (path === "" || [...path].length > MAX_PATH_LENGTH) {
    return null;
  }
  const segments = path.split("/");
  if (
    segments[0] === "files" ||
    segments[0].startsWith("_") ||
    segments[0].startsWith(".") ||
    segments.some((s) => s === "" || s === "." || s === ".." || s === "x")
  ) {
    return null;
  }
  return path;
}

/** The path a request asks for: decoded once, then as normalizePath. */
function pathFromRequest(value) {
  try {
    return normalizePath(decodeURIComponent(String(value)));
  } catch {
    // not valid percent-encoding
    return null;
  }
}

/** The rule one entry breaks, or null. */
function entryProblem(entry) {
  if (!isObject(entry) || !SOURCES.includes(entry.source)) {
    return "is not a redirect";
  }
  if (!isText(entry.from) || normalizePath(entry.from) !== entry.from) {
    return "has a path that is not a page's address";
  }
  const toItem = entry.item !== undefined;
  if (toItem === (entry.url !== undefined)) {
    return "leads to a page or to an address, one of them";
  }
  if (toItem) {
    return isText(entry.item) ? null : "does not name a page";
  }
  if (entry.source === "auto") {
    return "is automatic, so it leads to a page";
  }
  return typeof entry.url === "string" && HTTP_URL.test(entry.url)
    ? null
    : "has an address that is not http or https";
}

/** Throws invalid-redirects when the list breaks a rule. */
function checkRedirects(redirects) {
  const seen = new Set();
  redirects.forEach((entry, i) => {
    const problem = seen.has(entry.from)
      ? "has a path that is there already"
      : entryProblem(entry);
    if (problem) {
      throw new RedirectsError(
        "invalid-redirects",
        `redirect ${i + 1} ${problem}`,
      );
    }
    seen.add(entry.from);
  });
}

function storageFor(site) {
  const definition = new EntityRegistry(site).getDefinition("redirects");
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

/** Save a site's whole list. */
async function save(site, redirects) {
  const storage = storageFor(site);
  // the value schema first (invalid-document), then the rules
  storage.prepare(KEY, { redirects });
  checkRedirects(redirects);
  await storage.update(KEY, () => ({ redirects }));
}

/**
 * The site's redirects. A file edited by hand still loads: entries that
 * break a rule are left out, and the first of two with one path counts.
 */
function redirectsOf(site) {
  let doc = null;
  try {
    doc = storageFor(site).read(KEY);
  } catch {
    return [];
  }
  const seen = new Set();
  return (doc && Array.isArray(doc.redirects) ? doc.redirects : []).filter(
    (entry) => {
      if (entryProblem(entry) || seen.has(entry.from)) {
        return false;
      }
      seen.add(entry.from);
      return true;
    },
  );
}

// a slug as it was saved, compared as a path ("/a" was written by old releases)
const slugOf = (page) => normalizePath(page && page.slug);

const isPublished = (item) =>
  !(item.metadata && item.metadata.published === false);

/**
 * Where a path leads.
 * @param {Array} items the site's pages
 * @param {Array} redirects from redirectsOf
 * @param {string|null} path from pathFromRequest
 * @returns {{item: string, slug: string}|{url: string}|null}
 */
function resolve(items, redirects, path) {
  const entry =
    path === null ? undefined : redirects.find((r) => r.from === path);
  // most requests end here, before any page is looked at
  if (!entry || items.some((item) => slugOf(item) === path)) {
    return null;
  }
  if (entry.url !== undefined) {
    return { url: entry.url };
  }
  const item = items.find((i) => String(i.id) === entry.item);
  const slug = item && isPublished(item) ? slugOf(item) : null;
  return slug === null ? null : { item: entry.item, slug };
}

// the oldest automatic redirects make room
function withinLimits(redirects) {
  const bytes = (r) =>
    Buffer.byteLength(r.from + (r.url === undefined ? r.item : r.url)) +
    ENTRY_BYTES;
  let count = redirects.length;
  let size = redirects.reduce((sum, r) => sum + bytes(r), 0);
  return redirects.filter((r) => {
    if ((count > MAX_ENTRIES || size > MAX_BYTES) && r.source === "auto") {
      count--;
      size -= bytes(r);
      return false;
    }
    return true;
  });
}

/**
 * The list after pages moved: each page that was published and has another
 * address now leaves a redirect at its old one.
 * @param {Array} redirects from redirectsOf
 * @param {Map<string, {slug: string, published?: boolean}>} before by page id
 * @param {Map<string, {slug: string}>} after by page id
 * @returns {Array} a new list
 */
function recordMoves(redirects, before, after) {
  const list = new Map(redirects.map((r) => [r.from, r]));
  for (const [id, page] of after) {
    const was = before.get(id);
    const from = slugOf(was);
    const now = slugOf(page);
    if (from === now) {
      continue;
    }
    const at = now === null ? undefined : list.get(now);
    if (at && at.source !== "manual" && at.item === id) {
      list.delete(now);
    }
    const kept = list.get(from);
    if (
      from !== null &&
      was.published !== false &&
      !(kept && kept.source === "manual")
    ) {
      // out and in again, so it is the newest
      list.delete(from);
      list.set(from, { from, item: id, source: "auto" });
    }
  }
  return withinLimits([...list.values()]);
}

module.exports = {
  normalizePath,
  pathFromRequest,
  save,
  redirectsOf,
  resolve,
  recordMoves,
  RedirectsError,
};
