const fs = require("fs-extra");
const path = require("path");
const { matchLanguageCode } = require("./languageRegistry.js");
const { writeFileAtomic } = require("./ConfigStorage.js");
const { systemTransaction } = require("./siteWriteLock.js");

const DEFAULT_LANGUAGE = "en-US";
const BCP47_LANGUAGE_REGEX = /^[a-zA-Z]{2,3}(-[a-zA-Z]{2,4})?$/;
const DEFAULT_LOCALIZATION_SETTINGS = {
  defaultLanguage: DEFAULT_LANGUAGE,
};

function getLocalizationSettingsFilePath(haxcms) {
  const configDirectory =
    haxcms &&
    typeof haxcms.configDirectory === "string" &&
    haxcms.configDirectory
      ? haxcms.configDirectory
      : path.join(process.cwd(), "_config");
  return path.join(configDirectory, "config.json");
}

function normalizeDefaultLanguage(value) {
  if (value === null || typeof value === "undefined" || value === "") {
    return null;
  }
  // an object or list is no language code (haxcms-php refuses it too)
  if (typeof value === "object") {
    return null;
  }
  if (typeof value !== "string") {
    value = String(value);
  }
  value = value.trim();
  if (value === "") {
    return null;
  }
  // a language the registry knows (or an alias / underscore form of one)
  // becomes its canonical code: zh_CN -> zh-CN, iw -> he
  const known = matchLanguageCode(value);
  if (known) {
    return known;
  }
  if (!BCP47_LANGUAGE_REGEX.test(value)) {
    return null;
  }
  const parts = value.split("-");
  const primary = parts[0].toLowerCase();
  if (parts.length > 1 && parts[1] !== "") {
    const region = parts[1].toUpperCase();
    return primary + "-" + region;
  }
  return primary;
}

function normalizeLocalizationSettings(input = {}) {
  const source =
    input && typeof input === "object" && !Array.isArray(input) ? input : {};
  return {
    defaultLanguage: normalizeDefaultLanguage(source.defaultLanguage),
  };
}

function getEffectiveLocalizationSettings(settings = {}) {
  const source =
    settings && typeof settings === "object" && !Array.isArray(settings)
      ? settings
      : {};
  return {
    defaultLanguage:
      source.defaultLanguage == null
        ? DEFAULT_LANGUAGE
        : source.defaultLanguage,
  };
}

function hasSupportedLocalizationSettingsPayload(input = {}) {
  const source =
    input && typeof input === "object" && !Array.isArray(input) ? input : {};
  return Object.prototype.hasOwnProperty.call(source, "defaultLanguage");
}

function isValidDefaultLanguagePayloadValue(value) {
  if (value === null || typeof value === "undefined" || value === "") {
    return true;
  }
  return normalizeDefaultLanguage(value) !== null;
}

async function readLocalizationSettings(haxcms) {
  const filePath = getLocalizationSettingsFilePath(haxcms);
  let localizationBlock = {};
  if (await fs.pathExists(filePath)) {
    try {
      const fullConfig = JSON.parse(await fs.readFile(filePath, "utf8"));
      if (
        fullConfig &&
        typeof fullConfig === "object" &&
        !Array.isArray(fullConfig) &&
        fullConfig.localization
      ) {
        localizationBlock = fullConfig.localization;
      }
    } catch {
      localizationBlock = {};
    }
  }
  return normalizeLocalizationSettings(localizationBlock);
}

// The localization block of config.json (haxtheweb/issues#3467): read,
// changed and written inside the system write lock, atomically, keeping
// every other key. A config.json that is there but does not parse is never
// written over (haxtheweb/issues#2967); the save is refused instead.
async function writeLocalizationSettings(haxcms, settings = {}, hooks = null) {
  const filePath = getLocalizationSettingsFilePath(haxcms);
  const source =
    settings && typeof settings === "object" && !Array.isArray(settings)
      ? settings
      : {};
  const nextSettings = await systemTransaction(
    async () => {
      let fullConfig = {};
      if (await fs.pathExists(filePath)) {
        try {
          fullConfig = JSON.parse(await fs.readFile(filePath, "utf8"));
        } catch {
          fullConfig = null;
        }
        if (
          !fullConfig ||
          typeof fullConfig !== "object" ||
          Array.isArray(fullConfig)
        ) {
          throw new Error(
            "Unable to parse config.json for localization settings",
          );
        }
      }
      const existingLocalization =
        fullConfig.localization &&
        typeof fullConfig.localization === "object" &&
        !Array.isArray(fullConfig.localization)
          ? fullConfig.localization
          : {};
      const next = normalizeLocalizationSettings(existingLocalization);
      if (Object.prototype.hasOwnProperty.call(source, "defaultLanguage")) {
        next.defaultLanguage = normalizeDefaultLanguage(source.defaultLanguage);
      }
      if (hooks) {
        await hooks.ask(
          next,
          Object.keys(existingLocalization).length > 0
            ? normalizeLocalizationSettings(existingLocalization)
            : null,
        );
      }
      fullConfig.localization = next;
      writeFileAtomic(filePath, `${JSON.stringify(fullConfig, null, 2)}\n`);
      return next;
    },
    { systemDirectory: path.dirname(filePath) },
  );
  if (haxcms && haxcms.config && typeof haxcms.config === "object") {
    haxcms.config.localization = nextSettings;
  }
  if (hooks) {
    await hooks.saved(nextSettings);
  }
  return nextSettings;
}

module.exports = {
  getLocalizationSettingsFilePath,
  normalizeDefaultLanguage,
  normalizeLocalizationSettings,
  getEffectiveLocalizationSettings,
  hasSupportedLocalizationSettingsPayload,
  isValidDefaultLanguagePayloadValue,
  DEFAULT_LOCALIZATION_SETTINGS,
  readLocalizationSettings,
  writeLocalizationSettings,
};
