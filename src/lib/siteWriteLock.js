"use strict";

// The site write lock (haxtheweb/issues#2928, #3055 Phase 4). Every entity
// save and delete at site or siteData scope runs inside it. Spec:
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#the-site-write-lock
//
// The lock file lives at <systemConfig>/siteData/<siteUuid>/.haxcms-write.lock,
// never inside the site folder. Node has no flock, so the file is created
// exclusively with this process id in it; a file whose process is no longer
// running is taken over, so a crash never leaves a site stuck. Inside one
// process, writers for the same site queue on a promise chain, and a nested
// transaction for the same site runs without taking the lock again.

const fs = require("fs");
const path = require("path");
const { AsyncLocalStorage } = require("async_hooks");
const { resolveStorage } = require("./storageResolver.js");

const LOCK_FILE_NAME = ".haxcms-write.lock";
const DEFAULT_TIMEOUT_MS = 10000;
const RETRY_MS = 25;

class SiteLockedError extends Error {
  constructor(message) {
    super(message || "the site is busy with another change; try again");
    this.name = "SiteLockedError";
    this.code = "site-locked";
    this.status = 503;
  }
}

// lock paths this async context already holds (nesting)
const held = new AsyncLocalStorage();
// per lock path: the tail of the in-process queue
const queues = new Map();

function lockPathFor(site, context = {}) {
  const { directory } = resolveStorage(
    "siteData",
    Object.assign({}, context, { site }),
  );
  return path.join(directory, LOCK_FILE_NAME);
}

function processIsRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists, it just isn't ours
    return e && e.code === "EPERM";
  }
}

function tryCreate(lockPath) {
  try {
    const fd = fs.openSync(lockPath, "wx", 0o600);
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (e && e.code === "EEXIST") {
      return false;
    }
    throw e;
  }
}

// take over a lock file whose owner is gone
function clearIfStale(lockPath) {
  let owner = NaN;
  try {
    owner = parseInt(fs.readFileSync(lockPath, "utf8"), 10);
  } catch {
    return;
  }
  if (owner === process.pid || processIsRunning(owner)) {
    return;
  }
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // someone else cleared it first
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function acquireFile(lockPath, timeoutMs) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (tryCreate(lockPath)) {
      return;
    }
    clearIfStale(lockPath);
    if (tryCreate(lockPath)) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new SiteLockedError();
    }
    await sleep(RETRY_MS);
  }
}

function releaseFile(lockPath) {
  try {
    if (parseInt(fs.readFileSync(lockPath, "utf8"), 10) === process.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // already gone
  }
}

/**
 * Run work() inside the site's write lock.
 * @param {object} site HAXCMSSite (siteDirectory, manifest.id)
 * @param {Function} work sync or async function
 * @param {object} options { timeoutMs, systemDirectory }
 */
async function transaction(site, work, options = {}) {
  const lockPath = lockPathFor(site, options);
  const holding = held.getStore() || new Set();
  if (holding.has(lockPath)) {
    return work();
  }
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const started = Date.now();
  // queue behind writers in this process, with the same deadline
  const previous = queues.get(lockPath) || Promise.resolve();
  let done;
  const mine = new Promise((resolve) => {
    done = resolve;
  });
  const tail = previous.then(() => mine);
  queues.set(lockPath, tail);
  try {
    const waited = await Promise.race([
      previous.then(() => true),
      sleep(timeoutMs).then(() => false),
    ]);
    if (!waited) {
      throw new SiteLockedError();
    }
    await acquireFile(
      lockPath,
      Math.max(0, timeoutMs - (Date.now() - started)),
    );
    try {
      const nested = new Set(holding);
      nested.add(lockPath);
      return await held.run(nested, () => work());
    } finally {
      releaseFile(lockPath);
    }
  } finally {
    done();
    if (queues.get(lockPath) === tail) {
      queues.delete(lockPath);
    }
  }
}

module.exports = {
  transaction,
  lockPathFor,
  SiteLockedError,
  LOCK_FILE_NAME,
  DEFAULT_TIMEOUT_MS,
};
