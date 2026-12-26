"use strict";

// Folders under a site's files/ (haxtheweb/issues#3525): the rules for a
// folder's name, and the folders a site has. Same rules and messages as
// haxcms-php lib/FileFolders.php.
//
// Invariants:
// - a folder made or moved into follows the upload rule (createFile's
//   subfolder): every name starts with a letter or digit and holds only
//   letters, digits, ".", "_" and "-", at most 64 characters, at most 8
//   levels, never haxcms-managed/ (the files HAXcms generates);
// - a folder that is already there may have a name the rule refuses (an
//   import, a copied site): it can be listed, opened, renamed and emptied,
//   but nothing is put into it under that name;
// - every folder used is a real folder inside files/: no "..", no hidden
//   folder, no link anywhere on the way to it;
// - only an empty folder is deleted. The .gitkeep that keeps an empty folder
//   in the site's git, and what a desktop leaves behind, don't count.

const fs = require("fs");
const path = require("path");

const MAX_LEVELS = 8;
const MAX_NAME = 64;
const NAME = /^[a-z0-9][a-z0-9._-]*$/i;
const MANAGED = "haxcms-managed";
const KEEP = ".gitkeep";
// files that don't make a folder "in use"
const LEFTOVERS = [KEEP, ".DS_Store", "._.DS_Store"];

const MESSAGES = {
  name: "A folder name starts with a letter or number and has only letters, numbers, dots, dashes and underscores",
  long: `A folder name can have at most ${MAX_NAME} characters`,
  deep: `Folders can go at most ${MAX_LEVELS} levels deep`,
  managed: "That folder is kept for the files HAXcms makes",
  missing: "That folder was not found",
  exists: "A folder with this name already exists",
  full: "Only an empty folder can be deleted",
  root: "The top files folder can't be changed",
  file: "A file with this name already exists",
};

class FolderError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "FolderError";
    this.status = status;
  }
}

/**
 * The path under files/ a value names: slashes at the ends and a leading
 * "files/" dropped, "" for files/ itself, null when it isn't text.
 */
function relativeFolder(value) {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string" || value.indexOf("\0") !== -1) {
    return null;
  }
  const folder = value.trim().replace(/^\/+|\/+$/g, "");
  if (folder.toLowerCase() === "files") {
    return "";
  }
  return folder.toLowerCase().indexOf("files/") === 0
    ? folder.slice("files/".length).replace(/^\/+/, "")
    : folder;
}

/**
 * What is wrong with a folder to be made or moved into, in plain words, or
 * "" when it can be used.
 */
function folderProblem(value) {
  const folder = relativeFolder(value);
  if (folder === null) {
    return MESSAGES.name;
  }
  if (folder === "") {
    return "";
  }
  const parts = folder.split("/");
  if (parts[0].toLowerCase() === MANAGED) {
    return MESSAGES.managed;
  }
  if (parts.length > MAX_LEVELS) {
    return MESSAGES.deep;
  }
  for (const part of parts) {
    if (!NAME.test(part)) {
      return MESSAGES.name;
    }
    if (part.length > MAX_NAME) {
      return MESSAGES.long;
    }
  }
  return "";
}

/** The folder to be made or moved into, under files/; throws when refused. */
function usableFolder(value) {
  const problem = folderProblem(value);
  if (problem !== "") {
    throw new FolderError(problem);
  }
  return relativeFolder(value);
}

/** The real path of a site's files/ folder. */
function filesRoot(site) {
  const siteRoot = fs.realpathSync(path.resolve(site.siteDirectory));
  const root = path.join(siteRoot, "files");
  let stats = null;
  try {
    stats = fs.lstatSync(root);
  } catch {
    stats = null;
  }
  if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new FolderError("Files directory was not found", 404);
  }
  return root;
}

/**
 * Whether every step from files/ to folder is a real folder: "folder",
 * "missing" (some step isn't there), or "blocked" (a link or a file is in
 * the way).
 */
function folderState(root, folder) {
  let at = root;
  for (const part of folder === "" ? [] : folder.split("/")) {
    at = path.join(at, part);
    let stats = null;
    try {
      stats = fs.lstatSync(at);
    } catch {
      return "missing";
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      return "blocked";
    }
  }
  return "folder";
}

/**
 * A folder the site already has, whatever its name: its path under files/
 * and on disk. Throws when it isn't there or isn't one people use.
 */
function existingFolder(site, value) {
  const folder = relativeFolder(value);
  const parts = folder === null || folder === "" ? [] : folder.split("/");
  if (
    folder === null ||
    folder.indexOf("\\") !== -1 ||
    parts.some((part) => part === "" || part.startsWith("."))
  ) {
    throw new FolderError(MESSAGES.missing, 404);
  }
  if (parts.length > 0 && parts[0].toLowerCase() === MANAGED) {
    throw new FolderError(MESSAGES.managed);
  }
  const root = filesRoot(site);
  if (folderState(root, folder) !== "folder") {
    throw new FolderError(MESSAGES.missing, 404);
  }
  return { folder, absolute: path.join(root, ...parts), root };
}

/** Make a usable folder and the ones above it; its path on disk. */
function makeFolder(site, folder) {
  const root = filesRoot(site);
  if (folderState(root, folder) === "blocked") {
    throw new FolderError(MESSAGES.file);
  }
  const absolute = path.join(root, ...(folder === "" ? [] : folder.split("/")));
  fs.mkdirSync(absolute, { recursive: true });
  return absolute;
}

/** Every folder under files/, by path: [{ path, name }], hidden and linked ones left out. */
function foldersOnDisk(site) {
  const out = [];
  const walk = (absolute, folder) => {
    let entries = [];
    try {
      entries = fs.readdirSync(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        entry.name.startsWith(".") ||
        (folder === "" && entry.name.toLowerCase() === MANAGED)
      ) {
        continue;
      }
      const child = folder === "" ? entry.name : `${folder}/${entry.name}`;
      out.push({ path: `files/${child}`, name: entry.name });
      walk(path.join(absolute, entry.name), child);
    }
  };
  try {
    walk(filesRoot(site), "");
  } catch {
    return [];
  }
  return out;
}

const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * The site's folders with what is in each, its own folders included:
 * [{ path, name, parent, files, folders, size }], by path.
 * @param {object} site
 * @param {Array} records the file index's records
 */
function listFolders(site, records) {
  const byFolder = new Map();
  for (const folder of foldersOnDisk(site)) {
    byFolder.set(folder.path, {
      path: folder.path,
      name: folder.name,
      parent: folder.path.slice(0, folder.path.lastIndexOf("/")),
      files: 0,
      folders: 0,
      size: 0,
    });
  }
  // the folders above a path, nearest first
  const above = (itemPath) => {
    const found = [];
    let at = itemPath.lastIndexOf("/");
    while (at > 0) {
      const folder = byFolder.get(itemPath.slice(0, at));
      if (folder) {
        found.push(folder);
      }
      at = itemPath.lastIndexOf("/", at - 1);
    }
    return found;
  };
  for (const record of Array.isArray(records) ? records : []) {
    for (const folder of above(String((record && record.path) || ""))) {
      folder.files += 1;
      folder.size += Number(record.size) || 0;
    }
  }
  for (const folder of byFolder.values()) {
    for (const parent of above(folder.path)) {
      parent.folders += 1;
    }
  }
  return Array.from(byFolder.values()).sort(byPath);
}

/** Whether a folder on disk has nothing in it that counts. */
function isEmptyFolder(absolute) {
  return fs
    .readdirSync(absolute)
    .every((name) => LEFTOVERS.indexOf(name) !== -1);
}

module.exports = {
  FolderError,
  MESSAGES,
  KEEP,
  relativeFolder,
  folderProblem,
  usableFolder,
  existingFolder,
  filesRoot,
  folderState,
  makeFolder,
  listFolders,
  isEmptyFolder,
};
