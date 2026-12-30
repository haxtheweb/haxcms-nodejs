const { HAXCMS } = require("../../../lib/HAXCMS.js");
const {
  systemSettingSave,
  answerRefusal,
} = require("../../../lib/plugins/pluginSaves.js");
const {
  hasSupportedMediaSettingsPayload,
  normalizeJpegQuality,
  normalizeMaxUploadSizeMb,
  normalizeAcceptedFormats,
  unsupportedAcceptedFormats,
  writeMediaSettings,
  serverUploadLimitMb,
} = require("../../../lib/mediaSettings.js");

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

/**
 * @OA\Post(
 *    path="/saveMediaSettings",
 *    tags={"cms","authenticated","settings"},
 *    @OA\Response(
 *        response="200",
 *        description="Persist media settings"
 *   )
 * )
 */
async function saveMediaSettings(req, res) {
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
    req.body &&
    req.body.mediaSettings &&
    typeof req.body.mediaSettings === "object" &&
    !Array.isArray(req.body.mediaSettings)
      ? req.body.mediaSettings
      : req.body;
  if (!hasSupportedMediaSettingsPayload(payload)) {
    return res.status(400).json({
      status: 400,
      data: {
        message: "Missing media settings payload",
      },
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(payload, "jpegQuality") &&
    payload.jpegQuality !== null &&
    typeof payload.jpegQuality !== "undefined" &&
    payload.jpegQuality !== "" &&
    normalizeJpegQuality(payload.jpegQuality) === null
  ) {
    return res.status(400).json({
      status: 400,
      data: {
        message: "Invalid jpegQuality value",
      },
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(payload, "maxUploadSizeMb") &&
    payload.maxUploadSizeMb !== null &&
    typeof payload.maxUploadSizeMb !== "undefined" &&
    payload.maxUploadSizeMb !== "" &&
    normalizeMaxUploadSizeMb(payload.maxUploadSizeMb) === null
  ) {
    return res.status(400).json({
      status: 400,
      data: {
        message: "Invalid maxUploadSizeMb value",
      },
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(payload, "acceptedFormats") &&
    payload.acceptedFormats !== null &&
    typeof payload.acceptedFormats !== "undefined" &&
    payload.acceptedFormats !== "" &&
    normalizeAcceptedFormats(payload.acceptedFormats) === null
  ) {
    return res.status(400).json({
      status: 400,
      data: {
        message: "Invalid acceptedFormats value",
      },
    });
  }
  // haxtheweb/issues#3054: the setting narrows the upload allowlist, so a
  // format HAXcms can never store is refused instead of saved as a no-op
  const unsupported = unsupportedAcceptedFormats(payload.acceptedFormats);
  if (unsupported.length > 0) {
    return res.status(400).json({
      status: 400,
      data: {
        message:
          "Invalid acceptedFormats value: unsupported " +
          unsupported.join(", "),
      },
    });
  }
  try {
    const mediaSettings = await writeMediaSettings(
      HAXCMS,
      payload,
      systemSettingSave(HAXCMS, req, "media"),
    );
    // acceptedFormatsChosen is storage bookkeeping (an images-only list
    // saved before uploads honored it reads as the default); the answer keeps
    // its documented shape
    const { acceptedFormatsChosen: _chosen, ...data } = mediaSettings;
    data.serverMaxUploadSizeMb = serverUploadLimitMb();
    return res.json({
      status: 200,
      data,
    });
  } catch (e) {
    const refused = answerRefusal(res, e);
    if (refused) {
      return refused;
    }
    return res.status(500).json({
      status: 500,
      data: {
        message: "Unable to save media settings",
      },
    });
  }
}

module.exports = saveMediaSettings;
