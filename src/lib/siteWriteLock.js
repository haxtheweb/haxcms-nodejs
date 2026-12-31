"use strict";

// The write locks (haxtheweb/issues#2928, #3055 Phase 4). Every entity save,
// update and delete at site or siteData scope runs inside the site's lock;
// at system or user scope, inside the system lock. Spec:
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#the-write-locks
//
// Lock files: <systemConfig>/siteData/<siteUuid>/.haxcms-write.lock for a
// site (never inside the site folder) and <systemConfig>/.haxcms-write.lock
// for the system.
//
// Invariants:
// - two writers are never inside the same lock at once, including two that
//   both find a lock left behind: taking one over happens behind a guard
//   file only one process can create;
// - a lock is never stuck. Node has no flock, so the file holds this
//   process's id and a token made when the process started, and its
//   modified time is refreshed while the lock is held. A file is left
//   behind when its process is gone, when it names this process id with
//   another token (a restart that got the same id, as a container does), or
//   when it has not been refreshed for STALE_MS;
// - waiting for a lock never keeps the process running after its work;
// - inside one process, writers for the same lock queue on a promise chain,
//   and a nested transaction for the same lock runs without taking it again;
// - the first writer to take a site's lock records its site folder as the
//   owner of the site's private data (storageResolver claimSiteData).

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { AsyncLocalStorage } = require("async_hooks");
const { resolveStorage, claimSiteData } = require("./storageResolver.js");

const LOCK_FILE_NAME = ".haxcms-write.lock";
const DEFAULT_TIMEOUT_MS = 10000;
const RETRY_MS = 25;
const HEARTBEAT_MS = 5000;
const STALE_MS = 60000;
// a lock file without an owner in it is one whose writer died while making
// it; a guard file is held for a few synchronous calls only
const UNREADABLE_GRACE_MS = 2000;
const GUARD_STALE_MS = 10000;
// made once per process start: tells this run from an earlier one that had
// the same process id
const INSTANCE = crypto.randomBytes(8).toString("hex");

class SiteLockedError extends Error {
  constructor(message, code) {
    super(message || "the site is busy with another change; try again");
    this.name = "SiteLockedError";
    this.code = code || "site-locked";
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

function systemLockPathFor(context = {}) {
  const { directory } = resolveStorage("system", {
    systemDirectory: context.systemDirectory,
  });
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

const ownContents = () => `${process.pid} ${INSTANCE}`;

// who a lock file names and when it was last refreshed; null when there is
// no file
function readOwner(lockPath) {
  let fd;
  try {
    // one open file for both the time and the contents
    fd = fs.openSync(lockPath, "r");
    const stat = fs.fstatSync(fd);
    const parts = fs.readFileSync(fd, "utf8").trim().split(/\s+/);
    return {
      pid: /^\d+$/.test(parts[0] || "") ? parseInt(parts[0], 10) : NaN,
      token: parts[1] || "",
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function isLeftBehind(owner) {
  const age = Date.now() - owner.mtimeMs;
  if (age > STALE_MS) {
    return true;
  }
  if (Number.isNaN(owner.pid)) {
    return age > UNREADABLE_GRACE_MS;
  }
  if (owner.pid === process.pid) {
    // this process holds it (reached through another path) unless the
    // token says an earlier run did
    return owner.token !== INSTANCE;
  }
  return !processIsRunning(owner.pid);
}

// create the lock file with its owner already in it, or report that there
// is one. A hard link makes that one step; where the filesystem has no hard
// links the file is created exclusively and then written.
function tryCreate(lockPath) {
  const temp = `${lockPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.new`;
  try {
    fs.writeFileSync(temp, ownContents(), { flag: "wx", mode: 0o600 });
    try {
      fs.linkSync(temp, lockPath);
      return true;
    } catch (e) {
      if (e && e.code === "EEXIST") {
        return false;
      }
      // no hard links here: fall through to an exclusive create
    }
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
      // never made
    }
  }
  let fd;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (e) {
    if (e && e.code === "EEXIST") {
      return false;
    }
    throw e;
  }
  try {
    fs.writeSync(fd, ownContents());
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

// Take over a lock that was left behind. Only the process that creates the
// guard file may remove the old lock and make its own, and it checks the
// lock again once it has the guard, so a lock another writer just took is
// never removed. Returns true when this process now holds the lock.
function takeOver(lockPath) {
  const guard = `${lockPath}.takeover`;
  let fd;
  try {
    fd = fs.openSync(guard, "wx", 0o600);
  } catch (e) {
    if (!e || e.code !== "EEXIST") {
      throw e;
    }
    // a guard is held for a few synchronous calls; an old one was left by
    // a process that died holding it
    const left = readOwner(guard);
    if (left && Date.now() - left.mtimeMs > GUARD_STALE_MS) {
      try {
        fs.unlinkSync(guard);
      } catch {
        // someone else cleared it
      }
    }
    return false;
  }
  try {
    const owner = readOwner(lockPath);
    if (owner && !isLeftBehind(owner)) {
      return false;
    }
    if (owner) {
      try {
        fs.unlinkSync(lockPath);
      } catch (e) {
        if (!e || e.code !== "ENOENT") {
          throw e;
        }
      }
    }
    return tryCreate(lockPath);
  } finally {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(guard);
    } catch {
      // already gone
    }
  }
}

function sleep(ms) {
  let timer;
  const promise = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  promise.cancel = () => clearTimeout(timer);
  return promise;
}

async function acquireFile(lockPath, timeoutMs, lockedError) {
  // the lock folders are private: owner only
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (tryCreate(lockPath)) {
      return;
    }
    const owner = readOwner(lockPath);
    if (owner && isLeftBehind(owner) && takeOver(lockPath)) {
      return;
    }
    if (Date.now() >= deadline) {
      throw lockedError();
    }
    await sleep(RETRY_MS);
  }
}

function holdsFile(lockPath) {
  const owner = readOwner(lockPath);
  return !!owner && owner.pid === process.pid && owner.token === INSTANCE;
}

// refresh the lock's modified time while it is held, so other writers can
// tell a held lock from one left behind
function startHeartbeat(lockPath) {
  const timer = setInterval(() => {
    try {
      if (holdsFile(lockPath)) {
        const now = new Date();
        fs.utimesSync(lockPath, now, now);
      }
    } catch {
      // the lock is gone; release handles it
    }
  }, HEARTBEAT_MS);
  // Node's timers can be told not to keep the process running; a browser's
  // (haxcms-browser runs this in a Worker) are plain numbers
  if (timer && typeof timer.unref === "function") {
    timer.unref();
  }
  return timer;
}

function releaseFile(lockPath) {
  try {
    if (holdsFile(lockPath)) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // already gone
  }
}

// run work() inside the lock at lockPath
async function transactionAt(lockPath, work, options = {}) {
  const holding = held.getStore() || new Set();
  if (holding.has(lockPath)) {
    return work();
  }
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const lockedError = () =>
    new SiteLockedError(options.lockedMessage, options.lockedCode);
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
    const timeout = sleep(timeoutMs);
    let waited;
    try {
      waited = await Promise.race([
        previous.then(() => true),
        timeout.then(() => false),
      ]);
    } finally {
      // a pending timer would keep the process running after its work
      timeout.cancel();
    }
    if (!waited) {
      throw lockedError();
    }
    await acquireFile(
      lockPath,
      Math.max(0, timeoutMs - (Date.now() - started)),
      lockedError,
    );
    const heartbeat = startHeartbeat(lockPath);
    try {
      if (options.onAcquired) {
        options.onAcquired();
      }
      const nested = new Set(holding);
      nested.add(lockPath);
      return await held.run(nested, () => work());
    } finally {
      clearInterval(heartbeat);
      releaseFile(lockPath);
    }
  } finally {
    done();
    if (queues.get(lockPath) === tail) {
      queues.delete(lockPath);
    }
  }
}

/**
 * Run work() inside the site's write lock.
 * @param {object} site HAXCMSSite (siteDirectory, manifest.id)
 * @param {Function} work sync or async function
 * @param {object} options { timeoutMs, systemDirectory }
 */
function transaction(site, work, options = {}) {
  let lockPath;
  try {
    lockPath = lockPathFor(site, options);
  } catch (e) {
    return Promise.reject(e);
  }
  return transactionAt(lockPath, work, {
    timeoutMs: options.timeoutMs,
    // the lock holder records this site folder as the owner of its private
    // data; a second folder with the same id is refused here
    onAcquired: () => claimSiteData(site, options),
  });
}

/**
 * Run work() inside the system write lock (system and user scope writes).
 * @param {Function} work sync or async function
 * @param {object} options { timeoutMs, systemDirectory }
 */
function systemTransaction(work, options = {}) {
  let lockPath;
  try {
    lockPath = systemLockPathFor(options);
  } catch (e) {
    return Promise.reject(e);
  }
  return transactionAt(lockPath, work, {
    timeoutMs: options.timeoutMs,
    lockedCode: "system-locked",
    lockedMessage: "HAXcms is busy with another change; try again",
  });
}

/**
 * The request queue: one write at a time per site (haxtheweb/issues#3466).
 * This sits in front of the entity locks above: app.js holds it for a whole
 * site API write request, and entity saves inside that request still take
 * the site's file lock, which also covers other processes and the CLI.
 *
 * Invariant: every site API request that can change a site (any method but
 * GET, HEAD and OPTIONS, and LOCK_FREE_ROUTES) holds that site's lock from before its handler loads
 * site.json until the handler has finished, so two saves cannot both read the
 * same outline and have the later write erase the earlier one. Reads are
 * never held up: site.json is replaced atomically (writeFileAtomic), so a
 * reader sees the old file or the new one.
 *
 * - haxcms-nodejs serves a site from one process, so the lock is a queue per
 *   site in memory: writers run in arrival order.
 * - A request waits up to WAIT_MS for its turn, then is answered 503 with
 *   Retry-After instead of queueing without end; its place in the queue is
 *   given up, so it never runs late.
 * Mirrors lib/SiteWriteLock.php in haxcms-php (flock there, since PHP runs
 * many workers).
 */

const WAIT_MS = 15000;
const RETRY_AFTER_SECONDS = 2;
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// site key => the promise the last queued writer resolves when it is done
const tails = new Map();
// the lock this async context holds: { key, afterward } (afterRelease)
const requestHold = new AsyncLocalStorage();

function isReadMethod(method) {
  return READ_METHODS.has(String(method || "").toUpperCase());
}

/**
 * Requests that are not reads but write nothing in the site folder and can
 * take many seconds, because they wait on other sites. Holding the lock for
 * them would hold up, and time out, a page save. A route here must not touch
 * site.json or the pages, and takes transaction() for any private record it
 * writes.
 */
const LOCK_FREE_ROUTES = new Set(["POST v1/site/check-links"]);

/** Whether a site API request waits its turn to write. */
function takesWriteLock(method, route) {
  return (
    !isReadMethod(method) &&
    !LOCK_FREE_ROUTES.has(`${String(method).toUpperCase()} ${route}`)
  );
}

/**
 * Run fn while holding key's lock. Resolves to fn's result, or to
 * { busy: true } when the lock was not free within waitMs (fn never runs).
 */
async function withSiteWriteLock(key, fn, waitMs = WAIT_MS) {
  const siteKey = String(key || "");
  if (siteKey === "") {
    return fn();
  }
  const previous = tails.get(siteKey) || Promise.resolve();
  let release;
  const mine = new Promise((resolve) => {
    release = resolve;
  });
  // the next writer waits for this one, whether it runs or gives up
  const tail = previous.then(() => mine);
  tails.set(siteKey, tail);
  let timer = null;
  let gaveUp = false;
  const turn = await Promise.race([
    previous.then(() => "turn"),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve("timeout"), waitMs);
    }),
  ]);
  clearTimeout(timer);
  if (turn === "timeout") {
    gaveUp = true;
    // hand the turn on as soon as it would have come
    previous.then(() => release());
  }
  const cleanup = () => {
    if (tails.get(siteKey) === tail) {
      tails.delete(siteKey);
    }
  };
  if (gaveUp) {
    tail.then(cleanup);
    return { busy: true };
  }
  const afterward = [];
  try {
    return await requestHold.run({ key: siteKey, afterward }, fn);
  } finally {
    release();
    tail.then(cleanup);
    // work the request asked to run once the site is free again
    // (afterRelease); the next writer is not waiting on it
    for (let i = 0; i < afterward.length; i++) {
      try {
        await afterward[i]();
      } catch {
        // already released; nothing here can fail the request
      }
    }
  }
}

/**
 * Run fn once this request's site write lock is released: work that does
 * not change the site and may take long (a git push to a remote), so the
 * next writer to the site does not wait on it. Outside a locked request (the
 * CLI, a job) fn runs now. Resolves when fn was run or queued; a queued fn
 * that fails is ignored.
 *
 * Invariant: only work that writes nothing other writers read or write goes
 * here; a writer that comes next may already be changing the site while it
 * runs.
 */
async function afterRelease(fn) {
  const store = requestHold.getStore();
  if (store) {
    store.afterward.push(fn);
    return;
  }
  await fn();
}

module.exports = {
  transaction,
  // the same lock on a file of the caller's: one holder, and one left by a
  // crash is taken over
  fileTransaction: transactionAt,
  systemTransaction,
  lockPathFor,
  systemLockPathFor,
  SiteLockedError,
  LOCK_FILE_NAME,
  DEFAULT_TIMEOUT_MS,
  HEARTBEAT_MS,
  STALE_MS,
  WAIT_MS,
  RETRY_AFTER_SECONDS,
  isReadMethod,
  takesWriteLock,
  withSiteWriteLock,
  afterRelease,
};
