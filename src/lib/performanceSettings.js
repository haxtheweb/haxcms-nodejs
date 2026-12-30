/**
 * The performance block of _config/config.json: today the page cache.
 *
 *   "performance": { "pageCache": { "enabled": true, "storage": "auto" } }
 *
 * enabled: on unless set to false. storage: auto, memory or disk.
 * haxcms-php's page cache (lib/PageCache.php) serves anonymous visitors'
 * page loads from a stored copy; this backend keeps the same setting, routes
 * and per-site switch so a site moves between backends with its settings,
 * but has no page cache yet, so it reports active false.
 * HAXCMS_PAGE_CACHE=off in the environment is reported as environmentOff.
 * Mirrors haxcms-php lib/PerformanceSettingsService.php.
 */
const fs = require("fs-extra");
const path = require("path");
const { writeFileAtomic } = require("./ConfigStorage.js");

const STORAGE_VALUES = ["auto", "memory", "disk"];

function getPerformanceSettingsFilePath(haxcms) {
  const configDirectory =
    haxcms &&
    typeof haxcms.configDirectory === "string" &&
    haxcms.configDirectory
      ? haxcms.configDirectory
      : path.join(process.cwd(), "_config");
  return path.join(configDirectory, "config.json");
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The stored block with defaults filled in. */
function normalizePerformanceSettings(input = {}) {
  const pageCache =
    isPlainObject(input) && isPlainObject(input.pageCache)
      ? input.pageCache
      : {};
  return {
    pageCache: {
      enabled: pageCache.enabled !== false,
      storage: STORAGE_VALUES.includes(pageCache.storage)
        ? pageCache.storage
        : "auto",
    },
  };
}

/** Null when the payload is valid, else the reason (same text as haxcms-php). */
function performanceSettingsValidationError(payload) {
  if (!isPlainObject(payload) || !isPlainObject(payload.pageCache)) {
    return "Missing performance settings payload";
  }
  const pageCache = payload.pageCache;
  const hasEnabled = Object.prototype.hasOwnProperty.call(pageCache, "enabled");
  const hasStorage = Object.prototype.hasOwnProperty.call(pageCache, "storage");
  if (!hasEnabled && !hasStorage) {
    return "Missing performance settings payload";
  }
  if (hasEnabled && typeof pageCache.enabled !== "boolean") {
    return "Invalid pageCache.enabled value";
  }
  if (hasStorage && !STORAGE_VALUES.includes(pageCache.storage)) {
    return "Invalid pageCache.storage value";
  }
  return null;
}

async function readConfig(filePath) {
  if (!(await fs.pathExists(filePath))) {
    return null;
  }
  try {
    const parsed = JSON.parse(await fs.readFile(filePath, "utf8"));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readPerformanceSettings(haxcms) {
  const config = await readConfig(getPerformanceSettingsFilePath(haxcms));
  return normalizePerformanceSettings(
    config && isPlainObject(config.performance) ? config.performance : {},
  );
}

function environmentOff(env = process.env) {
  const value = String(env.HAXCMS_PAGE_CACHE || "")
    .trim()
    .toLowerCase();
  return value === "off" || value === "0" || value === "false";
}

/** The stored values plus what this server does with them (no page cache here: never active). */
function getEffectivePerformanceSettings(settings, env = process.env) {
  const normalized = normalizePerformanceSettings(settings);
  normalized.pageCache.active = false;
  normalized.pageCache.activeStorage = null;
  normalized.pageCache.environmentOff = environmentOff(env);
  return normalized;
}

/** Writes the block into config.json, keeping every other key. Returns the stored block. */
async function writePerformanceSettings(haxcms, payload, hooks = null) {
  const filePath = getPerformanceSettingsFilePath(haxcms);
  if (!(await fs.pathExists(filePath))) {
    throw new Error("Unable to locate config.json for performance settings");
  }
  const config = await readConfig(filePath);
  if (!config) {
    throw new Error("Unable to parse config.json for performance settings");
  }
  const current = normalizePerformanceSettings(
    isPlainObject(config.performance) ? config.performance : {},
  );
  if (Object.prototype.hasOwnProperty.call(payload.pageCache, "enabled")) {
    current.pageCache.enabled = payload.pageCache.enabled;
  }
  if (Object.prototype.hasOwnProperty.call(payload.pageCache, "storage")) {
    current.pageCache.storage = payload.pageCache.storage;
  }
  if (hooks) {
    await hooks.ask(
      current,
      isPlainObject(config.performance)
        ? normalizePerformanceSettings(config.performance)
        : null,
    );
  }
  if (!isPlainObject(config.performance)) {
    config.performance = {};
  }
  config.performance.pageCache = current.pageCache;
  writeFileAtomic(filePath, `${JSON.stringify(config, null, 2)}\n`);
  if (haxcms && isPlainObject(haxcms.config)) {
    haxcms.config.performance = config.performance;
  }
  if (hooks) {
    await hooks.saved(current);
  }
  return current;
}

module.exports = {
  STORAGE_VALUES,
  getPerformanceSettingsFilePath,
  normalizePerformanceSettings,
  performanceSettingsValidationError,
  readPerformanceSettings,
  getEffectivePerformanceSettings,
  writePerformanceSettings,
};
