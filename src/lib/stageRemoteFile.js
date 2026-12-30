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
//
// `offline` (createOfflineHosts) is shared by the files of one import: once its
// host has not answered several times in a row, the rest of that host's files
// are skipped at once, so a website that is gone does not hold the import for
// a timeout per image (haxtheweb/issues#3585).
async function stageRemoteFile(url, stagingRoot, idx, relPath, offline = null) {
  if (offline && offline.gaveUpOn(url)) {
    return null;
  }
  try {
    let response;
    try {
      response = await safeFetchLib.safeFetch(url);
    } catch (e) {
      if (offline) {
        offline.noAnswer(url, e);
      }
      return null;
    }
    if (offline) {
      offline.answered(url);
    }
    if (!response || !response.ok) {
      return null;
    }
    const buf = Buffer.from(await response.arrayBuffer());
    return stageFileBuffer(buf, stagingRoot, idx, relPath);
  } catch {
    return null;
  }
}

// how many files in a row a host may leave unanswered before the rest are skipped
const OFFLINE_AFTER = 3;
// safeFetch's own codes that mean no answer came; its others are refusals
const NO_ANSWER = ["SSRF_DNS", "SSRF_TIMEOUT", "SSRF_ABORT"];

/**
 * Which hosts have stopped answering during one import. Any answer, a 404 too,
 * says a host is there and starts its count again; a refusal of our own (an
 * address the SSRF guard blocks, a file over the size limit) says nothing
 * about it. Kept the same in haxcms-php (HAXCMSOfflineHosts).
 */
function createOfflineHosts() {
  const misses = new Map();
  const hostOf = (url) => {
    try {
      return new URL(url).host;
    } catch {
      return "";
    }
  };
  return {
    gaveUpOn: (url) => (misses.get(hostOf(url)) || 0) >= OFFLINE_AFTER,
    answered: (url) => {
      misses.delete(hostOf(url));
    },
    noAnswer: (url, error) => {
      const code = String((error && error.code) || "");
      if (code.startsWith("SSRF_") && !NO_ANSWER.includes(code)) {
        return;
      }
      misses.set(hostOf(url), (misses.get(hostOf(url)) || 0) + 1);
    },
  };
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

// What core allows when it copies an importer's files out of an upload: the
// plugin has read the archive by then, and a large course backup is tens of
// thousands of small files.
const ARCHIVE_IMPORT_ENTRIES = 50000;

/**
 * Copy entries of an uploaded archive into the bulk-import staging root, a
 * part at a time, for an importer plugin's files: [{ path, entry }]
 * (haxtheweb/issues#3493). All of them in one call, so a gzipped tar is read
 * once (haxtheweb/issues#3585). The plugin spec's own reader does the work, so
 * the guards are the ones ctx.archive keeps: a per-entry cap, a zip-bomb
 * ratio, and the bytes written checked against the entry's stated size.
 * `wanted` is [{ entry, name, inside? }], inside naming the archive in the
 * archive that holds the entry; resolves to { path } or { problem } for each,
 * in order.
 */
async function stageArchiveEntries(archivePath, wanted, stagingRoot) {
  const copy = wanted.map(({ entry, name, inside }, idx) => ({
    entry: String(entry),
    inside: typeof inside === "string" ? inside : undefined,
    dest: path.join(
      stagingRoot,
      "haximp-" +
        Date.now() +
        "-" +
        idx +
        "-" +
        crypto.randomUUID() +
        path.extname(name || ""),
    ),
  }));
  let done;
  try {
    // Security (SEC-UPLOAD): each staged file is created exclusive at 0600 before anything is written to it
    copy.forEach(({ dest }) =>
      fs.writeFileSync(dest, "", { mode: 0o600, flag: "wx" }),
    );
    const { extractArchiveEntries } = await import(
      "./plugins/spec/harness/memory-backend.mjs"
    );
    done = await extractArchiveEntries({ path: archivePath }, copy, {
      maxEntries: ARCHIVE_IMPORT_ENTRIES,
    });
  } catch (e) {
    done = copy.map(() => ({ problem: (e && e.message) || "copy failed" }));
  }
  return copy.map(({ dest }, i) => {
    if (done[i].problem === undefined) {
      return { path: dest };
    }
    fs.rmSync(dest, { force: true });
    // Security (SEC-ROUTE): only the reader's own message (an entry name and a limit), never a path
    return { problem: String(done[i].problem).replace(stagingRoot, "") };
  });
}

module.exports = {
  createOfflineHosts,
  getBulkImportStagingRoot,
  stageRemoteFile,
  stageFileBuffer,
  stageArchiveEntries,
};
