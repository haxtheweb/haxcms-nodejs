"use strict";

// Moving files between folders and making, renaming and deleting folders
// under a site's files/ (haxtheweb/issues#3525). The rules for a folder are
// in fileFolders.js, and what a move does to the pages that use a file in
// fileRelocation.js. Same as haxcms-php lib/FileFolderOperations.php. Each
// function returns { data, commitMessage }; the caller commits.

const fs = require("fs");
const path = require("path");
const FilesDataStore = require("./FilesDataStore.js");
const folders = require("./fileFolders.js");
const {
  relocate,
  moveRecords,
  pagesNote,
  RelocationError,
} = require("./fileRelocation.js");
const pluginSystem = require("./plugins/pluginSystem.js");

const { FolderError, MESSAGES } = folders;
const MAX_FILES = 500;

const under = (folder) => (folder === "" ? "files" : `files/${folder}`);
const label = (count) => `${count} ${count === 1 ? "file" : "files"}`;

function summaryOf(site, folderPath) {
  return folders
    .listFolders(site, new FilesDataStore(site).getRecords())
    .find((folder) => folder.path === folderPath);
}

// what a move found or changed, for the answer
function outcome(result, opts) {
  const kept = opts.preview === true || opts.updateReferences === false;
  return {
    pages: result.pages,
    otherPlaces: result.places,
    pagesUpdated: kept ? 0 : result.pages.length,
    referencesUpdated: !kept,
  };
}

/** The file hooks around moving files; a veto throws before anything moves. */
async function fileHooks(site, records, moves, actor) {
  const listening =
    process.env.HAXCMS_PLUGINS !== "off" &&
    (await pluginSystem.listening(site));
  const subject = (record, filePath) => ({
    id: record.uuid || null,
    name: path.posix.basename(filePath),
    path: filePath,
    mimeType: record.mimetype || "",
    size: record.size || 0,
    operation: "move",
  });
  if (!listening) {
    return async () => {};
  }
  const subjects = records.map((record) => ({
    before: subject(record, record.path),
    after: subject(record, moves.get(record.path)),
  }));
  for (const one of subjects) {
    const pre = await pluginSystem.before(
      site,
      "file",
      one.before,
      one.before,
      { user: actor },
    );
    if (pre.veto) {
      throw new RelocationError(pre.veto.message, pre.veto.status || 409);
    }
  }
  return async () => {
    for (const one of subjects) {
      try {
        await pluginSystem.after(site, "file", one.after, one.before, {
          user: actor,
        });
      } catch {
        // the files have moved; a plugin failing afterwards never undoes it
      }
    }
  };
}

/** A file in the index as a real file on disk, or throws. */
function sourceOf(root, record) {
  const relative = String(record.path).replace(/^files\//, "");
  const parts = relative.split("/");
  const absolute = path.join(root, ...parts);
  let stats = null;
  try {
    stats = fs.lstatSync(absolute);
  } catch {
    stats = null;
  }
  if (
    parts.indexOf("..") !== -1 ||
    folders.folderState(root, parts.slice(0, -1).join("/")) !== "folder" ||
    !stats ||
    !stats.isFile()
  ) {
    throw new FolderError("Requested file was not found", 404);
  }
  return absolute;
}

/**
 * Move files into a folder, made if it isn't there. Files already in it stay.
 * @param {object} site
 * @param {string[]} uuids
 * @param {string} folder where to, under files/ ("" is files/ itself)
 * @param {{ preview?: boolean, updateReferences?: boolean, actor?: object }} opts
 */
async function moveFiles(site, uuids, folder, opts = {}) {
  const to = folders.usableFolder(folder);
  if (
    !Array.isArray(uuids) ||
    uuids.length === 0 ||
    uuids.length > MAX_FILES ||
    !uuids.every((uuid) => typeof uuid === "string")
  ) {
    throw new FolderError(`Name from 1 to ${MAX_FILES} files to move`);
  }
  const root = folders.filesRoot(site);
  if (folders.folderState(root, to) === "blocked") {
    throw new FolderError(MESSAGES.file);
  }
  const store = new FilesDataStore(site);
  const moves = new Map();
  const steps = [];
  const records = [];
  for (const uuid of new Set(uuids)) {
    const record = store.getByUuid(uuid);
    if (!record || !record.path) {
      throw new FolderError("Requested file was not found", 404);
    }
    const from = sourceOf(root, record);
    const target = `${under(to)}/${path.posix.basename(record.path)}`;
    if (target !== record.path) {
      moves.set(record.path, target);
      steps.push({ from, to: path.join(site.siteDirectory, target), target });
      records.push(record);
    }
  }
  // two of them can have the same name in different folders
  const targets = steps.map((step) => step.target);
  const conflicts = targets.filter(
    (target, i) =>
      targets.indexOf(target) !== i ||
      fs.existsSync(path.join(site.siteDirectory, target)),
  );
  if (conflicts.length > 0) {
    const error = new FolderError(MESSAGES.file);
    error.conflicts = Array.from(new Set(conflicts));
    throw error;
  }
  const data = {
    folder: under(to),
    moves: Array.from(moves, ([from, target]) => ({ from, to: target })),
  };
  if (moves.size === 0) {
    return {
      commitMessage: "",
      data: {
        ...data,
        files: [],
        ...outcome({ pages: [], places: [] }, opts),
      },
    };
  }
  let after = async () => {};
  const result = await relocate(site, moves, {
    ...opts,
    move: async () => {
      after = await fileHooks(site, records, moves, opts.actor || null);
      folders.makeFolder(site, to);
      const done = [];
      try {
        for (const step of steps) {
          fs.renameSync(step.from, step.to);
          done.push(step);
        }
      } catch {
        // put back what moved, so the site is as it was
        done.reverse().forEach((step) => fs.renameSync(step.to, step.from));
        throw new RelocationError("Unable to move file", 500);
      }
      return moveRecords(site, moves);
    },
  });
  await after();
  const what =
    moves.size === 1
      ? `File moved: ${data.moves[0].from} -> ${data.moves[0].to}`
      : `${label(moves.size)} moved to ${under(to)}`;
  return {
    commitMessage:
      opts.preview === true
        ? ""
        : what + pagesNote(outcome(result, opts).pagesUpdated),
    data: { ...data, files: result.moved || [], ...outcome(result, opts) },
  };
}

/** Make a folder, and the ones above it. */
function createFolder(site, value) {
  const folder = folders.usableFolder(value);
  if (folder === "") {
    throw new FolderError(MESSAGES.name);
  }
  if (folders.folderState(folders.filesRoot(site), folder) === "folder") {
    throw new FolderError(MESSAGES.exists);
  }
  const absolute = folders.makeFolder(site, folder);
  // git keeps no empty folder, so a clone of the site would lose it
  fs.writeFileSync(path.join(absolute, folders.KEEP), "");
  return {
    commitMessage: `Folder added: ${under(folder)}`,
    data: { folder: summaryOf(site, under(folder)) },
  };
}

/**
 * Rename a folder where it is; every file in it, at any depth, keeps its
 * uuid.
 */
async function renameFolder(site, value, newName, opts = {}) {
  const source = folders.existingFolder(site, value);
  if (source.folder === "") {
    throw new FolderError(MESSAGES.root);
  }
  const name = typeof newName === "string" ? newName.trim() : "";
  const parent = source.folder.split("/").slice(0, -1).join("/");
  const to = parent === "" ? name : `${parent}/${name}`;
  // only the new name has to follow the rule: a folder above may be older
  const problem =
    name === "" || name.indexOf("/") !== -1 || name.toLowerCase() === "files"
      ? MESSAGES.name
      : folders.folderProblem(name);
  if (problem !== "" && !(problem === MESSAGES.managed && parent !== "")) {
    throw new FolderError(problem);
  }
  const target = path.join(path.dirname(source.absolute), name);
  if (fs.existsSync(target)) {
    throw new FolderError(MESSAGES.exists);
  }
  const store = new FilesDataStore(site);
  await store.reconcileMissingFromDisk();
  const prefix = `${under(source.folder)}/`;
  const records = store
    .getRecords()
    .filter((record) => String(record.path || "").startsWith(prefix));
  const moves = new Map(
    records.map((record) => [
      record.path,
      `${under(to)}/${record.path.slice(prefix.length)}`,
    ]),
  );
  let after = async () => {};
  const result = await relocate(site, moves, {
    ...opts,
    move: async () => {
      after = await fileHooks(site, records, moves, opts.actor || null);
      fs.renameSync(source.absolute, target);
      return moveRecords(site, moves);
    },
  });
  await after();
  const found = outcome(result, opts);
  return {
    commitMessage:
      opts.preview === true
        ? ""
        : `Folder renamed: ${under(source.folder)} -> ${under(to)}` +
          pagesNote(found.pagesUpdated),
    data: {
      source: under(source.folder),
      folder:
        opts.preview === true
          ? { path: under(to), name }
          : summaryOf(site, under(to)),
      files: records.length,
      ...found,
    },
  };
}

/** Delete a folder with nothing in it. */
function deleteFolder(site, value) {
  const source = folders.existingFolder(site, value);
  if (source.folder === "") {
    throw new FolderError(MESSAGES.root);
  }
  if (!folders.isEmptyFolder(source.absolute)) {
    throw new FolderError(MESSAGES.full, 409);
  }
  fs.readdirSync(source.absolute).forEach((name) =>
    fs.unlinkSync(path.join(source.absolute, name)),
  );
  fs.rmdirSync(source.absolute);
  return {
    commitMessage: `Folder deleted: ${under(source.folder)}`,
    data: { folder: under(source.folder), deleted: true },
  };
}

module.exports = {
  MAX_FILES,
  moveFiles,
  createFolder,
  renameFolder,
  deleteFolder,
};
