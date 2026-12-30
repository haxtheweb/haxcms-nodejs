"use strict";

// The entity hooks for the saves routes make outside pages, files and
// site.json (haxtheweb/issues#3564): regions and templates, a theme's
// settings, and the system settings. A route picks one of these and hands it
// to the module that writes; pluginSystem.js decides whether anyone listens.
// Mirrors haxcms-php lib/plugins/HAXCMSPluginSaves.php.

const pluginSystem = require("./pluginSystem.js");

// the signed-in person as plugins see them
function siteUser(req) {
  const auth = req && req.haxcmsSiteApiAuth;
  return pluginSystem.userRecord((auth && auth.userName) || "");
}

/** recordSave(type, record, previous, opts) for one site and request */
function recordSaveFor(site, req) {
  const user = siteUser(req);
  return (type, record, previous, opts = {}) =>
    pluginSystem.recordSave(site, type, record, previous, { ...opts, user });
}

/** The hooks around a theme's settings on one site */
function themeSettingsSave(site, req, theme) {
  return pluginSystem.settingsSave(site, "theme-settings", theme, {
    user: siteUser(req),
  });
}

/** The hooks around one system setting, heard by HAXcms-wide plugins */
function systemSettingSave(haxcms, req, key) {
  return pluginSystem.settingsSave(null, "config", key, {
    user: pluginSystem.userRecord(haxcms.getRequestTokenUserName(req)),
  });
}

/** Answer a settings route's error when it is a plugin's refusal, else null */
function answerRefusal(res, error) {
  return error instanceof pluginSystem.PluginRefusal
    ? pluginSystem.refuse(res, error.veto)
    : null;
}

module.exports = {
  recordSaveFor,
  themeSettingsSave,
  systemSettingSave,
  answerRefusal,
};
