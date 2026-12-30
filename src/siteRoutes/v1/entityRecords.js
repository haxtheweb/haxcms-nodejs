"use strict";

// /x/api/v1/entities/{type} and /x/api/v1/entities/{type}/{key}: read and
// write the records of a jos.index type (regions, templates) for this site
// (haxtheweb/issues#3055). Every answer comes from entityRecordsRequest,
// which the conformance cases (routes.json) also run. Writes are
// authenticated-site at the route gate (site-spec.yaml). Reads are open at
// the gate: a signed-in caller must still send a valid site token for this
// site (the same check /x/api/v1/entities makes), and anyone else reads as
// "anonymous", which entityRecordsRequest limits to site scope
// (haxtheweb/issues#3408: a live server never serves _config as files).

const EntityRegistry = require("../../lib/EntityRegistry.js");
const entityRecordsRequest = require("../../lib/entityRecordsRequest.js");
const { recordSaveFor } = require("../../lib/plugins/pluginSaves.js");
const { resolveSiteForRequest } = require("./siteRouteUtils.js");
const { resolveEntityListingAccess } = require("./entities.js");
const { HAXCMS } = require("../../lib/HAXCMS.js");

async function respond(req, res, method) {
  const params = (req && req.params) || {};
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    return res.status(404).json({
      status: 404,
      data: { message: "Unable to resolve site context for this request" },
    });
  }
  let caller = "site";
  if (method === "GET") {
    const access = resolveEntityListingAccess(req, site);
    if (access.status) {
      return res.status(access.status).json({
        status: access.status,
        data: { message: access.message },
      });
    }
    caller = access.full ? "site" : "anonymous";
  }
  const registry = new EntityRegistry(site);
  const definition = registry.getDefinition(String(params.type || ""));
  const result = await entityRecordsRequest(
    definition,
    {
      method,
      key: typeof params.key === "string" ? params.key : null,
      query: (req && req.query) || {},
      body: req ? req.body : undefined,
      caller,
    },
    // HAXiam's user scope is one folder for every user until it resolves
    // per user (haxtheweb/issues#2479)
    {
      site,
      sharedUserScope: HAXCMS.isIAMEnabled(),
      recordSave: recordSaveFor(site, req),
    },
  );
  if (result.retryAfter) {
    res.set("Retry-After", String(result.retryAfter));
  }
  return res
    .status(result.status)
    .json({ status: result.status, data: result.data });
}

module.exports = {
  listEntityRecords: (req, res) => respond(req, res, "GET"),
  createEntityRecord: (req, res) => respond(req, res, "POST"),
  entityRecordDetail: (req, res) => respond(req, res, "GET"),
  saveEntityRecord: (req, res) => respond(req, res, "PUT"),
  deleteEntityRecord: (req, res) => respond(req, res, "DELETE"),
};
