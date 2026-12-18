"use strict";

// The system config stores on the one config adapter (haxtheweb/issues#3467):
// the enabled theme and skeleton lists, the API keys, the localization block
// of config.json, and the private records (magic links, refresh sessions)
// keep their files and shapes, and are now written atomically, inside the
// system write lock, owner-only where they hold secrets.
// Kept identical in haxcms-php (tests/Unit/SystemConfigStoreTest.php).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const {
  readEnabledThemeMap,
  writeEnabledThemeMap,
} = require("../../src/lib/themeSettings.js");
const {
  readEnabledSkeletonMap,
  writeEnabledSkeletonMap,
} = require("../../src/lib/skeletonSettings.js");
const { readApiKeys, getApiKeysFilePath } = require("../../src/lib/apiKeys.js");
const {
  writeLocalizationSettings,
} = require("../../src/lib/localizationSettings.js");
const EntityRegistry = require("../../src/lib/EntityRegistry.js");

function tempConfig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-sysconfig-"));
  t.after(() => fs.removeSync(dir));
  return {
    configDirectory: dir,
    generateMachineName: (n) => HAXCMS.generateMachineName(n),
  };
}

function tempFilesIn(dir) {
  return fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))
    : [];
}

test("SYS-CFG-01 the enabled theme list keeps its file and shape", async (t) => {
  const haxcms = tempConfig(t);
  await writeEnabledThemeMap(haxcms, { "theme-b": false, "theme-a": true });
  const file = path.join(
    haxcms.configDirectory,
    "settings",
    "enabledThemes.json",
  );
  assert.equal(
    fs.readFileSync(file, "utf8"),
    `${JSON.stringify({ enabledThemes: { "theme-a": true, "theme-b": false } }, null, 2)}\n`,
  );
  assert.deepEqual(await readEnabledThemeMap(haxcms), {
    "theme-a": true,
    "theme-b": false,
  });
  assert.deepEqual(tempFilesIn(path.dirname(file)), []);
});

test("SYS-CFG-02 the enabled skeleton list keeps its file and shape", async (t) => {
  const haxcms = tempConfig(t);
  await writeEnabledSkeletonMap(haxcms, { "skel-a": true });
  const file = path.join(
    haxcms.configDirectory,
    "settings",
    "enabledSkeletons.json",
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    enabledSkeletons: { "skel-a": true },
  });
  assert.deepEqual(await readEnabledSkeletonMap(haxcms), { "skel-a": true });
});

test("SYS-CFG-03 older and broken enabled lists still read leniently", async (t) => {
  const haxcms = tempConfig(t);
  const settings = path.join(haxcms.configDirectory, "settings");
  fs.ensureDirSync(settings);
  // a bare array of names, as some older installs wrote it
  fs.writeFileSync(path.join(settings, "enabledThemes.json"), '["theme-a"]');
  assert.deepEqual(await readEnabledThemeMap(haxcms), { "theme-a": true });
  // a file that does not parse is an empty map
  fs.writeFileSync(path.join(settings, "enabledSkeletons.json"), "{not json");
  assert.deepEqual(await readEnabledSkeletonMap(haxcms), {});
  // no file is an empty map
  fs.removeSync(path.join(settings, "enabledThemes.json"));
  assert.deepEqual(await readEnabledThemeMap(haxcms), {});
});

test("SYS-CFG-04 API keys are a secret store no entity route lists", async (t) => {
  const haxcms = tempConfig(t);
  const file = getApiKeysFilePath(haxcms);
  fs.ensureDirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ youtube: " yt " }));
  assert.equal((await readApiKeys(haxcms)).youtube, "yt");
  const definition = new EntityRegistry().getDefinition("secret-config");
  assert.equal(definition.getAuth(), "internal");
  assert.equal(definition.getStorageBlock().secret, true);
});

test("SYS-CFG-05 localization keeps every other config.json key, atomically", async (t) => {
  const haxcms = tempConfig(t);
  const file = path.join(haxcms.configDirectory, "config.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ deploymentProfile: "single-site", other: { a: 1 } }),
  );
  const saved = await writeLocalizationSettings(haxcms, {
    defaultLanguage: "es",
  });
  assert.equal(saved.defaultLanguage, "es");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(config.deploymentProfile, "single-site");
  assert.deepEqual(config.other, { a: 1 });
  assert.equal(config.localization.defaultLanguage, "es");
  assert.deepEqual(tempFilesIn(haxcms.configDirectory), []);
});

test("SYS-CFG-06 a config.json that does not parse is never written over", async (t) => {
  const haxcms = tempConfig(t);
  const file = path.join(haxcms.configDirectory, "config.json");
  fs.writeFileSync(file, "{broken");
  await assert.rejects(
    writeLocalizationSettings(haxcms, { defaultLanguage: "es" }),
  );
  assert.equal(fs.readFileSync(file, "utf8"), "{broken");
});

test(
  "SYS-CFG-07 refresh sessions are written owner-only with no temp file left",
  { skip: process.platform === "win32" },
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-refresh-"));
    const original = HAXCMS.configDirectory;
    HAXCMS.configDirectory = dir;
    t.after(() => {
      HAXCMS.configDirectory = original;
      fs.removeSync(dir);
    });
    const exp = Math.floor(Date.now() / 1000) + 3600;
    assert.equal(
      HAXCMS._saveRefreshSessions({
        version: 2,
        users: { admin: { families: { fam: { exp, jtiHash: "x" } } } },
      }),
      true,
    );
    const file = HAXCMS.getRefreshSessionsPath();
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).users.admin);
    assert.deepEqual(tempFilesIn(path.dirname(file)), []);
  },
);
