"use strict";

// The entity write locks run where timers have no unref(): haxcms-browser
// runs haxcms-nodejs in a Worker, where setInterval answers a plain number.
// Taking and releasing a lock must work there as it does in Node.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { systemTransaction } = require("../../src/lib/siteWriteLock.js");

test("write lock: a transaction runs where timers are plain numbers", async () => {
  const systemDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "haxcms-lock-timers-"),
  );
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  const timers = new Map();
  let next = 1;
  global.setInterval = (fn, ms) => {
    const id = next++;
    const t = realSetInterval(fn, ms);
    t.unref();
    timers.set(id, t);
    return id;
  };
  global.clearInterval = (id) => {
    if (timers.has(id)) {
      realClearInterval(timers.get(id));
      timers.delete(id);
      return;
    }
    realClearInterval(id);
  };
  try {
    const result = await systemTransaction(() => "done", { systemDirectory });
    assert.equal(result, "done");
    assert.equal(timers.size, 0, "the heartbeat is stopped on release");
  } finally {
    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
    fs.rmSync(systemDirectory, { recursive: true, force: true });
  }
});
