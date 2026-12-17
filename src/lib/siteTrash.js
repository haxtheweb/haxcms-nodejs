"use strict";
/**
 * A site's trash: pages deleted from a site, kept outside the served tree so
 * they can be restored (haxtheweb/issues#3466). Mirrors lib/SiteTrash.php in
 * haxcms-php; both backends keep the same layout and answers.
 *
 * Invariants:
 *  - Trash lives at <_config>/trash/<site id>/, never inside a site folder,
 *    so no web server, static build, export or publish can reach it.
 *  - The trash path is always built here from a loaded site's id, never from
 *    a path a client sends; an entry id is a plain token checked against
 *    TRASH_ENTRY_PATTERN before it touches the filesystem.
 *  - An entry is <page id>-<time>-<random>/ holding the page's folder as
 *    page/ and entry.json: the site.json item as it was, when, by whom and how.
 *  - A page folder is moved, not copied then forgotten: a single rename() on
 *    one filesystem, or copy, verify, then delete across filesystems, so a
 *    failure part way leaves the page where it was.
 *  - Restoring is a forward change (a new git commit), never a revert; the
 *    entry is removed only once the page is back in site.json.
 *  - Entries older than RETENTION_DAYS are purged when the trash is read or
 *    written.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { HAXCMS } = require("./HAXCMS.js");
const traceRecorder = require("./plugins/traceRecorder.js");
const coreLog = require("./coreLog.js");
const {
  MAX_MENU_DEPTH,
  lastSiblingOrder,
  levelUnder,
  makeRoomFor,
  parentOf,
  syncIndentToDepth,
} = require("./outlineUpkeep.js");

const RETENTION_DAYS = 30;
const TRASH_ENTRY_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

function now() {
  return Math.floor(Date.now() / 1000);
}

/**
 * The trash folder for site, or null when there is no config folder or the
 * site has no usable id. Created on demand when create is true.
 */
function siteTrashDirectory(site, create = false) {
  const config = HAXCMS.configDirectory;
  if (typeof config !== "string" || config === "" || !fs.existsSync(config)) {
    return null;
  }
  const siteId =
    site && site.manifest && site.manifest.id ? String(site.manifest.id) : "";
  if (!TRASH_ENTRY_PATTERN.test(siteId)) {
    return null;
  }
  const dir = path.join(config, "trash", siteId);
  if (create && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function realPathOrNull(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

/**
 * The folder holding page's files, when it is a folder of its own strictly
 * inside this site's pages/ directory that no other page listed in items
 * shares; null otherwise (then there is nothing to move).
 */
function pageFolder(site, page, items = []) {
  if (!page || typeof page.location !== "string" || page.location === "") {
    return null;
  }
  const pagesDirectory = realPathOrNull(path.join(site.siteDirectory, "pages"));
  const folder = path.dirname(path.join(site.siteDirectory, page.location));
  const resolved = realPathOrNull(folder);
  if (!pagesDirectory || !resolved) {
    return null;
  }
  try {
    if (fs.lstatSync(folder).isSymbolicLink()) {
      return null;
    }
  } catch {
    return null;
  }
  if (!resolved.startsWith(pagesDirectory + path.sep)) {
    return null;
  }
  for (const other of items) {
    if (
      other &&
      String(other.id) !== String(page.id) &&
      typeof other.location === "string" &&
      realPathOrNull(
        path.dirname(path.join(site.siteDirectory, other.location)),
      ) === resolved
    ) {
      return null;
    }
  }
  return resolved;
}

function removeTree(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // nothing left to remove
  }
}

function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    const source = path.join(from, name);
    const stat = fs.lstatSync(source);
    if (stat.isSymbolicLink()) {
      continue;
    }
    if (stat.isDirectory()) {
      copyTree(source, path.join(to, name));
    } else {
      fs.copyFileSync(source, path.join(to, name));
    }
  }
}

function sameTree(a, b) {
  for (const name of fs.readdirSync(a)) {
    const source = path.join(a, name);
    const stat = fs.lstatSync(source);
    if (stat.isSymbolicLink()) {
      continue;
    }
    const target = path.join(b, name);
    if (!fs.existsSync(target)) {
      return false;
    }
    if (stat.isDirectory()) {
      if (!fs.statSync(target).isDirectory() || !sameTree(source, target)) {
        return false;
      }
    } else if (fs.statSync(target).size !== stat.size) {
      return false;
    }
  }
  return true;
}

/**
 * Move a folder: rename() where it can (one step on one filesystem), else
 * copy, check every file arrived, then delete the source.
 */
function moveFolder(from, to) {
  if (!fs.existsSync(from) || fs.existsSync(to)) {
    return false;
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
    return true;
  } catch {
    // another filesystem: copy, verify, delete below
  }
  try {
    copyTree(from, to);
    if (!sameTree(from, to)) {
      throw new Error("copy incomplete");
    }
  } catch {
    removeTree(to);
    return false;
  }
  removeTree(from);
  return !fs.existsSync(from);
}

function readEntry(entry) {
  try {
    const record = JSON.parse(
      fs.readFileSync(path.join(entry, "entry.json"), "utf8"),
    );
    return record && typeof record === "object" ? record : null;
  } catch {
    return null;
  }
}

function entryDirectory(site, entryId) {
  if (typeof entryId !== "string" || !TRASH_ENTRY_PATTERN.test(entryId)) {
    return null;
  }
  const trash = siteTrashDirectory(site, false);
  if (!trash) {
    return null;
  }
  const entry = path.join(trash, entryId);
  try {
    const stat = fs.lstatSync(entry);
    return stat.isDirectory() && !stat.isSymbolicLink() ? entry : null;
  } catch {
    return null;
  }
}

/**
 * Remove entries older than RETENTION_DAYS.
 */
function purgeExpired(site) {
  const trash = siteTrashDirectory(site, false);
  if (!trash || !fs.existsSync(trash)) {
    return;
  }
  const cutoff = now() - RETENTION_DAYS * 86400;
  for (const name of fs.readdirSync(trash)) {
    if (!TRASH_ENTRY_PATTERN.test(name)) {
      continue;
    }
    const record = readEntry(path.join(trash, name));
    if (record && parseInt(record.deletedAt, 10) < cutoff) {
      removeTree(path.join(trash, name));
    }
  }
}

/**
 * Move page's folder into the trash with a record of the page as it is now.
 * via is "deleteNode" or "saveOutline"; items is the outline the page is
 * still part of. Returns the entry id, or null when the page has no folder
 * of its own to keep (the delete still goes ahead). Throws when a folder
 * exists but cannot be moved, so the caller leaves the page alone.
 */
function trashPage(site, page, via, items, userName = "") {
  const folder = pageFolder(site, page, items);
  if (!folder) {
    return null;
  }
  const trash = siteTrashDirectory(site, true);
  if (!trash) {
    throw new Error("Trash is not available for this site");
  }
  purgeExpired(site);
  const pageId = String(page.id)
    .replace(/[^A-Za-z0-9_-]/g, "")
    .substring(0, 100);
  const entryId =
    pageId + "-" + now() + "-" + crypto.randomBytes(4).toString("hex");
  const entry = path.join(trash, entryId);
  fs.mkdirSync(entry, { recursive: true });
  const record = {
    id: entryId,
    item: JSON.parse(JSON.stringify(page)),
    deletedAt: now(),
    deletedBy: String(userName || ""),
    via: via === "saveOutline" ? "saveOutline" : "deleteNode",
  };
  try {
    fs.writeFileSync(
      path.join(entry, "entry.json"),
      JSON.stringify(record, null, 4),
    );
  } catch (error) {
    removeTree(entry);
    coreLog.writeFailed(
      "deleting the page, writing",
      path.join(entry, "entry.json"),
      error,
    );
    throw new Error("Could not move the page into the trash");
  }
  traceRecorder.file("write", path.join(entry, "entry.json"));
  if (!moveFolder(folder, path.join(entry, "page"))) {
    removeTree(entry);
    coreLog.writeFailed(
      "deleting the page, moving",
      folder,
      "the folder could not be moved into the trash",
    );
    throw new Error("Could not move the page into the trash");
  }
  // spec/06 traces: the page leaves the site folder
  if (typeof page.location === "string" && page.location) {
    traceRecorder.file("delete", path.join(site.siteDirectory, page.location));
  }
  return entryId;
}

/**
 * Put a trashed page folder back where it came from, used when the delete
 * that trashed it did not go through. The entry is removed.
 */
function undoTrashPage(site, entryId, folder) {
  const entry = entryDirectory(site, entryId);
  if (!entry) {
    return false;
  }
  const kept = path.join(entry, "page");
  if (
    fs.existsSync(kept) &&
    folder &&
    !fs.existsSync(folder) &&
    !moveFolder(kept, folder)
  ) {
    return false;
  }
  removeTree(entry);
  return true;
}

/**
 * The entries in site's trash, newest first: id, the page's id, title, slug
 * and parent, when and by whom it was deleted, and how.
 */
function listEntries(site) {
  purgeExpired(site);
  const trash = siteTrashDirectory(site, false);
  const entries = [];
  if (!trash || !fs.existsSync(trash)) {
    return entries;
  }
  for (const name of fs.readdirSync(trash)) {
    if (!TRASH_ENTRY_PATTERN.test(name)) {
      continue;
    }
    const record = readEntry(path.join(trash, name));
    if (!record) {
      continue;
    }
    const item =
      record.item && typeof record.item === "object" ? record.item : {};
    entries.push({
      id: name,
      itemId: item.id !== undefined ? String(item.id) : "",
      title: item.title !== undefined ? String(item.title) : "",
      slug: item.slug !== undefined ? String(item.slug) : "",
      parent:
        item.parent !== undefined && item.parent !== null && item.parent !== ""
          ? String(item.parent)
          : null,
      deletedAt: parseInt(record.deletedAt, 10) || 0,
      deletedBy: record.deletedBy !== undefined ? String(record.deletedBy) : "",
      via: record.via !== undefined ? String(record.via) : "deleteNode",
    });
  }
  entries.sort((a, b) =>
    a.deletedAt === b.deletedAt
      ? a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0
      : b.deletedAt - a.deletedAt,
  );
  return entries;
}

/**
 * Restore one entry: its folder goes back into pages/ and its item back into
 * site.json in its previous place: under its old parent at the order it had,
 * with the page now there and those after it moved down one. When that
 * parent is gone (or too deep) it goes to the top level, after its siblings;
 * so does a page whose old order is past the end. It gets a slug no other
 * page uses. Returns { page } or { status, message }.
 */
async function restore(site, entryId) {
  const entry = entryDirectory(site, entryId);
  if (!entry) {
    return { status: 404, message: "Trash entry not found" };
  }
  const record = readEntry(entry);
  if (
    !record ||
    !record.item ||
    typeof record.item !== "object" ||
    record.item.id === undefined
  ) {
    return { status: 404, message: "Trash entry not found" };
  }
  const page = HAXCMS.outlineSchema.newItem();
  Object.assign(page, record.item);
  if (site.loadNode(page.id)) {
    return {
      status: 409,
      message: "A page with this id is already in the site",
    };
  }
  const items = site.manifest.items;
  let parent =
    page.parent !== undefined &&
    page.parent !== null &&
    page.parent !== "" &&
    site.loadNode(page.parent)
      ? page.parent
      : null;
  if (parent !== null && levelUnder(items, parent) > MAX_MENU_DEPTH) {
    parent = null;
  }
  const oldParent = parentOf(page);
  page.parent = parent;
  const end = lastSiblingOrder(items, parent) + 1;
  const was = parseInt(record.item.order, 10);
  const backInPlace =
    (oldParent === null ? null : String(oldParent)) ===
      (parent === null ? null : String(parent)) &&
    Number.isFinite(was) &&
    was >= 0 &&
    was < end;
  page.order = backInPlace ? was : end;
  // sibling orders as they are, to put back if the outline cannot be saved
  const ordersBefore = items.map((item) => [item, item.order]);
  if (backInPlace) {
    makeRoomFor(items, page);
  }
  let location = typeof page.location === "string" ? page.location : "";
  let target = path.dirname(path.join(site.siteDirectory, location));
  if (
    location === "" ||
    location.indexOf("..") !== -1 ||
    location.indexOf("pages/") !== 0 ||
    fs.existsSync(target)
  ) {
    location =
      "pages/" +
      String(page.id).replace(/[^A-Za-z0-9_-]/g, "") +
      "-restored-" +
      crypto.randomBytes(3).toString("hex") +
      "/index.html";
    target = path.dirname(path.join(site.siteDirectory, location));
  }
  page.location = location;
  const slug =
    typeof page.slug === "string" && page.slug !== ""
      ? page.slug
      : HAXCMS.cleanTitle(page.title);
  page.slug = site.getUniqueSlugName(slug, page, false);
  const kept = path.join(entry, "page");
  if (fs.existsSync(kept) && !moveFolder(kept, target)) {
    return { status: 500, message: "Could not move the page out of the trash" };
  }
  site.manifest.items.push(page);
  syncIndentToDepth(site.manifest.items);
  try {
    await site.manifest.save(false);
  } catch {
    site.manifest.items.pop();
    ordersBefore.forEach(([item, order]) => {
      item.order = order;
    });
    moveFolder(target, kept);
    return { status: 500, message: "Could not save the site outline" };
  }
  removeTree(entry);
  await site.updateAlternateFormats();
  await site.gitCommit(
    "Page restored from trash: " + page.title + " (" + page.id + ")",
  );
  return { page };
}

/**
 * Delete one entry for good. Returns false when there is no such entry.
 */
function purge(site, entryId) {
  const entry = entryDirectory(site, entryId);
  if (!entry) {
    return false;
  }
  removeTree(entry);
  return !fs.existsSync(entry);
}

/**
 * Delete every entry in site's trash for good; returns how many.
 */
function emptyTrash(site) {
  let count = 0;
  for (const entry of listEntries(site)) {
    if (purge(site, entry.id)) {
      count++;
    }
  }
  return count;
}

module.exports = {
  RETENTION_DAYS,
  TRASH_ENTRY_PATTERN,
  siteTrashDirectory,
  pageFolder,
  trashPage,
  undoTrashPage,
  listEntries,
  restore,
  purge,
  emptyTrash,
  purgeExpired,
  moveFolder,
};
