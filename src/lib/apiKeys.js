const fs = require("fs-extra");
const path = require("path");
const { systemConfigStorage } = require("./systemConfigStore.js");

// the secret-config key whose document is settings/apiKeys.json
const API_KEYS_KEY = "api";

const SUPPORTED_API_KEY_PROVIDERS = [
  "youtube",
  "vimeo",
  "giphy",
  "unsplash",
  "flickr",
  "anthropic",
];

function getApiKeysFilePath(haxcms) {
  const configDirectory =
    haxcms &&
    typeof haxcms.configDirectory === "string" &&
    haxcms.configDirectory
      ? haxcms.configDirectory
      : path.join(process.cwd(), "_config");
  return path.join(configDirectory, "settings", "apiKeys.json");
}

function normalizeApiKeyValue(value) {
  if (typeof value === "string") {
    return value.trim();
  }
  if (value === null || typeof value === "undefined") {
    return "";
  }
  return `${value}`.trim();
}

function normalizeApiKeys(input = {}) {
  const source =
    input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const normalized = {};
  for (let i = 0; i < SUPPORTED_API_KEY_PROVIDERS.length; i++) {
    const provider = SUPPORTED_API_KEY_PROVIDERS[i];
    normalized[provider] = normalizeApiKeyValue(source[provider]);
  }
  return normalized;
}

function hasSupportedApiKeyPayload(input = {}) {
  const source =
    input && typeof input === "object" && !Array.isArray(input) ? input : {};
  for (let i = 0; i < SUPPORTED_API_KEY_PROVIDERS.length; i++) {
    const provider = SUPPORTED_API_KEY_PROVIDERS[i];
    if (Object.prototype.hasOwnProperty.call(source, provider)) {
      return true;
    }
  }
  return false;
}

async function readApiKeys(haxcms) {
  // the apiKeys secret-config entity (haxtheweb/issues#3467): a missing file
  // reads as null and one that does not parse as {}
  let existing = null;
  try {
    existing = systemConfigStorage(haxcms, "secret-config").read(API_KEYS_KEY);
  } catch {
    existing = null;
  }
  return normalizeApiKeys(existing === null ? {} : existing);
}

function readConfigApiKeys(haxcms) {
  if (
    !haxcms ||
    !haxcms.config ||
    !haxcms.config.appStore ||
    !haxcms.config.appStore.apiKeys
  ) {
    return normalizeApiKeys({});
  }
  return normalizeApiKeys(haxcms.config.appStore.apiKeys);
}

async function readEffectiveApiKeys(haxcms) {
  const configApiKeys = readConfigApiKeys(haxcms);
  const filePath = getApiKeysFilePath(haxcms);
  if (!(await fs.pathExists(filePath))) {
    return configApiKeys;
  }
  const fileApiKeys = await readApiKeys(haxcms);
  const mergedApiKeys = {
    ...configApiKeys,
  };
  for (let i = 0; i < SUPPORTED_API_KEY_PROVIDERS.length; i++) {
    const provider = SUPPORTED_API_KEY_PROVIDERS[i];
    const value = normalizeApiKeyValue(fileApiKeys[provider]);
    if (value !== "") {
      mergedApiKeys[provider] = value;
    }
  }
  return normalizeApiKeys(mergedApiKeys);
}

// Security (SEC-INSTALL), PHP parity: apiKeys.json holds third-party API
// secrets. It is a secret-config entity, so ConfigStorage writes it
// atomically and owner-only (0600) from the temp file's first byte, inside
// the system write lock, and no entity route serves it.
async function writeApiKeys(haxcms, keys = {}) {
  const normalized = normalizeApiKeys(keys);
  await systemConfigStorage(haxcms, "secret-config").write(
    API_KEYS_KEY,
    normalized,
  );
  return normalized;
}

// Empty the given providers' keys, leaving the rest as they are now: the read
// and the write are one step inside the system write lock. A file that does
// not have any of them is not written.
async function removeApiKeys(haxcms, providers = []) {
  const saved = await readApiKeys(haxcms);
  if (!providers.some((provider) => saved[provider])) {
    return;
  }
  await systemConfigStorage(haxcms, "secret-config").update(
    API_KEYS_KEY,
    (current) => {
      const next = normalizeApiKeys(current === null ? {} : current);
      for (let i = 0; i < providers.length; i++) {
        next[providers[i]] = "";
      }
      return next;
    },
  );
}

module.exports = {
  SUPPORTED_API_KEY_PROVIDERS,
  normalizeApiKeys,
  hasSupportedApiKeyPayload,
  readApiKeys,
  readConfigApiKeys,
  readEffectiveApiKeys,
  writeApiKeys,
  removeApiKeys,
  getApiKeysFilePath,
};
