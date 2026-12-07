"use strict";
/**
 * One write at a time per site (haxtheweb/issues#3466).
 *
 * Invariant: every site API request that can change a site (any method but
 * GET, HEAD and OPTIONS) holds that site's lock from before its handler loads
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

function isReadMethod(method) {
  return READ_METHODS.has(String(method || "").toUpperCase());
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
  try {
    return await fn();
  } finally {
    release();
    tail.then(cleanup);
  }
}

module.exports = {
  WAIT_MS,
  RETRY_AFTER_SECONDS,
  isReadMethod,
  withSiteWriteLock,
};
