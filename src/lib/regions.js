"use strict";

// Regions on a page (haxtheweb/issues#3408): which region records a page
// shows, the markup they are drawn with, stamping them into a drawn theme,
// and moving page-based regions (site.json metadata.theme.regions) to region
// records. Spec and conformance cases (regions.json):
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#regions-on-a-page
// Kept identical in haxcms-php (Regions.php); site-region in webcomponents
// resolves the same way.
//
// Invariants:
// - a record shows only in the region its metadata names, and only on the
//   pages its visibility reaches; an orphan (scoped to no page in site.json)
//   shows nowhere and is never deleted here;
// - a parent chain that loops stops, so resolving always ends;
// - stamping writes only content that went through region storage (which
//   sanitizes it) and escapes every attribute it writes;
// - moving page-based regions writes the records first and site.json last:
//   if a record cannot be saved, site.json is left as it was, and a second
//   run writes the same records (their ids come from the region name and
//   page id).

const crypto = require("crypto");

const VISIBILITIES = ["everywhere", "page", "pageAndChildren"];
const NAME_MAX = 64;
const TITLE_MAX = 200;

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function metadataOf(record) {
  return record && isPlainObject(record.metadata) ? record.metadata : {};
}

// the default list order: order, then id by code point
function byOrderThenId(a, b) {
  const oa = Number.isInteger(a.order) ? a.order : 0;
  const ob = Number.isInteger(b.order) ? b.order : 0;
  if (oa !== ob) {
    return oa - ob;
  }
  const ia = String(a.id);
  const ib = String(b.id);
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

// page id => parent id, for the pages in site.json
function parentsOf(items) {
  const parents = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (item && typeof item.id === "string") {
      parents.set(
        item.id,
        typeof item.parent === "string" && item.parent !== ""
          ? item.parent
          : null,
      );
    }
  }
  return parents;
}

// the page and every page above it, stopping at a loop
function chainOf(pageId, parents) {
  const chain = new Set();
  let cursor = pageId;
  while (
    typeof cursor === "string" &&
    parents.has(cursor) &&
    !chain.has(cursor)
  ) {
    chain.add(cursor);
    cursor = parents.get(cursor);
  }
  return chain;
}

/**
 * Is this record an orphan: scoped to a page that is missing, null or not
 * in site.json?
 */
function isOrphan(record, items, parents = parentsOf(items)) {
  const metadata = metadataOf(record);
  if (metadata.visibility === "everywhere") {
    return false;
  }
  return !(typeof metadata.page === "string" && parents.has(metadata.page));
}

/**
 * The records each region shows on a page.
 * @param {Array} records the region index items
 * @param {Array} items the site.json outline
 * @param {string|null} pageId the page, or null for one not in the outline
 * @returns {object} region name => records in order (names with none left out)
 */
function regionsForPage(records, items, pageId) {
  const parents = parentsOf(items);
  const chain =
    typeof pageId === "string" && parents.has(pageId)
      ? chainOf(pageId, parents)
      : new Set();
  const out = {};
  for (const record of Array.isArray(records) ? records : []) {
    const metadata = metadataOf(record);
    const name = metadata.region;
    if (typeof name !== "string" || name === "") {
      continue;
    }
    if (VISIBILITIES.indexOf(metadata.visibility) === -1) {
      continue;
    }
    if (isOrphan(record, items, parents)) {
      continue;
    }
    let shows = false;
    if (metadata.visibility === "everywhere") {
      shows = true;
    } else if (metadata.visibility === "page") {
      shows = metadata.page === pageId;
    } else {
      shows = chain.has(metadata.page);
    }
    if (shows) {
      (out[name] = out[name] || []).push(record);
    }
  }
  for (const name of Object.keys(out)) {
    out[name].sort(byOrderThenId);
  }
  return out;
}

/** the ids of the orphan records, sorted */
function regionOrphans(records, items) {
  const parents = parentsOf(items);
  return (Array.isArray(records) ? records : [])
    .filter((record) => isOrphan(record, items, parents))
    .map((record) => String(record.id))
    .sort();
}

function escapeAttribute(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** one record as the light DOM of its site-region */
function regionWrapper(name, record, content) {
  return (
    '<div class="site-region-wrapper" part="site-region-wrapper-' +
    escapeAttribute(name) +
    '" data-region-entity="' +
    escapeAttribute(record.id) +
    '">' +
    (typeof content === "string" ? content : "") +
    "</div>"
  );
}

const SITE_REGION_OPEN = /<site-region\b([^>]*)>/gi;
const NAME_ATTRIBUTE = /(?:^|\s)name\s*=\s*"([^"]*)"/i;

/**
 * Stamp the records into every <site-region name="..."> of drawn markup,
 * before its closing tag, and mark the tag data-haxcms-ssr.
 * @param {string} markup a theme's drawn shadow root
 * @param {object} byName region name => records (regionsForPage)
 * @param {Function} contentOf record => its HTML (from region storage)
 */
function stampRegions(markup, byName, contentOf) {
  if (typeof markup !== "string" || markup.indexOf("<site-region") === -1) {
    return markup;
  }
  let out = "";
  let at = 0;
  SITE_REGION_OPEN.lastIndex = 0;
  let open;
  while ((open = SITE_REGION_OPEN.exec(markup)) !== null) {
    const nameMatch = NAME_ATTRIBUTE.exec(open[1]);
    const name = nameMatch ? nameMatch[1] : "";
    const records =
      name !== "" && Object.prototype.hasOwnProperty.call(byName, name)
        ? byName[name]
        : [];
    const close = markup.indexOf("</site-region>", SITE_REGION_OPEN.lastIndex);
    if (records.length === 0 || close === -1) {
      continue;
    }
    const tag = open[0].replace(
      /^<site-region/i,
      "<site-region data-haxcms-ssr",
    );
    out +=
      markup.slice(at, open.index) +
      tag +
      markup.slice(SITE_REGION_OPEN.lastIndex, close) +
      records
        .map((record) => regionWrapper(name, record, contentOf(record)))
        .join("");
    at = close;
    SITE_REGION_OPEN.lastIndex = close;
  }
  return out + markup.slice(at);
}

/** the id a page-based region becomes: region- + 32 hex of sha256 */
function movedRegionId(name, pageId) {
  return (
    "region-" +
    crypto
      .createHash("sha256")
      .update(`${name}\n${pageId}`, "utf8")
      .digest("hex")
      .slice(0, 32)
  );
}

// the page ids under one region name, in order
function pageIdsOf(value) {
  if (typeof value === "string") {
    return value === "" ? [] : [value];
  }
  if (Array.isArray(value) || isPlainObject(value)) {
    return Object.values(value).filter(
      (id) => typeof id === "string" && id !== "",
    );
  }
  return [];
}

/** does this site still have page-based regions to move? */
function hasPageRegions(manifest) {
  const map =
    manifest &&
    manifest.metadata &&
    manifest.metadata.theme &&
    manifest.metadata.theme.regions;
  return (
    isPlainObject(map) &&
    Object.keys(map).some((name) => pageIdsOf(map[name]).length > 0)
  );
}

/**
 * Move page-based regions to region records.
 * @param {object} site { manifest, readPage(item) => html,
 *   saveManifest() }
 * @param {object} storage JosIndexStorage for the region type
 * @returns {Promise<number>} how many records were saved (0: not touched)
 */
async function movePageRegions(site, storage) {
  const manifest = site && site.manifest;
  if (!hasPageRegions(manifest)) {
    return 0;
  }
  const map = manifest.metadata.theme.regions;
  const items = Array.isArray(manifest.items) ? manifest.items : [];
  const byId = new Map();
  for (const item of items) {
    if (item && typeof item.id === "string") {
      byId.set(item.id, item);
    }
  }
  const moved = [];
  for (const name of Object.keys(map)) {
    if (Array.from(name).length < 1 || Array.from(name).length > NAME_MAX) {
      continue;
    }
    let order = 0;
    for (const pageId of pageIdsOf(map[name])) {
      const item = byId.get(pageId);
      if (!item) {
        continue;
      }
      const title = Array.from(typeof item.title === "string" ? item.title : "")
        .slice(0, TITLE_MAX)
        .join("");
      const content = await site.readPage(item);
      await storage.put(
        {
          id: movedRegionId(name, pageId),
          title: title !== "" ? title : name,
          order,
          metadata: { region: name, visibility: "everywhere", page: null },
          content: typeof content === "string" ? content : "",
        },
        { scope: "site" },
      );
      moved.push(item);
      order++;
    }
  }
  for (const item of moved) {
    if (!isPlainObject(item.metadata)) {
      item.metadata = {};
    }
    item.metadata.published = false;
    item.metadata.hideInMenu = true;
  }
  manifest.metadata.theme.regions = {};
  await site.saveManifest();
  return moved.length;
}

/**
 * Move a loaded HAXCMSSite's page-based regions, if it has any. Callers hold
 * the site's write lock (app.js does, before a site API write).
 * @returns {Promise<number>}
 */
async function moveSitePageRegions(site) {
  if (!site || !site.manifest || !hasPageRegions(site.manifest)) {
    return 0;
  }
  // lazy: these require modules that require HAXCMS.js
  const EntityRegistry = require("./EntityRegistry.js");
  const JosIndexStorage = require("./JosIndexStorage.js");
  const definition = new EntityRegistry(site).getDefinition("region");
  if (!definition) {
    return 0;
  }
  const storage = new JosIndexStorage(definition, { site });
  return movePageRegions(
    {
      manifest: site.manifest,
      readPage: async (item) => (await site.getPageContent(item)) || "",
      saveManifest: () => site.manifest.save(),
    },
    storage,
  );
}

/**
 * The site's region records with their content, for drawing pages: the
 * index (records) and a content lookup. Empty when there are none or they
 * cannot be read.
 */
function siteRegionRecords(site) {
  try {
    const EntityRegistry = require("./EntityRegistry.js");
    const JosIndexStorage = require("./JosIndexStorage.js");
    const definition = new EntityRegistry(site).getDefinition("region");
    if (!definition || !definition.isEnabled()) {
      return { records: [], contentOf: () => "" };
    }
    const storage = new JosIndexStorage(definition, { site });
    const records = storage.readIndex("site");
    const contents = new Map();
    return {
      records,
      contentOf: (record) => {
        if (!contents.has(record.id)) {
          let content = "";
          try {
            const loaded = storage.get(record.id, { scope: "site" });
            content = loaded ? loaded.content : "";
          } catch {
            content = "";
          }
          contents.set(record.id, content);
        }
        return contents.get(record.id);
      },
    };
  } catch {
    return { records: [], contentOf: () => "" };
  }
}

/**
 * The site's region storage, for plugins that write region records through
 * ctx.entities (haxcms-plugins spec/13, region records), or null when the
 * site has no region entity. Every write goes through this storage, so a
 * plugin's region keeps the same rules as one the editor saves: its fields
 * are checked and its content is sanitized like page content.
 */
function siteRegionStorage(site) {
  try {
    const EntityRegistry = require("./EntityRegistry.js");
    const JosIndexStorage = require("./JosIndexStorage.js");
    const definition = new EntityRegistry(site).getDefinition("region");
    if (!definition || !definition.isEnabled()) {
      return null;
    }
    return new JosIndexStorage(definition, { site });
  } catch {
    return null;
  }
}

module.exports = {
  siteRegionStorage,
  moveSitePageRegions,
  siteRegionRecords,
  regionsForPage,
  regionOrphans,
  isOrphan,
  regionWrapper,
  stampRegions,
  movedRegionId,
  hasPageRegions,
  movePageRegions,
};
