"use strict";

// POST /x/api/v1/templates/{key}/files (carryTemplateFiles) and
// POST /x/api/v1/templates/{key}/use (useTemplate): a template carries the
// site files it uses, and using it puts them into this site
// (haxtheweb/issues#3499, lib/templateFiles.js). authenticated-site at the
// route gate (site-spec.yaml); ?scope= as for the entity routes.
// Mirrors haxcms-php lib/siteRoutes/v1/templateFiles.php.

const EntityRegistry = require("../../lib/EntityRegistry.js");
const JosIndexStorage = require("../../lib/JosIndexStorage.js");
const templateFiles = require("../../lib/templateFiles.js");
const { recordSaveFor } = require("../../lib/plugins/pluginSaves.js");
const pluginSystem = require("../../lib/plugins/pluginSystem.js");
const { RETRY_AFTER_SECONDS } = require("../../lib/siteWriteLock.js");
const { resolveSiteForRequest } = require("./siteRouteUtils.js");
const { HAXCMS } = require("../../lib/HAXCMS.js");

function send(res, status, data) {
  return res.status(status).json({ status, data });
}

async function respond(req, res, work) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    return send(res, 404, {
      message: "Unable to resolve site context for this request",
    });
  }
  const definition = new EntityRegistry(site).getDefinition("template");
  if (!definition || !definition.isEnabled()) {
    return send(res, 404, { message: "not found" });
  }
  const storage = new JosIndexStorage(definition, { site });
  const key = req && req.params ? String(req.params.key || "") : "";
  const query = (req && req.query) || {};
  try {
    const scope = storage.scopeFor(
      typeof query.scope === "string" && query.scope !== ""
        ? { scope: query.scope }
        : {},
    );
    // HAXiam's user scope is one folder for every user until it resolves
    // per user (haxtheweb/issues#2479)
    if (scope === "user" && HAXCMS.isIAMEnabled()) {
      return send(res, 400, {
        message: "the user scope is not per user on this host",
        reason: "scope-not-allowed",
      });
    }
    if (!storage.isKey(key)) {
      return send(res, 404, { message: "template not found" });
    }
    return send(
      res,
      200,
      Object.assign(
        { type: "template", scope, id: key },
        await work(site, storage, scope, key),
      ),
    );
  } catch (e) {
    if (e instanceof pluginSystem.PluginRefusal) {
      return pluginSystem.refuse(res, e.veto);
    }
    const code = e && typeof e.code === "string" ? e.code : "";
    if (e instanceof templateFiles.TemplateFilesError) {
      return send(
        res,
        e.status,
        e.status === 404
          ? { message: e.message }
          : { message: e.message, reason: code },
      );
    }
    if (code === "scope-not-allowed") {
      return send(res, 400, { message: e.message, reason: code });
    }
    if (code === "site-locked" || code === "system-locked") {
      res.set("Retry-After", String(RETRY_AFTER_SECONDS));
      return send(res, 503, { message: e.message, reason: code });
    }
    throw e;
  }
}

// carrying files changes the template (metadata.files), so for one of the
// site's own it is an update plugins hear about (haxtheweb/issues#3564)
async function carry(req, site, storage, scope, key) {
  const stored = scope === "site" ? storage.get(key, { scope }) : null;
  if (!stored) {
    return templateFiles.carry(site, storage, scope, key);
  }
  const save = await recordSaveFor(site, req)("template", stored, stored);
  if (save.veto) {
    throw new pluginSystem.PluginRefusal(save.veto);
  }
  const files = await templateFiles.carry(site, storage, scope, key);
  await save.after(storage.get(key, { scope }));
  return files;
}

module.exports = {
  carryTemplateFiles: (req, res) =>
    respond(req, res, async (site, storage, scope, key) => ({
      files: await carry(req, site, storage, scope, key),
    })),
  useTemplate: (req, res) =>
    respond(req, res, (site, storage, scope, key) =>
      templateFiles.use(site, storage, scope, key),
    ),
};
