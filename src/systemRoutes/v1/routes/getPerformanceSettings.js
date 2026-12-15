const { HAXCMS } = require("../../../lib/HAXCMS.js");
const {
  readPerformanceSettings,
  getEffectivePerformanceSettings,
} = require("../../../lib/performanceSettings.js");

/**
 * GET /system/api/v1/configuration/performance (getPerformanceSettings):
 * the stored page cache settings and what this server does with them.
 * The X-HAXCMS-User-Token header is checked before this runs, as for the
 * other configuration reads.
 */
async function getPerformanceSettings(req, res) {
  try {
    const settings = await readPerformanceSettings(HAXCMS);
    return res.json({
      status: 200,
      data: getEffectivePerformanceSettings(settings),
    });
  } catch {
    return res.status(500).json({
      status: 500,
      data: {
        message: "Unable to load performance settings",
      },
    });
  }
}

module.exports = getPerformanceSettings;
