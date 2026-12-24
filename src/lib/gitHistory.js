"use strict";

// Whether a site's git history is being recorded.
//
// Invariants (haxcms-php lib/GitHistory.php keeps the same ones):
// - a save never fails because its history could not be recorded, but the
//   failure is never silent: it is logged and the Status page names the site
//   until a later commit works;
// - "nothing changed, so nothing to commit" is not a failure. That is read
//   from the work tree, never from git's messages, which are translated;
// - git makes index.lock for the length of one command. One older than
//   STALE_LOCK_MS was left behind by a git process that died, and is removed
//   so the site's history starts recording again;
// - a record is one small file per site in <config>/tmp/git-history, so two
//   sites never write the same file. It holds the site's name, when recording
//   stopped and git's reason without any absolute HAXcms path.

const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const coreLog = require("./coreLog.js");
const { writeFileAtomic } = require("./ConfigStorage.js");

const STALE_LOCK_MS = 10 * 60 * 1000;

function configDirectory() {
  const { HAXCMS } = require("./HAXCMS.js");
  return HAXCMS && typeof HAXCMS.configDirectory === "string"
    ? HAXCMS.configDirectory
    : "";
}

function recordsDirectory(config = configDirectory()) {
  return config ? path.join(config, "tmp", "git-history") : "";
}

function siteName(site) {
  const manifest = site && site.manifest;
  return manifest && manifest.metadata && manifest.metadata.site
    ? String(manifest.metadata.site.name || "")
    : "";
}

/** The record file of a site, or "" when the site has no usable id. */
function recordFile(site) {
  const directory = recordsDirectory();
  const id = site && site.manifest ? String(site.manifest.id || "") : "";
  return directory && /^[A-Za-z0-9_-]{1,128}$/.test(id)
    ? path.join(directory, `${id}.json`)
    : "";
}

/** Remove an index.lock a dead git process left behind; true when one was. */
function clearStaleIndexLock(siteDirectory, now = Date.now()) {
  const lock = path.join(siteDirectory, ".git", "index.lock");
  try {
    const stat = fs.lstatSync(lock);
    if (!stat.isFile() || now - stat.mtimeMs < STALE_LOCK_MS) {
      return false;
    }
    fs.unlinkSync(lock);
  } catch {
    return false;
  }
  coreLog.write(
    null,
    "warning",
    `removed a stale git lock (${coreLog.relativePath(lock)}); history was not being recorded`,
  );
  return true;
}

/** Whether the work tree holds changes no commit has; true when git can't say. */
function hasUncommittedChanges(siteDirectory) {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["status", "--porcelain"],
      { cwd: siteDirectory, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => resolve(!!error || String(stdout).trim() !== ""),
    );
  });
}

/** A commit failed: log it and record it for the Status page. Never throws. */
function recordFailure(site, error) {
  const message = coreLog.cleanMessage(
    (error && error.message) || error || "git commit failed",
  );
  const name = siteName(site);
  console.error(`HAXcms: history of site ${name} not recorded: ${message}`);
  coreLog.write(
    null,
    "error",
    `history of site ${name} was not recorded: ${message}`,
  );
  try {
    const file = recordFile(site);
    if (file) {
      let since = new Date().toISOString();
      try {
        since = JSON.parse(fs.readFileSync(file, "utf8")).since || since;
      } catch {
        // the first failure
      }
      writeFileAtomic(file, JSON.stringify({ site: name, since, message }));
    }
  } catch {
    // the log has it
  }
}

/** A commit worked: the site is no longer named on the Status page. */
function clearFailure(site) {
  try {
    const file = recordFile(site);
    if (file) {
      fs.unlinkSync(file);
    }
  } catch {
    // there was no record
  }
}

/**
 * Sites whose last commit failed, by name. A site that is no longer in
 * sitesDirectory (deleted, archived, renamed) is left out.
 */
function listFailures(config, sitesDirectory) {
  const directory = recordsDirectory(config);
  let files = [];
  try {
    files = fs.readdirSync(directory).filter((file) => file.endsWith(".json"));
  } catch {
    return [];
  }
  const failures = [];
  for (const file of files) {
    try {
      const record = JSON.parse(
        fs.readFileSync(path.join(directory, file), "utf8"),
      );
      const name = String(record.site || "");
      if (
        name !== "" &&
        path.basename(name) === name &&
        fs.existsSync(path.join(sitesDirectory, name, "site.json"))
      ) {
        failures.push({ site: name, since: String(record.since || "") });
      }
    } catch {
      // an unreadable record says nothing
    }
  }
  return failures.sort((a, b) => (a.site < b.site ? -1 : 1));
}

module.exports = {
  STALE_LOCK_MS,
  clearStaleIndexLock,
  hasUncommittedChanges,
  recordFailure,
  clearFailure,
  listFailures,
};
