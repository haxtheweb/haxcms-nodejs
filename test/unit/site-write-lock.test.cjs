"use strict";

// haxtheweb/issues#3466: one write at a time per site. Parity: haxcms-php
// SiteWriteLockTest.php carries the same scenarios under the same names.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  isReadMethod,
  withSiteWriteLock,
  afterRelease,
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

// haxtheweb/issues#3293: work a write asks to run once the site is free (a
// git push) runs after the lock is released, so the next write does not wait
// on it
test("write lock: work queued after release does not hold up the next write", async () => {
  const log = [];
  let finishPush;
  const pushDone = new Promise((resolve) => {
    finishPush = resolve;
  });
  const first = withSiteWriteLock("site-f", async () => {
    log.push("first:write");
    await afterRelease(async () => {
      log.push("push:start");
      await pushDone;
      log.push("push:end");
    });
    log.push("first:end");
  });
  const second = withSiteWriteLock("site-f", async () => {
    log.push("second:write");
  });
  await second;
  assert.deepEqual(log, [
    "first:write",
    "first:end",
    "push:start",
    "second:write",
  ]);
  finishPush();
  await first;
  assert.equal(log[log.length - 1], "push:end");
});

test("write lock: work queued outside a locked request runs now", async () => {
  let ran = false;
  await afterRelease(async () => {
    ran = true;
  });
  assert.equal(ran, true);
});

test("write lock: work queued after release that fails never fails the write", async () => {
  const result = await withSiteWriteLock("site-g", async () => {
    await afterRelease(async () => {
      throw new Error("remote unreachable");
    });
    return "saved";
  });
  assert.equal(result, "saved");
  assert.equal(await withSiteWriteLock("site-g", async () => "ok", 50), "ok");
});

test("site pushes: one at a time, and a waiting push covers later asks", async () => {
  const { queueSitePush } = require("../../src/lib/HAXCMS.js");
  const log = [];
  let running = 0;
  let most = 0;
  const push = (name) => async () => {
    running++;
    most = Math.max(most, running);
    log.push(name);
    await tick(20);
    running--;
  };
  const a = queueSitePush("/sites/push-test", push("a"));
  // a has started; b waits; c and d are covered by b
  await tick(5);
  const b = queueSitePush("/sites/push-test", push("b"));
  const c = queueSitePush("/sites/push-test", push("c"));
  const d = queueSitePush("/sites/push-test", push("d"));
  await Promise.all([a, b, c, d]);
  assert.deepEqual(log, ["a", "b"]);
  assert.equal(most, 1);
  // a push that fails does not stop the next one
  await queueSitePush("/sites/push-test", async () => {
    throw new Error("rejected");
  });
  await queueSitePush("/sites/push-test", push("e"));
  assert.deepEqual(log, ["a", "b", "e"]);
});
