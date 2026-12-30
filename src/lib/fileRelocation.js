"use strict";

// Moving a site's files (haxtheweb/issues#3525) and renaming one (#3542 A3):
// what names each file, and changing it with the move as one operation. Same
// as haxcms-php lib/FileRelocation.php.
//
// Invariants:
// - everything is checked before anything moves: a name already taken, a
//   locked page that would have to change, a plugin that refuses. Any of
//   them and nothing is written;
// - a file keeps its uuid;
// - what names a file is a page's content and metadata, the site's metadata,
//   a region, a theme's settings, and a slide deck's own deck.json. A caller
//   that leaves them alone is told which ones they are.

const fs = require("fs");
const path = require("path");
const canonicalFormat = require("./canonicalFormat.js");
const { describePageImage } = require("./pageImageInfo.js");
const FileContentScanner = require("./FileContentScanner.js");
const FilesDataStore = require("./FilesDataStore.js");
const { buildFilePublicUrl } = require("./siteFileUrl.js");
const {
  rewriteHtml,
  rewriteMetadata,
  rewriteValue,
} = require("./fileReferenceRewrite.js");
const pluginSystem = require("./plugins/pluginSystem.js");

const DECK = "deck.json";

class RelocationError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "RelocationError";
    this.status = status;
  }
}

const copy = (value) => JSON.parse(JSON.stringify(value));

function isPageLocked(page) {
  return !!(
    page &&
    page.metadata &&
    (page.metadata.locked === true || page.metadata.locked === "true")
  );
}

/** Pages whose content or metadata names a moved file, and what each becomes. */
async function planPages(site, moves) {
  const pages = [];
  const items =
    site.manifest && Array.isArray(site.manifest.items)
      ? site.manifest.items
      : [];
  for (const item of items) {
    if (!item || !item.id) {
      continue;
    }
    const page = site.loadNode(item.id);
    if (!page) {
      continue;
    }
    let html = "";
    try {
      html =
        typeof site.getPageContent === "function"
          ? String((await site.getPageContent(page)) || "")
          : "";
    } catch {
      html = "";
    }
    const rewritten = rewriteHtml(html, moves);
    const metadata =
      page.metadata && typeof page.metadata === "object"
        ? copy(page.metadata)
        : {};
    const metadataCount = rewriteMetadata(metadata, moves);
    if (rewritten.count > 0 || metadataCount > 0) {
      pages.push({
        page,
        previous: html,
        content: rewritten.count > 0 ? rewritten.content : html,
        contentChanged: rewritten.count > 0,
        metadata,
      });
    }
  }
  return pages;
}

function regionStorage(site) {
  // lazy: these require modules that require HAXCMS.js
  const EntityRegistry = require("./EntityRegistry.js");
  const JosIndexStorage = require("./JosIndexStorage.js");
  const definition = new EntityRegistry(site).getDefinition("region");
  return definition && definition.isEnabled()
    ? new JosIndexStorage(definition, { site })
    : null;
}

/** Regions whose content names a moved file. */
function planRegions(site, moves) {
  const out = [];
  try {
    const storage = regionStorage(site);
    for (const record of storage ? storage.readIndex("site") : []) {
      const stored = storage.get(record.id, { scope: "site" });
      const rewritten = rewriteHtml(stored ? stored.content : "", moves);
      if (rewritten.count > 0) {
        const { id, title, order, metadata } = stored;
        out.push({
          previous: stored,
          record: { id, title, order, metadata, content: rewritten.content },
        });
      }
    }
  } catch {
    // regions that can't be read name nothing
  }
  return out;
}

/** Themes whose saved settings name a moved file. */
function planThemeSettings(site, moves) {
  const out = [];
  try {
    const storage = require("./themeSettingsForm.js").storageFor(site);
    for (const theme of storage.storedKeys()) {
      const doc = storage.read(theme);
      const previous = copy(doc);
      if (doc && rewriteMetadata(doc, moves) > 0) {
        out.push({ theme, doc, previous });
      }
    }
  } catch {
    // settings that can't be read name nothing
  }
  return out;
}

// a deck's text: markup in its slides, plain addresses elsewhere
function rewriteDeck(value, moves) {
  let count = 0;
  const walk = (at, depth) => {
    if (typeof at === "string") {
      const isMarkup = at.indexOf("<") !== -1;
      const result = isMarkup
        ? rewriteHtml(at, moves)
        : rewriteValue(at, moves);
      count += result.count;
      return isMarkup ? result.content : result.value;
    }
    if (depth > 12 || !at || typeof at !== "object") {
      return at;
    }
    if (Array.isArray(at)) {
      return at.map((one) => walk(one, depth + 1));
    }
    return Object.fromEntries(
      Object.entries(at).map(([key, one]) => [key, walk(one, depth + 1)]),
    );
  };
  return { value: walk(value, 0), count };
}

/** Slide decks (deck.json) that name a moved file. */
function planDecks(site, moves, records) {
  const out = [];
  for (const record of records) {
    const file = String((record && record.path) || "");
    if (path.posix.basename(file) !== DECK) {
      continue;
    }
    try {
      const absolute = path.join(site.siteDirectory, file);
      if (!fs.lstatSync(absolute).isFile()) {
        continue;
      }
      const deck = JSON.parse(fs.readFileSync(absolute, "utf8"));
      const rewritten = rewriteDeck(deck, moves);
      if (rewritten.count > 0) {
        // where it is once the files have moved
        out.push({
          from: file,
          path: moves.get(file) || file,
          deck: rewritten.value,
        });
      }
    } catch {
      // not a deck
    }
  }
  return out;
}

/**
 * Everything in the site that names a file about to move, with what each
 * becomes. Nothing is written.
 * @param {object} site
 * @param {Map<string, string>} moves files/... path => its new path
 */
async function planReferences(site, moves) {
  const siteMetadata =
    site.manifest && site.manifest.metadata
      ? copy(site.manifest.metadata)
      : null;
  const siteCount = siteMetadata ? rewriteMetadata(siteMetadata, moves) : 0;
  return {
    pages: await planPages(site, moves),
    siteMetadata: siteCount > 0 ? siteMetadata : null,
    regions: planRegions(site, moves),
    themeSettings: planThemeSettings(site, moves),
    decks: planDecks(site, moves, new FilesDataStore(site).getRecords()),
  };
}

const pageSummary = (entry) => ({
  id: entry.page.id,
  title: entry.page.title || "",
  locked: isPageLocked(entry.page),
});

/** The places other than pages, for a person: [{ type, id, title }]. */
function otherPlaces(plan) {
  return []
    .concat(plan.siteMetadata ? [{ type: "site", id: "", title: "" }] : [])
    .concat(
      plan.regions.map((entry) => ({
        type: "region",
        id: entry.record.id,
        title: entry.record.title || "",
      })),
    )
    .concat(
      plan.themeSettings.map((entry) => ({
        type: "theme-settings",
        id: entry.theme,
        title: "",
      })),
    )
    .concat(
      plan.decks.map((entry) => ({ type: "deck", id: entry.from, title: "" })),
    );
}

/** The locked pages a plan would have to write, or throws for them. */
function refuseLocked(plan) {
  const lockedPages = plan.pages
    .filter((entry) => isPageLocked(entry.page))
    .map((entry) => ({
      id: entry.page.id,
      title: entry.page.title || "Untitled",
    }));
  if (lockedPages.length === 0) {
    return;
  }
  // the wording of the shared PAGE_LOCKED message code; lockedPages lists
  // every page for a client that names them
  const error = new RelocationError(
    'Page "' + lockedPages.map((p) => p.title).join('", "') + '" is locked',
    423,
  );
  error.reason = "locked";
  error.lockedPages = lockedPages;
  throw error;
}

/**
 * Each page, region and theme's settings a plan rewrites is a save of it; a
 * veto throws, before any file has moved. Pages' saves are answered in order;
 * the others are kept on their entry, for once each is written.
 */
async function askPlugins(site, plan, actor) {
  const saves = [];
  for (const entry of plan.pages) {
    const save = await pluginSystem.pageSave(
      site,
      Object.assign({}, entry.page, {
        content: entry.content,
        metadata: entry.metadata,
      }),
      Object.assign({}, entry.page, { content: entry.previous }),
      { user: actor },
    );
    if (save.veto) {
      throw new RelocationError(save.veto.message, save.veto.status || 409);
    }
    saves.push(save);
  }
  const ask = async (entry, type, record, previous) => {
    entry.save = await pluginSystem.recordSave(site, type, record, previous, {
      user: actor,
    });
    if (entry.save.veto) {
      const { message, status } = entry.save.veto;
      throw new RelocationError(message, status || 409);
    }
  };
  for (const entry of plan.regions) {
    await ask(entry, "region", entry.record, entry.previous);
  }
  for (const entry of plan.themeSettings) {
    const { theme: id, doc, previous } = entry;
    await ask(
      entry,
      "theme-settings",
      { id, values: doc.values },
      { id, values: previous.values },
    );
  }
  return saves;
}

/**
 * Write a plan through the content write path: each page's file, its files
 * list ("used in"), its metadata and alternate formats, regions, theme
 * settings and decks, then site.json once. The caller commits.
 */
async function applyReferences(site, plan) {
  const now = Math.floor(Date.now() / 1000);
  for (const entry of plan.pages) {
    const page = entry.page;
    if (entry.contentChanged) {
      const written = await page.writeLocation(
        entry.content,
        site.siteDirectory,
      );
      if (written === false) {
        throw new RelocationError("failed to write", 500);
      }
    }
    page.metadata = entry.metadata;
    await FileContentScanner.rebuildPageFilesUuids(site, page, entry.content);
    // a page image that moved gets a small copy under its new name
    await describePageImage(site.siteDirectory, page.metadata);
    page.metadata.updated = now;
    await site.updateNode(page, false);
    if (typeof site.writePageAlternateFormats === "function") {
      await site.writePageAlternateFormats(page, entry.content);
    }
  }
  // the files have moved: one of these that can't be saved is reported and
  // the rest still are
  const attempt = async (what, work) => {
    try {
      await work();
    } catch (e) {
      console.warn(`moved files: ${what} was not updated: ${e && e.message}`);
    }
  };
  for (const entry of plan.regions) {
    await attempt(`region ${entry.record.id}`, async () => {
      const stored = await regionStorage(site).put(entry.record, {
        scope: "site",
      });
      await entry.save.after(stored);
    });
  }
  for (const entry of plan.themeSettings) {
    await attempt(`the ${entry.theme} settings`, async () => {
      await require("./themeSettingsForm.js")
        .storageFor(site)
        .write(entry.theme, entry.doc);
      await entry.save.after({ id: entry.theme, values: entry.doc.values });
    });
  }
  for (const entry of plan.decks) {
    await attempt(entry.path, () =>
      require("./ConfigStorage.js").writeFileAtomic(
        path.join(site.siteDirectory, entry.path),
        canonicalFormat.prettyJson(entry.deck),
      ),
    );
  }
  if (plan.siteMetadata) {
    // Security (prototype pollution): only own keys of the plain JSON copy
    // made by planReferences are assigned back
    Object.keys(plan.siteMetadata).forEach((key) => {
      if (key !== "__proto__" && key !== "constructor" && key !== "prototype") {
        site.manifest.metadata[key] = plan.siteMetadata[key];
      }
    });
  }
  if (plan.pages.length > 0 || plan.siteMetadata) {
    if (
      site.manifest.metadata &&
      site.manifest.metadata.site &&
      typeof site.manifest.metadata.site === "object"
    ) {
      site.manifest.metadata.site.updated = now;
    }
    await site.manifest.save(false);
  }
}

/**
 * Move files and change what names them.
 * @param {object} site
 * @param {Map<string, string>} moves files/... path => its new path
 * @param {object} opts
 * @param {Function} opts.move moves them on disk and in the file index
 * @param {boolean} [opts.updateReferences] false leaves what names them alone
 * @param {boolean} [opts.preview] only say what would change
 * @param {object} [opts.actor] the plugins' user record
 * @returns {Promise<{pages: Array, places: Array, moved: *}>}
 */
async function relocate(site, moves, opts) {
  const plan = await planReferences(site, moves);
  const result = {
    pages: plan.pages.map(pageSummary),
    places: otherPlaces(plan),
    moved: null,
  };
  if (opts.preview === true) {
    return result;
  }
  if (opts.updateReferences === false) {
    result.moved = await opts.move();
    return result;
  }
  refuseLocked(plan);
  const saves = await askPlugins(site, plan, opts.actor || null);
  result.moved = await opts.move();
  await applyReferences(site, plan);
  for (let i = 0; i < saves.length; i++) {
    await saves[i].after(
      Object.assign({}, plan.pages[i].page, { content: plan.pages[i].content }),
    );
  }
  return result;
}

/**
 * Give moved files their new paths in the file index, each keeping its uuid.
 * A record left behind at a new path (its file was gone) makes way.
 * @returns {Array<object>} the moved files' records
 */
function moveRecords(site, moves) {
  const store = new FilesDataStore(site);
  store.load();
  const taken = new Set(moves.values());
  const moved = [];
  const kept = store.getRecordsRaw().filter((record) => {
    const from = record && record.path ? String(record.path) : "";
    if (moves.has(from)) {
      const to = moves.get(from);
      const url = buildFilePublicUrl(site, to);
      const created = Number(record.dateCreated) || 0;
      Object.assign(record, {
        path: to,
        name: path.posix.basename(to),
        url: to,
        fullUrl:
          created > 0
            ? `${url}${url.indexOf("?") === -1 ? "?t=" : "&t="}${created}`
            : url,
      });
      moved.push(record);
      return true;
    }
    return !taken.has(from);
  });
  store.envelope.data.files = kept;
  store.buildIndexes();
  store.save();
  return moved.map(copy);
}

/** " (2 pages updated)" for a commit message, or "". */
function pagesNote(count) {
  if (count === 0) {
    return "";
  }
  return ` (${count} ${count === 1 ? "page" : "pages"} updated)`;
}

module.exports = {
  RelocationError,
  planReferences,
  relocate,
  moveRecords,
  pagesNote,
};
