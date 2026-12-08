"use strict";

// GET /x/api/v1/lineage: where this site came from, when it was made from a
// remixed Kit (haxtheweb/issues#2743). Open to anyone: the lineage is in the
// site's public _config and published with it, so this is what a static
// host serves as _config/lineage.json. site-region reads it to add the
// attribution notice on a live server.
// Spec: https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#lineage-the-lineage-entity
// Mirrors haxcms-php lib/siteRoutes/v1/lineage.php.

const lineage = require("../../lib/lineage.js");
const { resolveSiteForRequest } = require("./siteRouteUtils.js");
const { RETRY_AFTER_SECONDS } = require("../../lib/siteWriteLock.js");

async function getLineage(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    return res.status(404).json({
      status: 404,
      data: { message: "Unable to resolve site context for this request" },
    });
  }
  return res.status(200).json({
    status: 200,
    data: { entries: lineage.entriesOf(site) },
  });
}

/**
 * PUT /x/api/v1/lineage { entries }: save the lineage of a site made from a
 * remixed Kit (the Workbench, after import). authenticated-site at the route
 * gate; append-only (lineage-not-extended, 409).
 */
async function saveLineage(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    return res.status(404).json({
      status: 404,
      data: { message: "Unable to resolve site context for this request" },
    });
  }
  const body = req && req.body && typeof req.body === "object" ? req.body : {};
  try {
    await lineage.save(site, body.entries);
  } catch (e) {
    const code = e && e.code ? String(e.code) : "";
    if (
      code === "invalid-lineage" ||
      code === "invalid-document" ||
      code === "lineage-not-extended"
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
  return res.status(200).json({
    status: 200,
    data: { entries: lineage.entriesOf(site) },
  });
}

module.exports = { getLineage, saveLineage };
