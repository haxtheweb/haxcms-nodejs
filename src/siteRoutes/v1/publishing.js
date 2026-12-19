"use strict";

// GET and PUT /x/api/v1/publishing: a site's publishing settings, its
// Waypoint wiring (haxtheweb/issues#3483, #3422). Private: both are
// authenticated-site at the route gate (site-spec.yaml), and the record
// lives in siteData, never in the site folder.
// Spec: https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#publishing-the-publishing-entity
// Mirrors haxcms-php lib/siteRoutes/v1/publishing.php.

const publishing = require("../../lib/publishing.js");
const { resolveSiteForRequest } = require("./siteRouteUtils.js");
const { RETRY_AFTER_SECONDS } = require("../../lib/siteWriteLock.js");

function noSite(res) {
  return res.status(404).json({
    status: 404,
    data: { message: "Unable to resolve site context for this request" },
  });
}

async function getPublishing(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    return noSite(res);
  }
  return res
    .status(200)
    .json({ status: 200, data: publishing.settingsFor(site) });
}

/**
 * PUT /x/api/v1/publishing { waypoints, canonical }: save the site's
 * Waypoint wiring. Optional Waypoints can be turned on and off, added and
 * removed; a locked one keeps its settings and stays listed (409
 * waypoint-locked).
 */
async function savePublishing(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    return noSite(res);
  }
  const body =
    req && req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? req.body
      : {};
  const doc = { waypoints: body.waypoints };
  if (Object.prototype.hasOwnProperty.call(body, "canonical")) {
    doc.canonical = body.canonical;
  }
  let stored;
  try {
    stored = await publishing.save(site, doc);
  } catch (e) {
    const code = e && e.code ? String(e.code) : "";
    if (
      code === "invalid-publishing" ||
      code === "invalid-document" ||
      code === "waypoint-locked"
    ) {
      const status = e.status || 400;
      return res
        .status(status)
        .json({ status, data: { message: e.message, reason: code } });
    }
    if (code === "site-locked") {
      res.set("Retry-After", String(RETRY_AFTER_SECONDS));
      return res
        .status(503)
        .json({ status: 503, data: { message: e.message, reason: code } });
    }
    throw e;
  }
  return res.status(200).json({ status: 200, data: stored });
}

module.exports = { getPublishing, savePublishing };
