const { HAXCMS } = require("../../../lib/HAXCMS.js");
const pluginSystem = require("../../../lib/plugins/pluginSystem.js");
const {
  platformAllows,
  featureDisabledResponse,
} = require("../../../lib/platformFeatures.js");
const {
  getRequestHeaderValue,
  ensureSiteMetadataContainers,
  loadRequestSite,
} = require("../siteRouteUtils.js");

/**
 * @OA\Post(
 *    path="/saveEditorSettings",
 *    tags={"cms","authenticated"},
 *    @OA\Parameter(
 *         name="site_token",
 *         description="Site-specific validation token",
 *         in="query",
 *         required=true,
 *         @OA\Schema(type="string")
 *    ),
 *    @OA\Response(
 *        response="200",
 *        description="Save editor settings into site.json metadata.platform.audience"
 *   )
 * )
 */
async function saveEditorSettings(req, res) {
  const siteToken = getRequestHeaderValue(req, "x-haxcms-site-token");
  // Security: use the per-request authenticated identity resolved by
  // validateSiteApiRouteAccess rather than a process-global username so a
  // token minted for one authenticated user cannot validate under another.
  const activeUserName =
    req.haxcmsSiteApiAuth && req.haxcmsSiteApiAuth.userName
      ? req.haxcmsSiteApiAuth.userName
      : "";
  if (
    siteToken &&
    req.body &&
    req.body.site &&
    req.body.site.name &&
    activeUserName &&
    HAXCMS.validateRequestToken(
      siteToken,
      activeUserName + ":" + req.body.site.name,
    )
  ) {
    const site = await loadRequestSite(req, req.body.site.name);
    if (!platformAllows(site, "siteManifest")) {
      return featureDisabledResponse(
        res,
        "Editor settings are disabled for this site",
      );
    }

    // Same messages as haxcms-php saveEditorSettings
    if (
      !req.body ||
      req.body.platform === undefined ||
      req.body.platform === null
    ) {
      res
        .status(400)
        .json({ status: 400, data: { message: "missing platform settings" } });
      return;
    }

    const audienceRaw =
      req.body.platform &&
      typeof req.body.platform === "object" &&
      typeof req.body.platform.audience === "string"
        ? req.body.platform.audience.trim().toLowerCase()
        : "";
    const allowedAudiences = ["novice", "expert"];
    if (!allowedAudiences.includes(audienceRaw)) {
      res
        .status(400)
        .json({ status: 400, data: { message: "invalid audience" } });
      return;
    }

    ensureSiteMetadataContainers(site);
    if (
      !site.manifest.metadata.platform ||
      typeof site.manifest.metadata.platform !== "object" ||
      Array.isArray(site.manifest.metadata.platform)
    ) {
      site.manifest.metadata.platform = {};
    }

    site.manifest.metadata.platform.audience = audienceRaw;
    site.manifest.metadata.site.updated = Math.floor(Date.now() / 1000);

    // DRAFT plugin platform: this screen writes site.json, so it is a manifest save (manifest.before.save, and
    // theme.before.change when the theme changed). A veto refuses it before anything is written.
    const pluginSave = await pluginSystem.siteSave(site, {
      stored: () => HAXCMS.loadSite(site.manifest.metadata.site.name),
      user: pluginSystem.userRecord(activeUserName),
    });
    if (pluginSave.veto) {
      return res.status(pluginSave.veto.status || 409).json({
        status: pluginSave.veto.status || 409,
        data: {
          message: pluginSave.veto.message,
          plugin: pluginSave.veto.plugin,
        },
      });
    }
    await site.manifest.save(false);
    await pluginSave.after();
    await site.gitCommit("Editor settings updated");

    res.json({ status: 200, data: site.manifest });
  } else {
    res
      .status(403)
      .json({ status: 403, data: { message: "invalid site token" } });
  }
}

module.exports = saveEditorSettings;
