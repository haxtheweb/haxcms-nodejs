const { HAXCMS } = require("../../../lib/HAXCMS.js");
const {
  systemSettingSave,
  answerRefusal,
} = require("../../../lib/plugins/pluginSaves.js");
const {
  performanceSettingsValidationError,
  readPerformanceSettings,
  getEffectivePerformanceSettings,
  writePerformanceSettings,
} = require("../../../lib/performanceSettings.js");

function getUserTokenFromHeader(req) {
  if (!req || !req.headers || typeof req.headers !== "object") {
    return "";
  }
  const rawValue = req.headers["x-haxcms-user-token"];
  if (Array.isArray(rawValue)) {
    return rawValue.length > 0 ? String(rawValue[0] || "").trim() : "";
  }
  return typeof rawValue === "string" ? rawValue.trim() : "";
}

/**
 * PATCH /system/api/v1/configuration/performance (savePerformanceSettingsPatch):
 * turns the page cache on or off for the install and picks its storage.
 * Body: { performanceSettings: { pageCache: { enabled?, storage? } } }.
 */
async function savePerformanceSettings(req, res) {
  const userToken = getUserTokenFromHeader(req);
  if (
    !userToken ||
    !HAXCMS.validateRequestToken(userToken, HAXCMS.getRequestTokenUserName(req))
  ) {
    return res.status(403).json({
      status: 403,
      data: {
        message: "invalid request token",
      },
    });
  }
  const payload =
    req.body && typeof req.body === "object"
      ? req.body.performanceSettings
      : null;
  const error = performanceSettingsValidationError(payload);
  if (error !== null) {
    return res.status(400).json({
      status: 400,
      data: {
        message: error,
      },
    });
  }
  try {
    await writePerformanceSettings(
      HAXCMS,
      payload,
      systemSettingSave(HAXCMS, req, "performance"),
    );
    return res.json({
      status: 200,
      data: getEffectivePerformanceSettings(
        await readPerformanceSettings(HAXCMS),
      ),
    });
  } catch (e) {
    const refused = answerRefusal(res, e);
    if (refused) {
      return refused;
    }
    return res.status(500).json({
      status: 500,
      data: {
        message: "Unable to save performance settings",
      },
    });
  }
}

module.exports = savePerformanceSettings;
