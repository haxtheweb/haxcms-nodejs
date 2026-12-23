"use strict";

/**
 * The system status report where HAXcms runs (server, browser): folders that
 * are created on first use are not missing, and HAXcms in the browser does
 * not warn about git, sign-ins or updates it cannot have.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  buildStatusRows,
  buildVersionRow,
  getRuntimeVersionLabel,
} = require("../../src/lib/systemStatus.js");
const { getUpdateCheckPolicy } = require("../../src/lib/platformUpdates.js");

function withTarget(target, fn) {
  const before = process.env.HAXCMS_TARGET;
  if (target === undefined) {
    delete process.env.HAXCMS_TARGET;
  } else {
    process.env.HAXCMS_TARGET = target;
  }
  try {
    return fn();
  } finally {
    if (before === undefined) {
      delete process.env.HAXCMS_TARGET;
    } else {
      process.env.HAXCMS_TARGET = before;
    }
  }
}

const byKey = (rows) => Object.fromEntries(rows.map((r) => [r.key, r]));

test("folders created on first use are not errors while missing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "status-"));
  fs.mkdirSync(path.join(root, "_sites"));
  const rows = byKey(
    buildStatusRows({
      directories: [
        { key: "sites-directory", path: path.join(root, "_sites") },
        {
          key: "published-directory",
          path: path.join(root, "_published"),
          createdOnUse: true,
        },
        {
          key: "archived-directory",
          path: path.join(root, "_archived"),
          createdOnUse: true,
        },
      ],
    }),
  );
  assert.equal(rows["installation-state"].tone, "ok");
  assert.equal(rows["published-directory"].tone, "info");
  assert.equal(rows["published-directory"].value, "Not created yet");
  assert.equal(rows["archived-directory"].tone, "info");
  // a folder that must exist still fails when missing
  const missing = byKey(
    buildStatusRows({
      directories: [{ key: "sites-directory", path: path.join(root, "_nope") }],
    }),
  );
  assert.equal(missing["installation-state"].tone, "error");
  assert.equal(missing["sites-directory"].value, "Missing");
  fs.rmSync(root, { recursive: true, force: true });
});

test("in the browser: git, sign-ins and updates are info, not warnings", () => {
  const rows = byKey(buildStatusRows({ target: "browser", gitVersion: "" }));
  assert.equal(rows["git-installed"].tone, "info");
  assert.equal(rows["git-installed"].value, "Not in the browser");
  assert.equal(rows["jwt-security"].tone, "info");
  assert.equal(rows["jwt-security"].value, "Single user");
  const policy = withTarget("browser", () =>
    getUpdateCheckPolicy({
      config: {},
      getDeploymentProfile: () => "single-site",
    }),
  );
  assert.deepEqual(policy, { managed: true, checkEnabled: false });
  const row = withTarget("browser", () =>
    buildVersionRow("26.12.0", "unknown", "", { managed: true }),
  );
  assert.equal(row.tone, "info");
  assert.match(row.description, /browser/);
});

test("on a server the same rows still warn", () => {
  const rows = byKey(
    buildStatusRows({ gitVersion: "", jwtChecksEnabled: false }),
  );
  assert.equal(rows["git-installed"].tone, "warning");
  assert.equal(rows["jwt-security"].tone, "warning");
  const policy = withTarget(undefined, () =>
    getUpdateCheckPolicy({
      config: {},
      getDeploymentProfile: () => "single-site",
    }),
  );
  assert.deepEqual(policy, { managed: false, checkEnabled: true });
});

test("upload limit row warns when Media settings exceed the server limit (haxtheweb/issues#3508)", () => {
  const { uploadLimitTone } = require("../../src/lib/systemStatus.js");
  const warn = uploadLimitTone(256, 100);
  assert.equal(warn.tone, "warning");
  assert.match(warn.description, /256 MB/);
  assert.match(warn.description, /100 MB/);
  assert.equal(uploadLimitTone(50, 100).tone, "info");
  assert.equal(uploadLimitTone(null, 100).tone, "info");
});

// haxtheweb/issues#3542 H3: the runtime reads as its name and full version
// ("Node.js 24.21.0"); haxcms-php answers "PHP 8.4.1" in the same shape
test("the runtime is named with its full version", () => {
  assert.equal(getRuntimeVersionLabel(), "Node.js " + process.versions.node);
  assert.match(getRuntimeVersionLabel(), /^Node\.js \d+\.\d+\.\d+$/);
  const rows = byKey(buildStatusRows({}));
  assert.equal(rows.runtime.value, "Node.js");
});

test("disk space row: ok, low and full, and no row when it can't be read", () => {
  const {
    buildDiskSpaceRow,
    readDiskSpace,
  } = require("../../src/lib/systemStatus.js");
  const mib = 1024 * 1024;
  const gib = 1024 * mib;
  const ok = buildDiskSpaceRow({ freeBytes: 100 * gib, totalBytes: 500 * gib });
  assert.equal(ok.tone, "ok");
  assert.equal(ok.value, "100.0 GiB free of 500.0 GiB (20%)");
  // under 5% of a big disk, and under 1 GiB of a small one
  assert.equal(
    buildDiskSpaceRow({ freeBytes: 20 * gib, totalBytes: 500 * gib }).tone,
    "warning",
  );
  assert.equal(
    buildDiskSpaceRow({ freeBytes: 900 * mib, totalBytes: 10 * gib }).tone,
    "warning",
  );
  const full = buildDiskSpaceRow({ freeBytes: 0, totalBytes: 10 * gib });
  assert.equal(full.tone, "error");
  assert.equal(full.value, "0 MiB free of 10.0 GiB (0%)");
  assert.equal(buildDiskSpaceRow(null), null);
  assert.equal(readDiskSpace("/no/such/folder"), null);
  const here = readDiskSpace(__dirname);
  assert.ok(here.totalBytes > 0 && here.freeBytes >= 0);
  assert.equal(byKey(buildStatusRows({}))["disk-space"], undefined);
  assert.equal(
    byKey(buildStatusRows({ diskSpace: here }))["disk-space"].key,
    "disk-space",
  );
});
