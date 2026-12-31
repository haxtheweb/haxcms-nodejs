const { HAXCMS } = require("../../../lib/HAXCMS.js");
const pluginSystem = require("../../../lib/plugins/pluginSystem.js");
const { frontEndFor } = require("../../../lib/plugins/pluginFrontEnd.js");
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
 *    path="/saveAllowedBlocks",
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
 *        description="Save allowed blocks into site.json metadata.platform.allowedBlocks"
 *   )
 * )
 */
async function saveAllowedBlocks(req, res) {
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
    activeUserName &&
    HAXCMS.validateRequestToken(
      siteToken,
      activeUserName + ":" + req.body["site"]["name"],
    )
  ) {
    // load the site from name
    let site = await loadRequestSite(req, req.body["site"]["name"]);
    if (!platformAllows(site, "siteManifest")) {
      return featureDisabledResponse(
        res,
        "Allowed blocks settings are disabled for this site",
      );
    }

    // Same messages as haxcms-php saveAllowedBlocks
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

    if (
      typeof req.body.platform !== "object" ||
      !Object.prototype.hasOwnProperty.call(
        req.body.platform,
        "allowedBlocks",
      ) ||
      (req.body.platform.allowedBlocks !== null &&
        !Array.isArray(req.body.platform.allowedBlocks))
    ) {
      res
        .status(400)
        .json({ status: 400, data: { message: "invalid allowedBlocks" } });
      return;
    }

    let uniqueAllowedBlocks = null;
    if (Array.isArray(req.body.platform.allowedBlocks)) {
      const wcMap = HAXCMS.getWCRegistryJson(site);

      // what the site has stored already: the Blocks screen sends it back, also
      // when the plugin a block came from is gone since
      const storedPlatform =
        site.manifest && site.manifest.metadata
          ? site.manifest.metadata.platform
          : null;
      const storedTags =
        storedPlatform && Array.isArray(storedPlatform.allowedBlocks)
          ? storedPlatform.allowedBlocks
          : [];
      // the blocks of the site's plugins, read once and only when a tag is not
      // one of core's
      let pluginTags = null;
      const isPluginTag = async (tag) => {
        if (pluginTags === null) {
          const fe = await frontEndFor(HAXCMS, req, site);
          pluginTags = (fe && fe.registry) || {};
        }
        return Object.prototype.hasOwnProperty.call(pluginTags, tag);
      };

      const cleanAllowedBlocks = [];
      for (const [index, tag] of req.body.platform.allowedBlocks.entries()) {
        if (typeof tag !== "string") {
          res.status(400).json({
            status: 400,
            data: { message: "invalid allowedBlocks entry at index " + index },
          });
          return;
        }

        const cleanTag = tag.trim();
        if (!cleanTag) {
          res.status(400).json({
            status: 400,
            data: {
              message:
                "invalid tag name in allowedBlocks at index " +
                index +
                " (empty value)",
            },
          });
          return;
        }

        // Allow basic HTML primitives (no dash), web components found in
        // wc-registry, blocks the site already has, OR blocks its plugins add
        const isHtmlTag =
          /^[a-z][a-z0-9]*$/.test(cleanTag) && !cleanTag.includes("-");
        const isRegisteredWc =
          !isHtmlTag &&
          ((wcMap && typeof wcMap[cleanTag] !== "undefined") ||
            storedTags.includes(cleanTag) ||
            (await isPluginTag(cleanTag)));

        if (!isHtmlTag && !isRegisteredWc) {
          res.status(400).json({
            status: 400,
            data: {
              message:
                "invalid tag name in allowedBlocks at index " +
                index +
                ": " +
                cleanTag,
            },
          });
          return;
        }

        cleanAllowedBlocks.push(cleanTag);
      }

      uniqueAllowedBlocks = [...new Set(cleanAllowedBlocks)].sort();
    }

    ensureSiteMetadataContainers(site);
    if (
      !site.manifest.metadata.platform ||
      typeof site.manifest.metadata.platform !== "object"
    ) {
      site.manifest.metadata.platform = {
        audience: "expert",
        features: {},
        allowedBlocks: [],
      };
    }

    site.manifest.metadata.platform.allowedBlocks = uniqueAllowedBlocks;
    site.manifest.metadata.site.updated = Math.floor(Date.now() / 1000);

    // don't reorganize the structure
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
    await site.gitCommit("Allowed blocks updated");

    res.json({ status: 200, data: site.manifest });
  } else {
    res
      .status(403)
      .json({ status: 403, data: { message: "invalid site token" } });
  }
}

module.exports = saveAllowedBlocks;
