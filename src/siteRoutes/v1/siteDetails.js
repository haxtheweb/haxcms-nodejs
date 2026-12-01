const {
  resolveSiteForRequest,
  isSiteApiRequestAuthenticated,
  ensureRequestBodyObject,
} = require("./siteRouteUtils.js");
const {
  applySiteDetailOperation,
} = require("../../lib/siteDetailOperations.js");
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
    const result = await applySiteDetailOperation(site, payload);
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
