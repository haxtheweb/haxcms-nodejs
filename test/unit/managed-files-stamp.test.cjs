"use strict";

// Managed-files self refresh on load: src/lib/managedFilesStamp.js and
// HAXCMSSite.maybeRefreshManagedFiles(). A site whose stamp names another
// fingerprint (or has none) rebuilds its managed files once and is stamped;
// a current stamp means no rebuild; a failed rebuild is not retried for the
// same fingerprint; no usable stamp location means no rebuild.
// Mirrors haxcms-php tests/Unit/ManagedFilesStampTest.php.
//
// Constraints honored: CommonJS (.cjs), require(), node:test +
// node:assert/strict.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const stamp = require("../../src/lib/managedFilesStamp.js");

const SITE_ID = "6a1d2c3b-0000-4000-8000-0123456789ab";

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("recordPath refuses unusable UUIDs and config directories", () => {
  assert.equal(stamp.recordPath("", SITE_ID), null);
  assert.equal(stamp.recordPath("/cfg", "../escape"), null);
  assert.equal(stamp.recordPath("/cfg", "a/b"), null);
  assert.equal(stamp.recordPath("/cfg", ""), null);
  assert.equal(
    stamp.recordPath("/cfg", SITE_ID),
    path.join("/cfg", "siteData", SITE_ID, "managed-files.json"),
  );
});

test("writeRecord and readRecord round trip; bad records read as none", (t) => {
  const cfg = tempDir(t, "haxcms-stamp-");
  assert.equal(stamp.readRecord(cfg, SITE_ID), null);
  assert.equal(stamp.writeRecord(cfg, SITE_ID, "abc", "started"), true);
  const rec = stamp.readRecord(cfg, SITE_ID);
  assert.equal(rec.fingerprint, "abc");
  assert.equal(rec.state, "started");
  assert.ok(stamp.isCurrent(rec, "abc"));
  assert.ok(!stamp.isCurrent(rec, "def"));
  assert.ok(!stamp.isCurrent(null, "abc"));
  // unknown state is refused
  assert.equal(stamp.writeRecord(cfg, SITE_ID, "abc", "other"), false);
  fs.writeFileSync(stamp.recordPath(cfg, SITE_ID), "{not json");
  assert.equal(stamp.readRecord(cfg, SITE_ID), null);
  fs.writeFileSync(
    stamp.recordPath(cfg, SITE_ID),
    JSON.stringify({ fingerprint: "abc", state: "weird" }),
  );
  assert.equal(stamp.readRecord(cfg, SITE_ID), null);
});

test("two builds sharing one config folder refresh a site once each, not on every alternation", (t) => {
  const cfg = tempDir(t, "haxcms-stamp-");
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  // what maybeRefreshManagedFiles does on load: rebuild only when not current
  let rebuilds = 0;
  const load = (fingerprint) => {
    if (!stamp.isCurrent(stamp.readRecord(cfg, SITE_ID), fingerprint)) {
      assert.equal(
        stamp.writeRecord(cfg, SITE_ID, fingerprint, "started"),
        true,
      );
      rebuilds++;
      stamp.writeRecord(cfg, SITE_ID, fingerprint, "done");
    }
  };
  for (let i = 0; i < 10; i++) {
    load(i % 2 === 0 ? a : b);
  }
  assert.equal(rebuilds, 2);
  const rec = stamp.readRecord(cfg, SITE_ID);
  assert.deepEqual(rec.applied, [b, a]);
});

test("a stamp remembers the last APPLIED_KEEP fingerprints, newest first", (t) => {
  const cfg = tempDir(t, "haxcms-stamp-");
  const fps = Array.from({ length: stamp.APPLIED_KEEP + 2 }, (_, i) =>
    String(i).repeat(8),
  );
  fps.forEach((fp) => stamp.writeRecord(cfg, SITE_ID, fp, "done"));
  const rec = stamp.readRecord(cfg, SITE_ID);
  assert.equal(rec.applied.length, stamp.APPLIED_KEEP);
  assert.equal(rec.applied[0], fps[fps.length - 1]);
  assert.ok(!stamp.isCurrent(rec, fps[0]), "the oldest has fallen off");
  assert.ok(stamp.isCurrent(rec, fps[2]));
});

test("a stamp written before the applied list still reads; junk in the list is dropped", (t) => {
  const cfg = tempDir(t, "haxcms-stamp-");
  fs.mkdirSync(path.dirname(stamp.recordPath(cfg, SITE_ID)), {
    recursive: true,
  });
  fs.writeFileSync(
    stamp.recordPath(cfg, SITE_ID),
    JSON.stringify({ version: 1, fingerprint: "abc", state: "done" }),
  );
  assert.deepEqual(stamp.readRecord(cfg, SITE_ID).applied, ["abc"]);
  fs.writeFileSync(
    stamp.recordPath(cfg, SITE_ID),
    JSON.stringify({
      version: 1,
      fingerprint: "abc",
      state: "done",
      applied: ["abc", "../x", 7, "def", "def"],
    }),
  );
  assert.deepEqual(stamp.readRecord(cfg, SITE_ID).applied, ["abc", "def"]);
});

test("computeFingerprint is stable and changes with templates, version and code", (t) => {
  const dir = tempDir(t, "haxcms-stamp-bp-");
  fs.writeFileSync(path.join(dir, "a.txt"), "one");
  fs.writeFileSync(path.join(dir, "b.txt"), "two");
  const code = path.join(dir, "policy.js");
  fs.writeFileSync(code, "x");
  const fp = stamp.computeFingerprint(dir, ["a.txt", "b.txt"], "1.0.0", [code]);
  assert.match(fp, /^[0-9a-f]{64}$/);
  // order and duplicates do not matter
  assert.equal(
    stamp.computeFingerprint(dir, ["b.txt", "a.txt", "a.txt"], "1.0.0", [code]),
    fp,
  );
  assert.notEqual(
    stamp.computeFingerprint(dir, ["a.txt", "b.txt"], "1.0.1", [code]),
    fp,
  );
  fs.writeFileSync(path.join(dir, "b.txt"), "three");
  const fp2 = stamp.computeFingerprint(dir, ["a.txt", "b.txt"], "1.0.0", [
    code,
  ]);
  assert.notEqual(fp2, fp);
  fs.writeFileSync(code, "y");
  assert.notEqual(
    stamp.computeFingerprint(dir, ["a.txt", "b.txt"], "1.0.0", [code]),
    fp2,
  );
});

test("computeFingerprint matches the haxcms-php vector for known inputs", (t) => {
  // same inputs as haxcms-php ManagedFilesStampTest; both backends must agree
  const dir = tempDir(t, "haxcms-stamp-vec-");
  fs.writeFileSync(path.join(dir, "a.txt"), "one");
  fs.writeFileSync(path.join(dir, "managedFiles.code"), "policy");
  assert.equal(
    stamp.computeFingerprint(dir, ["a.txt", "missing.txt"], "26.12.1", [
      path.join(dir, "managedFiles.code"),
    ]),
    "e27cfba2668b76278b990641387dcf196bf12e16e17e03e078a197631f6bcc07",
  );
});
