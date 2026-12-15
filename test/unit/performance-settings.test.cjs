"use strict";

// Performance settings (the page cache block of _config/config.json): the same
// rules and messages as haxcms-php lib/PerformanceSettingsService.php.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const perf = require("../../src/lib/performanceSettings.js");

function tempConfig(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-perf-settings-"));
  if (contents !== undefined) {
    fs.writeFileSync(path.join(dir, "config.json"), contents);
  }
  return { configDirectory: dir, config: {} };
}

describe("performance settings", () => {
  test("on by default with auto storage", () => {
    assert.deepEqual(perf.normalizePerformanceSettings({}), {
      pageCache: { enabled: true, storage: "auto" },
    });
    assert.deepEqual(
      perf.normalizePerformanceSettings({
        pageCache: { enabled: false, storage: "redis" },
      }),
      { pageCache: { enabled: false, storage: "auto" } },
    );
  });

  test("validation messages match haxcms-php", () => {
    const missing = "Missing performance settings payload";
    assert.equal(perf.performanceSettingsValidationError(null), missing);
    assert.equal(perf.performanceSettingsValidationError({}), missing);
    assert.equal(
      perf.performanceSettingsValidationError({ pageCache: {} }),
      missing,
    );
    assert.equal(
      perf.performanceSettingsValidationError({
        pageCache: { enabled: "yes" },
      }),
      "Invalid pageCache.enabled value",
    );
    assert.equal(
      perf.performanceSettingsValidationError({
        pageCache: { storage: "redis" },
      }),
      "Invalid pageCache.storage value",
    );
    assert.equal(
      perf.performanceSettingsValidationError({
        pageCache: { enabled: false, storage: "disk" },
      }),
      null,
    );
  });

  test("write keeps sibling keys and merges partial payloads", async () => {
    const haxcms = tempConfig(
      JSON.stringify({
        localization: { defaultLanguage: "fr-FR" },
        performance: { other: "kept" },
      }),
    );
    const file = path.join(haxcms.configDirectory, "config.json");
    await perf.writePerformanceSettings(haxcms, {
      pageCache: { enabled: false },
    });
    let saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(saved.performance.pageCache, {
      enabled: false,
      storage: "auto",
    });
    assert.equal(saved.performance.other, "kept");
    assert.equal(saved.localization.defaultLanguage, "fr-FR");
    await perf.writePerformanceSettings(haxcms, {
      pageCache: { storage: "disk" },
    });
    saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(saved.performance.pageCache, {
      enabled: false,
      storage: "disk",
    });
    assert.deepEqual(await perf.readPerformanceSettings(haxcms), {
      pageCache: { enabled: false, storage: "disk" },
    });
  });

  test("write refuses a missing or unreadable config.json", async () => {
    await assert.rejects(
      perf.writePerformanceSettings(tempConfig(), {
        pageCache: { enabled: true },
      }),
    );
    await assert.rejects(
      perf.writePerformanceSettings(tempConfig("not json"), {
        pageCache: { enabled: true },
      }),
    );
  });

  test("this backend reports no active page cache, and the environment switch", () => {
    const stored = { pageCache: { enabled: true, storage: "auto" } };
    assert.deepEqual(perf.getEffectivePerformanceSettings(stored, {}), {
      pageCache: {
        enabled: true,
        storage: "auto",
        active: false,
        activeStorage: null,
        environmentOff: false,
      },
    });
    assert.equal(
      perf.getEffectivePerformanceSettings(stored, { HAXCMS_PAGE_CACHE: "off" })
        .pageCache.environmentOff,
      true,
    );
  });
});
