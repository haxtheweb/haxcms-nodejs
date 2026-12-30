const { HAXCMS } = require("../../../lib/HAXCMS.js");
const {
  systemSettingSave,
  answerRefusal,
} = require("../../../lib/plugins/pluginSaves.js");
const blockSettings = require("../../../lib/blockSettings.js");

function getUserTokenFromHeader(req) {
  if (!req || !req.headers || typeof req.headers !== "object") {
    return "";
  }
  const rawValue = req.headers["x-haxcms-user-token"];
  if (Array.isArray(rawValue)) {
    return rawValue.length > 0 ? String(rawValue[0] || "").trim() : "";
  }
  if (typeof rawValue === "string") {
    return rawValue.trim();
  }
  return "";
}

function enabledBlocksPayload(req) {
  if (!req || !req.body) {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(req.body, "enabledBlocks")) {
    return req.body.enabledBlocks;
  }
  return req.body;
}

/**
 * @OA\Post(
 *    path="/saveEnabledBlocks",
 *    tags={"cms","authenticated","settings"},
 *    @OA\Response(
 *        response="200",
 *        description="Persist enabled blocks settings"
 *   )
 * )
 */
async function saveEnabledBlocks(req, res) {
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
  const payload = enabledBlocksPayload(req);
  if (typeof payload === "undefined") {
    return res.status(400).json({
      status: 400,
      data: {
        message: "Missing enabledBlocks payload",
      },
    });
  }
  // haxtheweb/issues#2818: the choice is a config entity document
  // (settings/enabledBlocks.json); null goes back to config.json's list
  let enabledBlocks;
  try {
    enabledBlocks = await blockSettings.saveEnabledBlocks(
      HAXCMS,
      payload,
      systemSettingSave(HAXCMS, req, "enabledBlocks"),
    );
  } catch (e) {
    const refused = answerRefusal(res, e);
    if (refused) {
      return refused;
    }
    if (e instanceof blockSettings.BlockSettingsError) {
      return res.status(400).json({
        status: 400,
        data: { message: e.message, reason: e.code },
      });
    }
    throw e;
  }
  return res.json({
    status: 200,
    data: {
      enabledBlocks,
    },
  });
}

module.exports = saveEnabledBlocks;
