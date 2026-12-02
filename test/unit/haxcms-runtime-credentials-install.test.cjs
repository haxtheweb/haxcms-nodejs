"use strict";

// A start with no .user but with runtime credentials (HAXCMS_RUNTIME_*, how
// embedded hosts such as haxcms-browser and the API conformance harness start):
// the runtime credentials replace the user, so no admin is seeded. That means
// no password hash is spent on a user nobody can sign in as, no .user or
// .initial-admin-password is written, and a later start without runtime
// credentials still seeds an admin whose password is handed off
// (haxtheweb/issues#3452). test/unit/haxcms-fresh-install.test.cjs
// covers the seeding itself.
//
// Runs in its own test process (node:test isolates each file): the HAXCMS
// constructor runs when src/lib/HAXCMS.js is first required.
//
// Constraints honored: CommonJS (.cjs), require(), globalThis (not window), NO
// optional chaining (explicit && guards), node:test + node:assert/strict.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const BOILERPLATE_SYSTEMSETUP = path.join(
  REPO_ROOT,
  "src",
  "boilerplate",
  "systemsetup",
);

const originalCwd = process.cwd();
const tempRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "haxcms-runtime-install-"),
);
const runtimeRoot = path.join(tempRoot, "runtime");
const configRoot = path.join(runtimeRoot, "_config");

fs.ensureDirSync(configRoot);
fs.writeFileSync(path.join(configRoot, ".isHAXcmsConfig"), "");
const seedFiles = ["config.json", "userData.json", "config.php", ".htaccess"];
for (let i = 0; i < seedFiles.length; i++) {
  fs.copySync(
    path.join(BOILERPLATE_SYSTEMSETUP, seedFiles[i]),
    path.join(configRoot, seedFiles[i]),
  );
}
fs.ensureDirSync(path.join(configRoot, "tmp"));
fs.ensureDirSync(path.join(configRoot, "settings"));
fs.ensureDirSync(path.join(runtimeRoot, "_sites"));

process.chdir(runtimeRoot);
process.env.HAXCMS_ROOT = runtimeRoot + "/";
const RUNTIME_PASSWORD = "runtime-only-" + Date.now();
globalThis.HAXCMS_RUNTIME_CREDENTIALS = {
  username: "admin",
  password: RUNTIME_PASSWORD,
};

const stderrLines = [];
const originalConsoleError = console.error;
const originalStderrWrite = process.stderr.write;
console.error = function () {
  for (let i = 0; i < arguments.length; i++) {
    stderrLines.push(String(arguments[i]));
  }
};
process.stderr.write = function (chunk) {
  stderrLines.push(String(chunk));
  return true;
};

let loadError = null;
let HAXCMS = null;
try {
  HAXCMS = require("../../src/lib/HAXCMS.js").HAXCMS;
} catch (e) {
  loadError = e;
} finally {
  console.error = originalConsoleError;
  process.stderr.write = originalStderrWrite;
}

test.after(() => {
  process.chdir(originalCwd);
  delete process.env.HAXCMS_ROOT;
  delete globalThis.HAXCMS_RUNTIME_CREDENTIALS;
  fs.removeSync(tempRoot);
});

test("runtime credentials replace the user and no admin is seeded", () => {
  assert.equal(loadError, null);
  assert.ok(HAXCMS);
  assert.equal(HAXCMS.user.name, "admin");
  assert.equal(HAXCMS.user.password, RUNTIME_PASSWORD);
  assert.equal(HAXCMS.superUser.password, RUNTIME_PASSWORD);
  assert.equal(HAXCMS.credentialsLoadedFromDisk, false);
  assert.equal(
    fs.existsSync(path.join(configRoot, ".user")),
    false,
    "no .user written",
  );
  assert.equal(
    fs.existsSync(path.join(configRoot, ".initial-admin-password")),
    false,
    "no seeded password handed off",
  );
  assert.ok(
    !stderrLines.some((line) => line.indexOf("seeded credentials") !== -1),
    "no seeded-credentials banner",
  );
});

test("the runtime password signs in without a stored hash", async () => {
  assert.equal(loadError, null);
  assert.equal(HAXCMS.isPasswordHashed(HAXCMS.user.password), false);
  assert.equal(
    await HAXCMS.verifyStoredPasswordAsync(
      HAXCMS.user.password,
      RUNTIME_PASSWORD,
    ),
    true,
  );
  assert.equal(
    await HAXCMS.verifyStoredPasswordAsync(HAXCMS.user.password, "wrong"),
    false,
  );
});

test("the other secret files are still generated", () => {
  assert.equal(loadError, null);
  assert.ok(fs.statSync(path.join(configRoot, "SALT.txt")).isFile());
  assert.ok(fs.statSync(path.join(configRoot, ".pk")).isFile());
  assert.ok(fs.statSync(path.join(configRoot, ".rpk")).isFile());
});
