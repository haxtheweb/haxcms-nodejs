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
// - a move is recorded after site.json is written, and a failure to record it
//   is logged, never the save's failure;
// - an imported page's old addresses are kept once, when the site is made, on a
//   private site too: they were public where the page came from. The import
//   names paths only, never where they lead;
// - a private site records no moves: its addresses are not for visitors, and
//   this file is public. A site whose recordRedirects setting is off records
//   none either. What the file holds already stays;
// - a redirect added by hand never takes a page's address, replaces another
//   redirect, or leads back to itself through this site's own addresses;
// - a redirect to a page that is unpublished or gone answers exactly as no
//   redirect does, so it never says that the page exists.

const coreLog = require("./coreLog.js");
const EntityRegistry = require("./EntityRegistry.js");
const ConfigStorage = require("./ConfigStorage.js");
const { join } = require("path");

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
  constructor(code, message, status = 400) {
    super(message || code);
    this.name = "RedirectsError";
    this.code = code;
    this.status = status;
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

// the entries of a stored document that keep the rules
function entriesOf(doc) {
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

/**
 * The site's redirects. A file edited by hand still loads: entries that
 * break a rule are left out, and the first of two with one path counts.
 */
function redirectsOf(site) {
  try {
    return entriesOf(storageFor(site).read(KEY));
  } catch {
    return [];
  }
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

const bytes = (r) =>
  Buffer.byteLength(r.from + (r.url === undefined ? r.item : r.url)) +
  ENTRY_BYTES;

const sizeOf = (redirects) => redirects.reduce((sum, r) => sum + bytes(r), 0);

const fits = (redirects) =>
  redirects.length <= MAX_ENTRIES && sizeOf(redirects) <= MAX_BYTES;

// the oldest automatic redirects make room
function withinLimits(redirects) {
  let count = redirects.length;
  let size = sizeOf(redirects);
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
 * What pages brought in from another website leave: a redirect at each address
 * they had there. Every page's first address goes ahead of any second one.
 * @param {Array} items the new site's pages
 * @param {Array<{item: string, addresses: string[]}>} pages the addresses each
 *   had, from the root of the website it came from
 * @returns {Array} a list that can be stored
 */
function imported(items, pages) {
  const slugs = new Set(items.map(slugOf));
  const published = new Set(
    items.filter(isPublished).map((item) => String(item.id)),
  );
  const seen = new Set();
  const left = pages
    .filter(({ item, addresses }) => {
      return (
        isText(item) &&
        item.length <= 128 &&
        published.has(item) &&
        Array.isArray(addresses)
      );
    })
    .map(({ item, addresses }) => ({
      item,
      paths: addresses
        .map(normalizePath)
        .filter((path) => path !== null && !slugs.has(path)),
    }));
  const list = [];
  let size = 0;
  const rounds = left.reduce((most, p) => Math.max(most, p.paths.length), 0);
  for (let round = 0; round < rounds; round++) {
    for (const { item, paths } of left) {
      const from = paths[round];
      if (from === undefined || seen.has(from)) {
        continue;
      }
      size += Buffer.byteLength(from + item) + ENTRY_BYTES;
      if (list.length === MAX_ENTRIES || size > MAX_BYTES) {
        return list;
      }
      seen.add(from);
      list.push({ from, item, source: "import" });
    }
  }
  return list;
}

/**
 * A HAX site that is imported brings the old addresses its pages have.
 * @param {Array} items its pages, as an import answers them
 * @param {Object|null} doc its redirects file
 */
function carry(items, doc) {
  const pages = new Map();
  for (const item of items) {
    if (isObject(item)) {
      // only what its redirects say
      delete item.oldAddresses;
      pages.set(String(item.id), item);
    }
  }
  for (const entry of entriesOf(doc)) {
    const page = entry.item === undefined ? null : pages.get(entry.item);
    if (page) {
      page.oldAddresses = [...(page.oldAddresses ?? []), entry.from];
    }
  }
}

/**
 * Keep the addresses imported pages had. Never throws: the site is made, and
 * redirects that could not be kept must not fail that.
 * @param {Object} site a site that was just made
 * @param {Array} pages as imported
 */
async function rememberImported(site, pages) {
  try {
    const list = imported(site.manifest.items, pages);
    if (list.length > 0) {
      await save(site, list);
    }
  } catch (e) {
    coreLog.writeFailed(
      "keeping the old addresses of imported pages in",
      join(String(site.siteDirectory), "_config/settings/redirects.json"),
      e,
    );
  }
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

// the site's "private" setting, stored as a boolean or as the text of one
function isPrivate(site) {
  const value = site.manifest?.metadata?.site?.settings?.private;
  return value === true || value === "true";
}

/** Whether the site wants moves recorded. On unless its setting says off. */
function isRecording(site) {
  const value = site.manifest?.metadata?.site?.settings?.recordRedirects;
  return value !== false && value !== "false";
}

// the path of an address on the site's own domain, or null
function ownPath(url, domain) {
  const bare = (value) => String(value || "").replace(/^https?:\/\//i, "");
  let base = bare(domain);
  while (base.endsWith("/")) {
    base = base.slice(0, -1);
  }
  const rest = bare(url);
  if (base === "" || !rest.toLowerCase().startsWith(base.toLowerCase() + "/")) {
    return null;
  }
  return pathFromRequest(rest.slice(base.length).split(/[?#]/)[0]);
}

function leadsBack(items, redirects, domain, from, url) {
  const seen = new Set([from]);
  let path = ownPath(url, domain);
  while (path !== null && !items.some((item) => slugOf(item) === path)) {
    if (seen.has(path)) {
      return true;
    }
    seen.add(path);
    const next = redirects.find((r) => r.from === path);
    path = next && next.url !== undefined ? ownPath(next.url, domain) : null;
  }
  return false;
}

/**
 * The list with one redirect added by hand.
 * @param {Array} redirects from redirectsOf
 * @param {Array} items the site's pages
 * @param {{from: string, item?: string, url?: string}} input
 * @param {string} domain the site's address, or ""
 * @returns {Array} a new list
 * @throws {RedirectsError} with the reason as its code
 */
function add(redirects, items, input, domain = "") {
  const from = normalizePath(input && input.from);
  const entry = { from, source: "manual" };
  for (const key of ["item", "url"]) {
    if (isObject(input) && input[key] !== undefined) {
      entry[key] = input[key];
    }
  }
  const problem = entryProblem(entry);
  if (problem) {
    throw new RedirectsError("invalid-redirects", `The redirect ${problem}`);
  }
  if (
    entry.item !== undefined &&
    !items.some((i) => String(i.id) === entry.item)
  ) {
    throw new RedirectsError(
      "unknown-page",
      "The redirect leads to a page that is not in this site",
    );
  }
  if (items.some((item) => slugOf(item) === from)) {
    throw new RedirectsError(
      "page-has-address",
      "A page has this address now",
      409,
    );
  }
  if (redirects.some((r) => r.from === from)) {
    throw new RedirectsError(
      "redirect-exists",
      "This address has a redirect already",
      409,
    );
  }
  if (
    entry.url !== undefined &&
    leadsBack(items, redirects, domain, from, entry.url)
  ) {
    throw new RedirectsError(
      "redirect-loop",
      "The redirect would lead back to itself",
    );
  }
  // the target before the source, as every entry is written
  const list = withinLimits([
    ...redirects,
    entry.item !== undefined
      ? { from, item: entry.item, source: "manual" }
      : { from, url: entry.url, source: "manual" },
  ]);
  if (!fits(list)) {
    throw new RedirectsError(
      "too-many-redirects",
      "The site has as many redirects as it can hold",
      409,
    );
  }
  return list;
}

/** The list without the redirect at an address. */
function remove(redirects, from) {
  const path = normalizePath(from);
  return redirects.filter((r) => r.from !== path);
}

/** The list without the automatic redirects. */
function clearAutomatic(redirects) {
  return redirects.filter((r) => r.source !== "auto");
}

/**
 * Change a site's list with the site's lock held.
 * @param {Object} site
 * @param {(redirects: Array) => Array} edit from the list stored now to
 *   the one to store; what it throws leaves the file as it is
 * @returns {Promise<{redirects: Array, changed: boolean}>}
 */
async function change(site, edit) {
  let redirects = [];
  let changed = false;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const was = redirectsOf(site);
  if (same(edit(was), was)) {
    return { redirects: was, changed };
  }
  await storageFor(site).update(KEY, (doc) => {
    const stored = entriesOf(doc);
    redirects = edit(stored);
    changed = !same(redirects, stored);
    return { redirects };
  });
  return { redirects, changed };
}

/**
 * Keep the old addresses of pages a save moved. Never throws: the pages are
 * saved already, and a redirect that could not be kept must not fail that.
 * @param {Object} site
 * @param {Map} before as recordMoves
 * @param {Map} after as recordMoves
 */
async function remember(site, before, after) {
  try {
    if (isPrivate(site) || !isRecording(site)) {
      return;
    }
    const was = redirectsOf(site);
    const same = (list) => JSON.stringify(list) === JSON.stringify(was);
    // a move of unpublished pages only: no file is made for it
    if (same(recordMoves(was, before, after))) {
      return;
    }
    // read again inside the site's lock
    await storageFor(site).update(KEY, (doc) => ({
      redirects: recordMoves(entriesOf(doc), before, after),
    }));
  } catch (e) {
    coreLog.writeFailed(
      "keeping old page addresses in",
      join(String(site.siteDirectory), "_config/settings/redirects.json"),
      e,
    );
  }
}

// a page variant's address: the page's own plus one of these
const VARIANT = /^(.*)\.(html|md|json|ya?ml|xml)$/i;

// a slug as it is written in an address, the same bytes as PHP's rawurlencode
function encodePath(slug) {
  return slug
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
      ),
    )
    .join("/");
}

/**
 * The address to send a request to, for a path the site has no page at.
 * The way to a page is relative to the address asked for, so it holds
 * wherever the site is served from: its own domain, a folder, a proxy.
 * @param {Array} items the site's pages
 * @param {Array} redirects from redirectsOf
 * @param {string} requestPath the path inside the site as it was sent
 *   ("/old/lesson%20one")
 * @param {string} query what follows "?", as it was sent
 * @returns {string|null} for a Location header
 */
function locationFor(items, redirects, requestPath, query = "") {
  let target = resolve(items, redirects, pathFromRequest(requestPath));
  let ending = "";
  const variant = VARIANT.exec(requestPath);
  if (variant) {
    const pagePath = pathFromRequest(variant[1]);
    // the page is there, so its variant is not for a redirect to answer
    if (pagePath === null || items.some((i) => slugOf(i) === pagePath)) {
      return null;
    }
    if (!target) {
      target = resolve(items, redirects, pagePath);
      ending = "." + variant[2].toLowerCase();
      // an address set by hand has no variants
      if (target && target.url !== undefined) {
        return null;
      }
    }
  }
  if (!target) {
    return null;
  }
  if (target.url !== undefined) {
    return target.url;
  }
  const up = requestPath.replace(/^\//, "").split("/").length - 1;
  return (
    (up > 0 ? "../".repeat(up) : "./") +
    encodePath(target.slug) +
    ending +
    (query === "" ? "" : "?" + query)
  );
}

module.exports = {
  normalizePath,
  pathFromRequest,
  save,
  redirectsOf,
  resolve,
  imported,
  carry,
  rememberImported,
  recordMoves,
  add,
  remove,
  clearAutomatic,
  change,
  isRecording,
  remember,
  locationFor,
  encodePath,
  RedirectsError,
};
