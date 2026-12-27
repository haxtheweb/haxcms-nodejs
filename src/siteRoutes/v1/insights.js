const { HAXCMS } = require("../../lib/HAXCMS.js");
const insightsStore = require("../../lib/insightsStore.js");
const { forgetRemovedLinks } = require("./linkChecks.js");
const {
  resolveSiteForRequest,
  sendFormattedResponse,
} = require("./siteRouteUtils.js");

// What Reports keeps for a site (haxtheweb/issues#3574). Private: every
// route is authenticated-site at the route gate (site-spec.yaml), and the
// record lives in siteData, never in the site folder. See
// lib/insightsStore.js. Mirrors haxcms-php lib/siteRoutes/v1/siteInsights.php.

function fail(res, status, message) {
  return res.status(status).json({ status, data: { message } });
}

/** The site once it can hold a record, or null after answering why not. */
async function siteFor(req, res) {
  const site = await resolveSiteForRequest(req);
  const manifest = site && site.manifest ? site.manifest : null;
  if (!manifest || !manifest.id) {
    fail(
      res,
      404,
      "Unable to resolve site context for /x/api/v1/site/insights",
    );
    return null;
  }
  if (!insightsStore.recordPath(HAXCMS.configDirectory, manifest.id)) {
    fail(res, 400, "invalid site value (its id cannot hold insights)");
    return null;
  }
  return site;
}

function answer(req, res, record) {
  return sendFormattedResponse(req, res, {
    settings: record.settings,
    scans: record.scans,
  });
}

/** GET x/api/v1/site/insights */
async function getSiteInsights(req, res) {
  const site = await siteFor(req, res);
  if (site === null) {
    return res;
  }
  const id = site.manifest.id;
  return answer(req, res, insightsStore.readRecord(HAXCMS.configDirectory, id));
}

/** PATCH x/api/v1/site/insights { settings: { <name>: number | null } } */
async function updateSiteInsights(req, res) {
  const site = await siteFor(req, res);
  if (site === null) {
    return res;
  }
  const id = site.manifest.id;
  const checked = insightsStore.validateSettings(req.body);
  if (checked.error) {
    return fail(res, 400, checked.error);
  }
  const record = insightsStore.saveSettings(
    HAXCMS.configDirectory,
    id,
    checked.changes,
  );
  if (record.error) {
    return fail(res, 400, record.error);
  }
  return answer(req, res, record);
}

/** POST x/api/v1/site/insights/scans { totals: { pages, words, ... } } */
async function addSiteInsightsScan(req, res) {
  const site = await siteFor(req, res);
  if (site === null) {
    return res;
  }
  const id = site.manifest.id;
  const checked = insightsStore.validateScan(req.body);
  if (checked.error) {
    return fail(res, 400, checked.error);
  }
  const record = insightsStore.addScan(
    HAXCMS.configDirectory,
    id,
    checked.totals,
  );
  await forgetRemovedLinks(site);
  return answer(req, res, record);
}

module.exports = { getSiteInsights, updateSiteInsights, addSiteInsightsScan };
