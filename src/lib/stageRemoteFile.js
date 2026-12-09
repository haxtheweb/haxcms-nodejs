"use strict";

const fs = require("fs-extra");
const path = require("path");
const crypto = require("crypto");
const { HAXCMS } = require("./HAXCMS.js");
// reached through the module object so the network boundary can be stubbed in tests
const safeFetchLib = require("./safeFetch.js");

// Bulk-import staging shared by the site importers and createSite (#3060).
// HAXCMSFile.isValidBulkImportStagedPath only accepts real files under
// <configDirectory>/tmp/imports, so a remote file is downloaded here first and
// the staged path then takes the same bulk-import save as any other file.

// Directory under the HAXCMS config tree where bulk-import files are staged,
// created if it does not exist yet.
function getBulkImportStagingRoot() {
  const root = path.join(HAXCMS.configDirectory, "tmp", "imports");
  try {
    fs.ensureDirSync(root);
  } catch {
    // intentionally ignored
  }
  return root;
}

// Fetch a remote file via safeFetch (SSRF-guarded: every resolved address and
// redirect hop is validated and the connection is pinned to the checked
// address) and stage it under the bulk-import root so createSite can move it
// into the site tree. Returns the absolute staged path, or null on any
// fetch/write failure or empty body (the file is simply skipped, matching how
// page fetch failures are handled). idx keeps staged filenames unique across
// the import.
async function stageRemoteFile(url, stagingRoot, idx, relPath) {
  try {
    const response = await safeFetchLib.safeFetch(url);
    if (!response || !response.ok) {
      return null;
    }
    const buf = Buffer.from(await response.arrayBuffer());
    return stageFileBuffer(buf, stagingRoot, idx, relPath);
  } catch {
    return null;
  }
}

// Stage bytes that are already in hand (a file read out of an uploaded site
// zip) the same way: same root, same naming, same exclusive 0600 create.
// Returns the absolute staged path, or null for an empty buffer or a failed
// write.
function stageFileBuffer(buf, stagingRoot, idx, relPath) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return null;
    }
    const ext = path.extname(relPath || "");
    // Security (SEC-UPLOAD): match safeFetchToFile's staging hygiene — exclusive
    // create at 0600 and a crypto-random name instead of Math.random().
    const stagedPath = path.join(
      stagingRoot,
      "haximp-" + Date.now() + "-" + idx + "-" + crypto.randomUUID() + ext,
    );
    fs.writeFileSync(stagedPath, buf, { mode: 0o600, flag: "wx" });
    return stagedPath;
  } catch {
    return null;
  }
}

/**
 * Copy one entry of an uploaded zip into the bulk-import staging root, a part
 * at a time, for an importer plugin's files: [{ path, entry }]
 * (haxtheweb/issues#3493). The plugin spec's own reader does the work, so the
 * guards are the ones ctx.archive keeps: a per-entry cap, a zip-bomb ratio,
 * and the bytes written checked against the entry's stated size.
 * Resolves to { path } or { problem }.
 */
async function stageArchiveEntry(
  archivePath,
  entryName,
  stagingRoot,
  idx,
  relPath,
) {
  const ext = path.extname(relPath || "");
  const stagedPath = path.join(
    stagingRoot,
    "haximp-" + Date.now() + "-" + idx + "-" + crypto.randomUUID() + ext,
  );
  try {
    // Security (SEC-UPLOAD): the staged file is created exclusive at 0600 before anything is written to it
    fs.writeFileSync(stagedPath, "", { mode: 0o600, flag: "wx" });
    const { extractZipEntry } = await import(
      "./plugins/spec/harness/memory-backend.mjs"
    );
    await extractZipEntry({ path: archivePath }, String(entryName), stagedPath);
    return { path: stagedPath };
  } catch (e) {
    try {
      fs.rmSync(stagedPath, { force: true });
    } catch {
      // nothing was staged
    }
    // Security (SEC-ROUTE): only the reader's own message (an entry name and a limit), never a path
    return {
      problem:
        e && e.message
          ? String(e.message).replace(stagingRoot, "")
          : "copy failed",
    };
  }
}

module.exports = {
  getBulkImportStagingRoot,
  stageRemoteFile,
  stageFileBuffer,
  stageArchiveEntry,
};
