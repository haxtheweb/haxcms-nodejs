const { HAXCMS } = require("../../../lib/HAXCMS.js");
const blockSettings = require("../../../lib/blockSettings.js");

function normalizeBoolean(value, defaultValue = false) {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return value !== 0;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (
      normalized === "true" ||
      normalized === "1" ||
      normalized === "yes" ||
      normalized === "on"
    ) {
      return true;
    }
    if (
      normalized === "false" ||
      normalized === "0" ||
      normalized === "no" ||
      normalized === "off"
    ) {
      return false;
    }
  }
  return defaultValue;
}

function resolveEnabledFilter(req) {
  const hasEnabledQuery =
    req &&
    req.query &&
    Object.prototype.hasOwnProperty.call(req.query, "enabled");
  const hasEnabledBody =
    req &&
    req.body &&
    Object.prototype.hasOwnProperty.call(req.body, "enabled");
  if (hasEnabledQuery || hasEnabledBody) {
    const rawEnabled = hasEnabledQuery ? req.query.enabled : req.body.enabled;
    return normalizeBoolean(rawEnabled, true) ? "enabled" : "disabled";
  }
  return "all";
}

function filterAutoloaderByEnabledState(autoloader, enabledFilter, enabledSet) {
  if (enabledFilter === "all") {
    return autoloader;
  }
  const hasEnabledSet = enabledSet && enabledSet.size > 0;
  if (Array.isArray(autoloader)) {
    if (!hasEnabledSet) {
      return enabledFilter === "enabled" ? [] : autoloader;
    }
    return autoloader.filter((item) => {
      if (typeof item !== "string") {
        return false;
      }
      const isEnabled = enabledSet.has(item.toLowerCase());
      return enabledFilter === "enabled" ? isEnabled : !isEnabled;
    });
  }
  if (autoloader && typeof autoloader === "object") {
    const filtered = {};
    const keys = Object.keys(autoloader);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const isEnabled =
        hasEnabledSet && enabledSet.has(String(key).toLowerCase());
      if (
        (enabledFilter === "enabled" && isEnabled) ||
        (enabledFilter === "disabled" && !isEnabled)
      ) {
        filtered[key] = autoloader[key];
      }
    }
    return filtered;
  }
  return autoloader;
}

/**
 * @OA\Get(
 *    path="/systemBlocksList",
 *    tags={"cms","authenticated","settings"},
 *    @OA\Response(
 *        response="200",
 *        description="Return system block inventory for AppHAX system settings"
 *   )
 * )
 */
async function systemBlocksList(req, res) {
  // haxtheweb/issues#2818: every block that can be chosen (config.json's
  // autoloader plus the blocks HAXcms ships) as { tag: import }, and which
  // are on: the saved choice, or config.json's autoloader when none is saved
  const autoloader = blockSettings.availableBlocks(HAXCMS);
  const saved = blockSettings.readEnabledBlocks(HAXCMS);
  const enabledBlocks = blockSettings.effectiveEnabledBlocks(HAXCMS);
  const enabledFilter = resolveEnabledFilter(req);
  const enabledSet = new Set(enabledBlocks);
  const filteredAutoloader = filterAutoloaderByEnabledState(
    autoloader,
    enabledFilter,
    enabledSet,
  );
  return res.json({
    status: 200,
    data: {
      apps: [],
      stax: [],
      autoloader: filteredAutoloader,
      enabledBlocks,
      chosen: saved !== null,
    },
  });
}

module.exports = systemBlocksList;
