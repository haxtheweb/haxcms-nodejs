"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const JSONOutlineSchema = require("./JSONOutlineSchema.js");

/**
 * Managed-files version stamp (haxtheweb/issues#3549): a site refreshes its
 * own managed files on load when the HAXcms that serves it renders them
 * differently from the one that last rebuilt them.
 *
 * Before this, a site's managed files (index.html, build.js, service-worker.js,
 * .htaccess and the rest of getManagedTemplateFiles()) were only rebuilt as a
 * side effect of saving settings, so an upgraded server kept serving the old
 * ones until someone saved.
 *
 * Invariants:
 * - The fingerprint names what decides the rendered output: the HAXcms
 *   version, a hash of the managed-file policy code, and the bytes of every
 *   boilerplate template rebuildManagedFiles() renders. The same install
 *   always gives the same fingerprint; any change to one of those gives a new
 *   one.
 * - The stamp lives in the private config cascade, outside the site folder:
 *   <config>/siteData/<siteUuid>/managed-files.json. A clone, commit or static
 *   build of the site never carries it. The site UUID is the only part of the
 *   path that comes from data and must match SITE_UUID_PATTERN.
 * - A site is refreshed at most once per fingerprint. The stamp is written
 *   with state "started" before the rebuild and "done" after it, and a stamp
 *   naming the current fingerprint in either state means no rebuild. A
 *   rebuild that fails is not retried until the fingerprint changes, so a
 *   broken template can never put a site into a rebuild loop.
 * - The stamp also lists the last APPLIED_KEEP fingerprints the site was
 *   refreshed for (`applied`, newest first), and any of them counts as
 *   current. Two servers with different HAXcms builds can share one config
 *   folder (a rolling deploy, nodes on mixed versions); without the list each
 *   would see the other's stamp as stale and rebuild on every request that
 *   alternated between them. With it each build refreshes a site once. A
 *   build the site already had (a rollback) does not refresh it again on
 *   load; a full rebuild (saving the site's settings) still does.
 * - No stamp, no rebuild: when the stamp cannot be written (no config
 *   directory, unwritable folder, unusable UUID) the site is left as it is,
 *   because without the stamp every load would rebuild again.
 * - A write is atomic (JSONOutlineSchema.writeFileAtomic).
 * Mirrors haxcms-php lib/ManagedFilesStamp.php. Keep both in step.
 */

const SITE_UUID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const FILE_NAME = "managed-files.json";
const STATES = ["started", "done"];
// part of every fingerprint; bump by hand only when the rebuild changes in a
// way neither the version, the templates nor managedFiles.js shows
const STAMP_REVISION = 1;
// how many fingerprints a stamp remembers as applied
const APPLIED_KEEP = 8;
const FINGERPRINT_PATTERN = /^[A-Za-z0-9]{1,128}$/;

/**
 * Where a site's stamp lives, or null when the UUID cannot be used.
 */
function recordPath(configDirectory, siteUuid) {
  const uuid = String(siteUuid || "");
  if (!configDirectory || !SITE_UUID_PATTERN.test(uuid)) {
    return null;
  }
  return path.join(configDirectory, "siteData", uuid, FILE_NAME);
}

/**
 * The stored stamp, or null when there is none or it cannot be read.
 */
function readRecord(configDirectory, siteUuid) {
  const file = recordPath(configDirectory, siteUuid);
  if (!file || !fs.existsSync(file)) {
    return null;
  }
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      data &&
      typeof data === "object" &&
      typeof data.fingerprint === "string" &&
      STATES.includes(data.state)
    ) {
      return {
        version: 1,
        fingerprint: data.fingerprint,
        state: data.state,
        at: typeof data.at === "string" ? data.at : "",
        applied: appliedList(data.fingerprint, data.applied),
      };
    }
  } catch {
    // an unreadable stamp is treated as none; the next refresh replaces it
  }
  return null;
}

// the fingerprints a stamp counts as applied: this one first, then the
// earlier ones it lists, without repeats, at most APPLIED_KEEP
function appliedList(fingerprint, earlier) {
  const list = [];
  const add = (value) => {
    if (
      typeof value === "string" &&
      FINGERPRINT_PATTERN.test(value) &&
      !list.includes(value) &&
      list.length < APPLIED_KEEP
    ) {
      list.push(value);
    }
  };
  add(fingerprint);
  if (Array.isArray(earlier)) {
    earlier.forEach(add);
  }
  return list;
}

/**
 * Write the stamp. Answers true when it is on disk, false when it could not
 * be written (the caller must then not rebuild). The fingerprints the stored
 * stamp lists as applied are kept, this one first.
 */
function writeRecord(configDirectory, siteUuid, fingerprint, state, now) {
  const file = recordPath(configDirectory, siteUuid);
  if (!file || typeof fingerprint !== "string" || !STATES.includes(state)) {
    return false;
  }
  const at = (now instanceof Date ? now : new Date()).toISOString();
  const previous = readRecord(configDirectory, siteUuid);
  const applied = appliedList(fingerprint, previous ? previous.applied : []);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    JSONOutlineSchema.writeFileAtomic(
      file,
      JSON.stringify(
        {
          version: 1,
          fingerprint: fingerprint,
          state: state,
          at: at,
          applied: applied,
        },
        null,
        2,
      ),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a stamp means the site is current for this fingerprint: it is the
 * stamp's fingerprint, or one the site was already refreshed for. A
 * "started" stamp counts: that refresh either finished without stamping
 * "done" or failed, and neither is retried for the same fingerprint.
 */
function isCurrent(record, fingerprint) {
  if (!record || !fingerprint) {
    return false;
  }
  return (
    record.fingerprint === fingerprint ||
    (Array.isArray(record.applied) && record.applied.includes(fingerprint))
  );
}

/**
 * The fingerprint of what decides a rebuild's output.
 *
 * @param {string} boilerplateSiteDir the boilerplate site folder
 * @param {string[]} templates paths, relative to boilerplateSiteDir, that
 *   rebuildManagedFiles() renders
 * @param {string} version the HAXcms version
 * @param {string[]} codeFiles absolute paths of code whose behavior shapes the
 *   rebuild (the managed-file policies)
 */
function computeFingerprint(boilerplateSiteDir, templates, version, codeFiles) {
  const hash = crypto.createHash("sha256");
  hash.update("stamp-revision:" + STAMP_REVISION + "\n");
  hash.update("version:" + String(version || "") + "\n");
  const files = Array.from(new Set(templates || [])).sort();
  for (const rel of files) {
    hash.update(
      "template:" +
        rel +
        ":" +
        fileHash(path.join(boilerplateSiteDir, rel)) +
        "\n",
    );
  }
  for (const file of codeFiles || []) {
    hash.update("code:" + path.basename(file) + ":" + fileHash(file) + "\n");
  }
  return hash.digest("hex");
}

function fileHash(file) {
  try {
    return crypto
      .createHash("sha256")
      .update(fs.readFileSync(file))
      .digest("hex");
  } catch {
    return "missing";
  }
}

/**
 * A cheap signature of the same inputs (sizes and modified times), so a long
 * running process hashes the templates again only when one changed on disk.
 */
function statSignature(boilerplateSiteDir, templates, version, codeFiles) {
  const parts = [String(version || "")];
  const files = Array.from(new Set(templates || [])).sort();
  for (const rel of files) {
    parts.push(statPart(path.join(boilerplateSiteDir, rel)));
  }
  for (const file of codeFiles || []) {
    parts.push(statPart(file));
  }
  return parts.join("|");
}

function statPart(file) {
  try {
    const s = fs.statSync(file);
    return file + ":" + s.size + ":" + s.mtimeMs;
  } catch {
    return file + ":missing";
  }
}

module.exports = {
  FILE_NAME,
  SITE_UUID_PATTERN,
  STAMP_REVISION,
  APPLIED_KEEP,
  recordPath,
  readRecord,
  writeRecord,
  isCurrent,
  computeFingerprint,
  statSignature,
};
