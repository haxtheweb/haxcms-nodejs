"use strict";

// haxtheweb/issues#3466: one write at a time per site. Parity: haxcms-php
// SiteWriteLockTest.php carries the same scenarios under the same names.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  isReadMethod,
  withSiteWriteLock,
} = require("../../src/lib/siteWriteLock.js");

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("write lock: reads never take it", () => {
  for (const method of ["GET", "head", "OPTIONS"]) {
    assert.equal(isReadMethod(method), true);
  }
  for (const method of ["POST", "patch", "PUT", "DELETE"]) {
    assert.equal(isReadMethod(method), false);
  }
});

test("write lock: writes to one site run one after another, in order", async () => {
  const log = [];
  const write = (name, ms) =>
    withSiteWriteLock("site-a", async () => {
      log.push(name + ":start");
      await tick(ms);
      log.push(name + ":end");
      return name;
    });
  const results = await Promise.all([
    write("first", 40),
    write("second", 5),
    write("third", 5),
  ]);
  assert.deepEqual(results, ["first", "second", "third"]);
  assert.deepEqual(log, [
    "first:start",
    "first:end",
    "second:start",
    "second:end",
    "third:start",
    "third:end",
  ]);
});

test("write lock: a second write to the same site waits, then gives up", async () => {
  let ran = false;
  const slow = withSiteWriteLock("site-b", () => tick(200));
  const started = Date.now();
  const outcome = await withSiteWriteLock(
    "site-b",
    async () => {
      ran = true;
    },
    50,
  );
  assert.deepEqual(outcome, { busy: true });
  assert.ok(Date.now() - started >= 45);
  await slow;
  // it gave up its place: it never runs late
  await tick(20);
  assert.equal(ran, false);
  // and the next write gets the lock
  assert.equal(
    await withSiteWriteLock("site-b", async () => "next", 50),
    "next",
  );
});

test("write lock: writes to different sites do not wait on each other", async () => {
  const slow = withSiteWriteLock("site-c", () => tick(200));
  const started = Date.now();
  assert.equal(
    await withSiteWriteLock("site-d", async () => "fast", 50),
    "fast",
  );
  assert.ok(Date.now() - started < 150);
  await slow;
});

test("write lock: a write that throws still hands the lock on", async () => {
  await assert.rejects(
    withSiteWriteLock("site-e", async () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(await withSiteWriteLock("site-e", async () => "ok", 50), "ok");
});
