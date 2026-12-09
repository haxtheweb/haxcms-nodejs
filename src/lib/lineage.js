"use strict";

// Lineage of a site made from a remixed Kit, and the attribution notice built
// from it (haxtheweb/issues#2743). Spec and conformance cases (lineage.json):
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#lineage-the-lineage-entity
// The lineage format is kit-schema's (SPEC.md, Lineage).
// Kept identical in haxcms-php (HAXCMSLineage.php).
//
// Invariants:
// - a lineage is stored only through ConfigStorage at site scope
//   (<site>/_config/lineage.json), so it is public, cloned and published,
//   written atomically inside the site write lock;
// - nothing is written unless every entry keeps the rules: http(s)
//   addresses only, a safe license id, a YYYY-MM-DD date, the first entry
//   unmodified, and nothing after a NoDerivatives license;
// - the notice is built only from stored entries and every text and
//   attribute in it is escaped, so a lineage can never put markup or a
//   script on a page;
// - the notice is stamped, never stored as a region record, so it can't be
//   deleted or edited away.
// - attribution is opt in (metadata.site.settings.attribution, true): a site
//   without it is never asked for its lineage by the front end. Saving a
//   lineage turns it on, and it stays on while the site holds a lineage, so
//   credit that came with a remix can't be switched off.

const EntityRegistry = require("./EntityRegistry.js");
const ConfigStorage = require("./ConfigStorage.js");

const KEY = "lineage";
const LICENSE_ID = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const NO_DERIVATIVES = /(^|-)ND(-|$)/i;
const SHARE_ALIKE = /(^|-)SA(-|$)/i;

class LineageError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "LineageError";
    this.code = code;
    this.status = code === "lineage-not-extended" ? 409 : 400;
  }
}

function isHttpUrl(value) {
  if (typeof value !== "string" || value === "") {
    return false;
  }
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const isObject = (value) =>
  !!value && typeof value === "object" && !Array.isArray(value);

// the rules beyond the value schema; null when the entries keep them
function lineageProblem(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return "a lineage has at least one entry";
  }
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!isObject(entry)) {
      return `entry ${i + 1} is not an object`;
    }
    const addresses = [
      entry.source,
      entry.license && entry.license.url,
      isObject(entry.author) ? entry.author.url : undefined,
      isObject(entry.assembledBy) ? entry.assembledBy.url : undefined,
      isObject(entry.generator) ? entry.generator.url : undefined,
      isObject(entry.kit) ? entry.kit.supplier : undefined,
    ];
    for (let a = 0; a < addresses.length; a++) {
      // source and license.url are required; the others only when present
      if ((a < 2 || addresses[a] !== undefined) && !isHttpUrl(addresses[a])) {
        return `entry ${i + 1} has an address that is not http or https`;
      }
    }
    if (
      !isObject(entry.license) ||
      !LICENSE_ID.test(String(entry.license.id))
    ) {
      return `entry ${i + 1} has a license id that is not an SPDX-style id`;
    }
    if (typeof entry.date !== "string" || !DATE.test(entry.date)) {
      return `entry ${i + 1} has a date that is not YYYY-MM-DD`;
    }
    if (i === 0 && entry.modified !== false) {
      return "the first entry is the original, so it is not modified";
    }
    if (i > 0 && NO_DERIVATIVES.test(String(entries[i - 1].license.id))) {
      return `entry ${i + 1} follows a license that allows no derivatives`;
    }
  }
  return null;
}

/** Throws invalid-lineage when the entries break a rule. */
function checkEntries(entries) {
  const problem = lineageProblem(entries);
  if (problem) {
    throw new LineageError("invalid-lineage", problem);
  }
}

/**
 * Whether an offered lineage may be remixed: throws invalid-lineage or
 * license-forbids-remix, before any payload is taken.
 */
function remixAllowed(entries) {
  checkEntries(entries);
  const last = entries[entries.length - 1];
  if (NO_DERIVATIVES.test(String(last.license.id))) {
    throw new LineageError(
      "license-forbids-remix",
      "The license of this site allows no derivatives",
    );
  }
  return true;
}

/** Whether any entry's license is ShareAlike. */
function shareAlike(entries) {
  return (Array.isArray(entries) ? entries : []).some(
    (entry) =>
      isObject(entry) &&
      isObject(entry.license) &&
      SHARE_ALIKE.test(String(entry.license.id)),
  );
}

function storageFor(site) {
  const definition = new EntityRegistry(site).getDefinition("lineage");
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

/** Save a site's lineage (on import of a remix). */
// the same entry, field for field (key order does not matter)
function sameEntry(a, b) {
  const canonical = (value) => {
    if (Array.isArray(value)) {
      return value.map(canonical);
    }
    if (isObject(value)) {
      const out = {};
      for (const key of Object.keys(value).sort()) {
        out[key] = canonical(value[key]);
      }
      return out;
    }
    return value;
  };
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/**
 * Save a site's lineage (on import of a remix). A save may only extend what
 * is stored: every stored entry, unchanged and in order, at the start of the
 * new list (lineage-not-extended otherwise), so attribution is added to but
 * never edited or removed.
 */
async function save(site, entries) {
  const storage = storageFor(site);
  // the value schema first (invalid-document), then the lineage rules
  storage.prepare(KEY, { entries });
  checkEntries(entries);
  await storage.update(KEY, (current) => {
    const stored =
      current && Array.isArray(current.entries) ? current.entries : [];
    if (
      stored.length > entries.length ||
      stored.some((entry, i) => !sameEntry(entry, entries[i]))
    ) {
      throw new LineageError(
        "lineage-not-extended",
        "A lineage can only be extended; stored entries stay as they are",
      );
    }
    return { entries };
  });
  await markAttribution(site);
}

/** Whether the site has attribution turned on (opt in). */
function attributionOn(site) {
  const settings =
    site &&
    site.manifest &&
    site.manifest.metadata &&
    site.manifest.metadata.site &&
    site.manifest.metadata.site.settings;
  return !!settings && settings.attribution === true;
}

/** Whether the site holds a lineage, so its attribution must stay on. */
function attributionRequired(site) {
  return entriesOf(site).length > 0;
}

// turn attribution on (a lineage was saved), saving site.json when it changed
async function markAttribution(site) {
  if (!site || !site.manifest || attributionOn(site)) {
    return;
  }
  const manifest = site.manifest;
  if (!manifest.metadata || typeof manifest.metadata !== "object") {
    manifest.metadata = {};
  }
  if (!manifest.metadata.site || typeof manifest.metadata.site !== "object") {
    manifest.metadata.site = {};
  }
  if (
    !manifest.metadata.site.settings ||
    typeof manifest.metadata.site.settings !== "object"
  ) {
    manifest.metadata.site.settings = {};
  }
  manifest.metadata.site.settings.attribution = true;
  if (typeof manifest.save === "function") {
    await manifest.save(false);
  }
}

/** The stored document, or null. */
function load(site) {
  return storageFor(site).read(KEY);
}

/** The site's entries, [] when it has none or they can't be read. */
function entriesOf(site) {
  try {
    const doc = load(site);
    return doc && Array.isArray(doc.entries) ? doc.entries : [];
  } catch {
    return [];
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Security (SEC-SANITIZE): a link in the notice is an http(s) address or it is
// not a link. Entries are checked when they are saved, and checked again here,
// because the notice is built from the file on disk and is stamped into every
// page, published static copies included. Anything else is shown as its text.
function noticeLink(url, text, attributes) {
  return isHttpUrl(url)
    ? `<a href="${escapeHtml(url)}"${attributes || ""}>${text}</a>`
    : text;
}

/** The attribution notice for these entries, "" when there are none. */
function notice(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return "";
  }
  const items = entries.map((item) => {
    const entry = isObject(item) ? item : {};
    const author = isObject(entry.author) ? entry.author : { name: "" };
    const by = noticeLink(author.url, escapeHtml(author.name || ""));
    const license = isObject(entry.license) ? entry.license : {};
    return (
      `<li>${noticeLink(entry.source, escapeHtml(entry.title))} by ${by}, ` +
      noticeLink(license.url, escapeHtml(license.id), ' rel="license"') +
      (entry.modified === true ? ", changed" : "") +
      "</li>"
    );
  });
  return (
    '<aside class="haxcms-attribution" data-haxcms-attribution aria-label="Attribution">' +
    "<p>This site is a remix of:</p><ul>" +
    items.join("") +
    "</ul></aside>"
  );
}

const FOOTER_OPEN = /<site-region\b[^>]*\bname\s*=\s*"footerPrimary"[^>]*>/i;

/**
 * Put the notice as the last child of the footerPrimary site-region, or
 * just before </body> when there is none; markup unchanged when there is
 * no lineage or no place for it.
 */
function stampNotice(markup, entries) {
  const html = notice(entries);
  if (html === "" || typeof markup !== "string") {
    return markup;
  }
  const open = FOOTER_OPEN.exec(markup);
  if (open) {
    const close = markup.indexOf("</site-region>", open.index + open[0].length);
    if (close !== -1) {
      return markup.slice(0, close) + html + markup.slice(close);
    }
  }
  const body = markup.toLowerCase().lastIndexOf("</body>");
  if (body !== -1) {
    return markup.slice(0, body) + html + markup.slice(body);
  }
  return markup;
}

module.exports = {
  LineageError,
  lineageProblem,
  checkEntries,
  remixAllowed,
  shareAlike,
  save,
  load,
  entriesOf,
  attributionOn,
  attributionRequired,
  notice,
  stampNotice,
};
