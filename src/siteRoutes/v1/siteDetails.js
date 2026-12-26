const {
  resolveSiteForRequest,
  isSiteApiRequestAuthenticated,
  ensureRequestBodyObject,
} = require("./siteRouteUtils.js");
const {
  applySiteDetailOperation,
} = require("../../lib/siteDetailOperations.js");
const pluginSystem = require("../../lib/plugins/pluginSystem.js");
const { clientSafeErrorDetail } = require("../../lib/clientErrorMessage.js");

/**
 * PATCH /x/api/v1/site/details (updateSiteDetails)
 * One field of the site per request, named by operation, the same shape as
 * PATCH /x/api/v1/items/{idOrSlug} (updateItem) for a page.
 */
async function updateSiteDetails(req, res) {
  if (!isSiteApiRequestAuthenticated(req, "authenticated-site")) {
    return res.status(403).json({
      status: 403,
      data: {
        message: "Authenticated site access is required for this endpoint",
      },
    });
  }
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest) {
    return res.status(404).json({
      status: 404,
      data: {
        message: "Unable to resolve site context for /x/api/v1/site/details",
      },
    });
  }
  const payload = ensureRequestBodyObject(req);
  try {
    // this writes site.json, so it is a manifest save like the settings
    // screens (manifest.before.save): a veto refuses it before it is written
    const result = await applySiteDetailOperation(site, payload, {
      beforeSave: (changed) =>
        pluginSystem.siteSave(changed, {
          stored: () =>
            require("../../lib/HAXCMS.js").HAXCMS.loadSite(
              changed.manifest.metadata.site.name,
            ),
          user: pluginSystem.userRecord(
            req.haxcmsSiteApiAuth && req.haxcmsSiteApiAuth.userName,
          ),
        }),
    });
    if (result.veto) {
      return pluginSystem.refuse(res, result.veto);
    }
    return res.status(200).json({
      status: 200,
      data: { operation: result.operation, ...result.site },
    });
  } catch (e) {
    const status = e && e.status ? e.status : 500;
    return res.status(status).json({
      status: status,
      data: {
        message: clientSafeErrorDetail(e, "Unable to update site details"),
      },
    });
  }
}

module.exports = { updateSiteDetails };
