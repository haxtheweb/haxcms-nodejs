const { HAXCMS } = require("../../lib/HAXCMS.js");
const pageCheckStatus = require("../../lib/pageCheckStatus.js");
const {
  resolveSiteForRequest,
  sendFormattedResponse,
} = require("./siteRouteUtils.js");

/**
 * POST x/api/v1/site/page-check
 * Body: { source: "save" | "insights", pages: { <itemId>: { fix, check } } }
 *
 * Stores page check results reported by the browser (the editor after a
 * save, or a site Insights scan) so the workbench can show them
 * (haxtheweb/issues#3455). See lib/pageCheckStatus.js for where the record
 * lives and what it keeps. Mirrors haxcms-php
 * lib/siteRoutes/v1/sitePageCheck.php.
 */
async function reportSitePageCheck(req, res) {
  const site = await resolveSiteForRequest(req);
  const manifest = site && site.manifest ? site.manifest : null;
  if (!manifest || !manifest.id || !Array.isArray(manifest.items)) {
    return res.status(404).json({
      status: 404,
      data: {
        message: "Unable to resolve site context for /x/api/v1/site/page-check",
      },
    });
  }
  const report = pageCheckStatus.validateReport(req.body, manifest.items);
  if (report.error) {
    return res.status(400).json({
      status: 400,
      data: { message: report.error },
    });
  }
  if (!pageCheckStatus.recordPath(HAXCMS.configDirectory, manifest.id)) {
    return res.status(400).json({
      status: 400,
      data: {
        message: "invalid site value (its id cannot hold page check status)",
      },
    });
  }
  const record = pageCheckStatus.writeReport(
    HAXCMS.configDirectory,
    manifest.id,
    report,
  );
  return sendFormattedResponse(
    req,
    res,
    pageCheckStatus.summarize(record, manifest.items),
  );
}

module.exports = { reportSitePageCheck };
