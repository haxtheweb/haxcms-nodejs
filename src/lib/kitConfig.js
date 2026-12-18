"use strict";

// Kits carry site config (haxtheweb/issues#3465 Phase 4): a skeleton's
// build.config holds the site-scope region and template records and the
// active theme's settings document. Spec and conformance cases (KIT-*):
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#kits-carry-site-config
// Kept identical in haxcms-php (KitConfig.php).
//
// Invariants:
// - only site-scope records go into a Kit: a person's own templates (user
//   scope), lineage and every private scope stay behind;
// - a site made from a Kit gets the records through their jos.index storage
//   and the theme settings through the theme's settings form, so everything
//   is checked and sanitized exactly as a save through the routes would be;
// - config is only ever read from a Kit the backend resolved itself, never
//   from the request (createSite);
// - a refused record or document is skipped and reported; the site is
//   still made.

const EntityRegistry = require("./EntityRegistry.js");
const JosIndexStorage = require("./JosIndexStorage.js");
const themeSettingsForm = require("./themeSettingsForm.js");

const TYPES = [
  ["regions", "region"],
  ["templates", "template"],
];
const MAX_RECORDS = 500;
const PAGE_VISIBILITIES = ["page", "pageAndChildren"];

const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function storageOf(site, type, context) {
  const definition = new EntityRegistry(site).getDefinition(type);
  return new JosIndexStorage(definition, Object.assign({ site }, context));
}

function activeThemeOf(site) {
  const theme =
    site && site.manifest && site.manifest.metadata
      ? site.manifest.metadata.theme
      : null;
  return isObject(theme) && typeof theme.element === "string"
    ? theme.element
    : "";
}

/**
 * What saving a site as a Kit carries in build.config, or null
 * @param {object} site { siteDirectory, manifest }
 * @param {object} context { systemDirectory, lockTimeoutMs }
 */
function collectKitConfig(site, context = {}) {
  const config = {};
  for (const [key, type] of TYPES) {
    const storage = storageOf(site, type, context);
    const records = storage
      .readIndex("site")
      .map((item) => storage.get(item.id, { scope: "site" }))
      .filter((record) => record)
      .map((record) => ({
        id: record.id,
        title: record.title,
        order: record.order,
        metadata: record.metadata,
        content: record.content,
      }));
    if (records.length > 0) {
      config[key] = records;
    }
  }
  const element = activeThemeOf(site);
  if (element) {
    try {
      const doc = themeSettingsForm.storageFor(site, context).read(element);
      if (isObject(doc) && isObject(doc.values)) {
        config.themeSettings = { [element]: { values: doc.values } };
      }
    } catch {
      // a theme name storage does not take has no document
    }
  }
  return Object.keys(config).length > 0 ? config : null;
}

// A site zip carries its own theme's settings form as a site file and says
// which file it is (themeSettings.<element>.form). Once createSite has
// written that file, the new site's theme names it, so the values are saved
// through the form and the form is there to change them. Only for the
// site's own theme: a registry theme's form comes from its registry entry.
async function nameOwnThemeForm(site, element, haxcms, doc) {
  const theme = site.manifest.metadata.theme;
  const themes = haxcms && haxcms.getThemes ? haxcms.getThemes() || {} : {};
  if (
    !isObject(doc) ||
    typeof doc.form !== "string" ||
    isObject(themes[element]) ||
    !isObject(theme) ||
    typeof theme.path !== "string" ||
    theme.path.startsWith("@") ||
    (typeof theme.settings === "string" && theme.settings !== "")
  ) {
    return;
  }
  const where = themeSettingsForm.formLocation(
    null,
    Object.assign({}, theme, { settings: doc.form }),
  );
  if (!where || !where.file.startsWith("custom/")) {
    return;
  }
  theme.settings = where.file;
  if (!themeSettingsForm.loadForm(haxcms, site, element)) {
    // the file did not land (refused, or the zip did not have it)
    delete theme.settings;
    return;
  }
  await site.manifest.save(false);
}

/**
 * Save a Kit's build.config into a new site; resolves with the warnings for
 * what was skipped
 * @param {object} site the new site ({ siteDirectory, manifest, ... })
 * @param {object} config the Kit's build.config
 * @param {object} context { systemDirectory, lockTimeoutMs, haxcms }
 *   haxcms: what loads the theme's settings form (getThemes)
 */
async function applyKitConfig(site, config, context = {}) {
  const warnings = [];
  if (!isObject(config)) {
    return warnings;
  }
  const storageContext = {
    systemDirectory: context.systemDirectory,
    lockTimeoutMs: context.lockTimeoutMs,
  };
  const items =
    site && site.manifest && Array.isArray(site.manifest.items)
      ? site.manifest.items
      : [];
  const pages = new Set(items.map((item) => item && item.id));
  for (const [key, type] of TYPES) {
    const records = Array.isArray(config[key]) ? config[key] : [];
    if (records.length === 0) {
      continue;
    }
    const storage = storageOf(site, type, storageContext);
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      const id =
        isObject(record) && typeof record.id === "string" ? record.id : "";
      if (i >= MAX_RECORDS) {
        warnings.push({ type, id, reason: "too-many" });
        continue;
      }
      if (
        type === "region" &&
        isObject(record) &&
        isObject(record.metadata) &&
        PAGE_VISIBILITIES.includes(record.metadata.visibility) &&
        !pages.has(record.metadata.page)
      ) {
        warnings.push({ type, id, reason: "page-not-in-site" });
        continue;
      }
      try {
        if (!isObject(record) || !id) {
          throw Object.assign(new Error("not a record"), {
            code: "invalid-document",
          });
        }
        await storage.put(
          {
            id,
            title: record.title,
            order: record.order,
            metadata: record.metadata,
            content: record.content,
          },
          { scope: "site" },
        );
      } catch (e) {
        if (!e || typeof e.code !== "string" || e.code === "site-locked") {
          throw e;
        }
        warnings.push({ type, id, reason: e.code });
      }
    }
  }
  const element = activeThemeOf(site);
  const settings = isObject(config.themeSettings) ? config.themeSettings : {};
  if (element && Object.prototype.hasOwnProperty.call(settings, element)) {
    const doc = settings[element];
    await nameOwnThemeForm(site, element, context.haxcms, doc);
    const form = themeSettingsForm.loadForm(context.haxcms, site, element);
    if (!form) {
      warnings.push({ type: "themeSettings", id: element, reason: "no-form" });
    } else {
      try {
        await themeSettingsForm.save(
          themeSettingsForm.storageFor(site, storageContext),
          form,
          isObject(doc) ? doc.values : null,
        );
      } catch (e) {
        if (!e || e.name !== "ConfigStorageError") {
          throw e;
        }
        warnings.push({ type: "themeSettings", id: element, reason: e.code });
      }
    }
  }
  return warnings;
}

module.exports = { collectKitConfig, applyKitConfig, MAX_RECORDS };
