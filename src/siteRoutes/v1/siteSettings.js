"use strict";

// GET and PATCH /x/api/v1/site/settings: what a site says about itself in
// site.json (haxtheweb/issues#3483), by the rules in lib/siteSettings.js.
// Both are authenticated-site at the route gate (site-spec.yaml).
// Mirrors haxcms-php lib/siteRoutes/v1/siteSettings.php.

const {
  resolveSiteForRequest,
  ensureRequestBodyObject,
} = require("./siteRouteUtils.js");
const {
  SiteSettingsError,
  applySettings,
  readSettings,
} = require("../../lib/siteSettings.js");
const pluginSystem = require("../../lib/plugins/pluginSystem.js");

function noSite(res) {
  return res.status(404).json({
    status: 404,
    data: { message: "Unable to resolve site context for this request" },
  });
}

async function getSiteSettings(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest) {
    return noSite(res);
  }
  return res
    .status(200)
    .json({ status: 200, data: { settings: readSettings(site) } });
}

async function updateSiteSettings(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest) {
    return noSite(res);
  }
  try {
    applySettings(site, ensureRequestBodyObject(req).settings);
  } catch (e) {
    if (!(e instanceof SiteSettingsError)) {
      throw e;
    }
    const data = { message: e.message };
    if (e.setting) {
      data.setting = e.setting;
    }
    return res.status(e.status).json({ status: e.status, data });
  }
  site.manifest.metadata.site.updated = Math.floor(Date.now() / 1000);
  // this writes site.json, so it is a manifest save like the settings
  // screens (manifest.before.save): a veto refuses it before it is written
  const pluginSave = await pluginSystem.siteSave(site, {
    stored: () =>
      require("../../lib/HAXCMS.js").HAXCMS.loadSite(
        site.manifest.metadata.site.name,
      ),
    user: pluginSystem.userRecord(
      req.haxcmsSiteApiAuth && req.haxcmsSiteApiAuth.userName,
    ),
  });
  if (pluginSave.veto) {
    return pluginSystem.refuse(res, pluginSave.veto);
  }
  await site.manifest.save(false);
  await pluginSave.after();
  await site.rebuildManagedFiles();
  await site.updateAlternateFormats();
  await site.gitCommit("Site settings updated");
  return res
    .status(200)
    .json({ status: 200, data: { settings: readSettings(site) } });
}

module.exports = { getSiteSettings, updateSiteSettings };
