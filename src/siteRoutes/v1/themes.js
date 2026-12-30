const { HAXCMS } = require("../../lib/HAXCMS.js");
const themeSettingsForm = require("../../lib/themeSettingsForm.js");
const {
  themeSettingsSave,
  answerRefusal,
} = require("../../lib/plugins/pluginSaves.js");
const { RETRY_AFTER_SECONDS } = require("../../lib/siteWriteLock.js");
const {
  normalizeBoolean,
  discoverThemes,
  readEnabledThemeMap,
  persistDetectedThemeDefaults,
  applyDetectedThemeDefaults,
  isThemeEnabled,
  isThemeHidden,
  isThemeTerrible,
  getThemeScreenshot,
} = require("../../lib/themeSettings.js");
const {
  getApiBasePath,
  getCsvQuery,
  getQueryValue,
  sortRecords,
  paginateRecords,
  projectCollection,
  projectRecord,
  resolveSiteForRequest,
  sendFormattedResponse,
} = require("./siteRouteUtils.js");

function getActiveThemeName(site) {
  if (
    site &&
    site.manifest &&
    site.manifest.metadata &&
    site.manifest.metadata.theme
  ) {
    if (
      typeof site.manifest.metadata.theme.element === "string" &&
      site.manifest.metadata.theme.element.trim() !== ""
    ) {
      return site.manifest.metadata.theme.element.trim();
    }
    if (
      typeof site.manifest.metadata.theme.machineName === "string" &&
      site.manifest.metadata.theme.machineName.trim() !== ""
    ) {
      return site.manifest.metadata.theme.machineName.trim();
    }
    if (
      typeof site.manifest.metadata.theme.name === "string" &&
      site.manifest.metadata.theme.name.trim() !== ""
    ) {
      return site.manifest.metadata.theme.name.trim();
    }
  }
  return "";
}

function shouldIncludeDisabled(req) {
  const includeDisabled = normalizeBoolean(
    getQueryValue(req, "includeDisabled", false),
    false,
  );
  return includeDisabled;
}

function normalizeThemeRecord(theme, enabled, active, apiBasePath) {
  const record = {
    machineName: theme.machineName || "",
    name: theme.name || theme.machineName || "",
    description: theme.description || "",
    enabled: enabled !== false,
    active: active === true,
    hidden: !enabled,
    screenshot: getThemeScreenshot(theme),
    path: theme.path || "",
    element: theme.element || theme.machineName || "",
    links: {
      self: `${apiBasePath}/v1/themes/${encodeURIComponent(theme.machineName || "")}`,
    },
  };
  if (
    Array.isArray(theme.supportedPalettes) &&
    theme.supportedPalettes.length > 0
  ) {
    record.supportedPalettes = theme.supportedPalettes;
  }
  // what the theme is for, so the theme browser in site settings can search
  // and filter it the way the workbench does (themes.json docblock tags)
  Object.assign(record, themeBrowsingFields(theme));
  return record;
}

/**
 * The browsing fields theme discovery keeps from themes.json: sort priority,
 * the terrible / legacy flags, and use case (category), layout, design
 * system, inspired by and whether the theme takes another design system.
 * A field the theme does not set is null (false for the flags), so every
 * record has the same keys. haxcms-php HAXCMSThemeSettingsService::themeBrowsingFields
 * answers the same.
 */
function themeBrowsingFields(theme = {}) {
  const text = (value) =>
    typeof value === "string" && value.trim() !== "" ? value.trim() : null;
  // a number, or a string that is one (PHP is_numeric); anything else is 0
  const priority =
    typeof theme.priority === "number" ||
    (typeof theme.priority === "string" && theme.priority.trim() !== "")
      ? Number(theme.priority)
      : 0;
  return {
    priority: Number.isFinite(priority) ? priority : 0,
    terrible: theme.terrible === true,
    legacy:
      theme.legacy === true ||
      theme.deprecated === true ||
      theme.isLegacy === true,
    category: Array.isArray(theme.category)
      ? theme.category
          .filter((item) => typeof item === "string" && item.trim() !== "")
          .map((item) => item.trim())
      : [],
    layout: text(theme.layout),
    designSystem: text(theme.designSystem),
    inspiredBy: text(theme.inspiredBy),
    inspiredByTheme: text(theme.inspiredByTheme),
    acceptsDesignSystems: theme.acceptsDesignSystems === true,
  };
}

async function getThemeRecords(site, req, apiBasePath) {
  const includeDisabled = shouldIncludeDisabled(req);
  const activeThemeName = getActiveThemeName(site).toLowerCase();
  const discovered = await discoverThemes(HAXCMS);
  const detectedNames = discovered.map((item) => item.machineName);
  let enabledThemes = await readEnabledThemeMap(HAXCMS);
  const withDefaults = applyDetectedThemeDefaults(
    HAXCMS,
    enabledThemes,
    detectedNames,
  );
  enabledThemes = withDefaults.enabledThemes;
  if (withDefaults.changed) {
    await persistDetectedThemeDefaults(HAXCMS, enabledThemes);
  }
  const records = [];
  for (let i = 0; i < discovered.length; i++) {
    const theme = discovered[i];
    if (isThemeHidden(theme) || isThemeTerrible(theme)) {
      continue;
    }
    const enabled = isThemeEnabled(HAXCMS, theme.machineName, enabledThemes);
    if (!includeDisabled && !enabled) {
      continue;
    }
    const active =
      String(theme.machineName || "").toLowerCase() === activeThemeName;
    records.push(normalizeThemeRecord(theme, enabled, active, apiBasePath));
  }
  return records;
}

async function listThemes(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest) {
    return res.status(404).json({
      status: 404,
      data: {
        message: "Unable to resolve site context for /x/api/v1/themes",
      },
    });
  }
  const apiBasePath = getApiBasePath(req);
  const fields = getCsvQuery(req, "fields");
  let records = await getThemeRecords(site, req, apiBasePath);
  records = sortRecords(records, getQueryValue(req, "sort", ""), "machineName");
  const paged = paginateRecords(records, req, 50, 500);
  const outputRecords = projectCollection(paged.records, fields);
  return sendFormattedResponse(
    req,
    res,
    {
      count: outputRecords.length,
      total: paged.page.total,
      page: paged.page,
      themes: outputRecords,
      links: {
        self: `${apiBasePath}/v1/themes`,
      },
    },
    {
      allowedFormats: ["json"],
      defaultFormat: "json",
    },
  );
}

async function themeDetail(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest) {
    return res.status(404).json({
      status: 404,
      data: {
        message:
          "Unable to resolve site context for /x/api/v1/themes/:themeName",
      },
    });
  }
  const themeName =
    req && req.params && req.params.themeName
      ? String(req.params.themeName).trim()
      : "";
  if (themeName.trim() === "") {
    return res.status(404).json({
      status: 404,
      data: {
        message: "Theme not found",
      },
    });
  }
  const apiBasePath = getApiBasePath(req);
  const fields = getCsvQuery(req, "fields");
  const records = await getThemeRecords(site, req, apiBasePath);
  const target = records.find(
    // trimmed and case-insensitive, as haxcms-php matches theme names
    (record) =>
      String(record.machineName || "").toLowerCase() ===
      themeName.toLowerCase(),
  );
  if (!target) {
    return res.status(404).json({
      status: 404,
      data: {
        message: `Theme "${themeName}" not found`,
      },
    });
  }
  const outputRecord = projectRecord(target, fields);
  return sendFormattedResponse(req, res, outputRecord, {
    allowedFormats: ["json"],
    defaultFormat: "json",
  });
}

async function activeTheme(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest) {
    return res.status(404).json({
      status: 404,
      data: {
        message: "Unable to resolve site context for /x/api/v1/themes/active",
      },
    });
  }
  const apiBasePath = getApiBasePath(req);
  const fields = getCsvQuery(req, "fields");
  const records = await getThemeRecords(site, req, apiBasePath);
  const target = records.find((record) => record.active);
  if (!target) {
    return res.status(404).json({
      status: 404,
      data: {
        message: "Active theme not found",
      },
    });
  }
  const outputRecord = projectRecord(target, fields);
  return sendFormattedResponse(req, res, outputRecord, {
    allowedFormats: ["json"],
    defaultFormat: "json",
  });
}

// /x/api/v1/themes/{themeName}/settings (haxtheweb/issues#3467): the theme's
// settings form and this site's values for it, kept at
// _config/themes/<element>.json. Anyone may read them (they are published
// with the site); saving is authenticated-site at the route gate
// (site-spec.yaml). Spec: json-outline-schema ENTITIES.md, Theme settings.
async function themeSettingsRequest(req, res, saving) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    return res.status(404).json({
      status: 404,
      data: {
        message:
          "Unable to resolve site context for /x/api/v1/themes/:themeName/settings",
      },
    });
  }
  const themeName =
    req && req.params && typeof req.params.themeName === "string"
      ? req.params.themeName.trim()
      : "";
  const form = themeSettingsForm.loadForm(HAXCMS, site, themeName);
  if (!form) {
    // a theme this site can use that has no settings form has nothing to
    // set: reading it answers an empty form, so a site on such a theme does
    // not log a 404 on every load. An unknown theme is not found, and
    // nothing can be saved for a theme without a form.
    if (!saving && themeSettingsForm.isKnownTheme(HAXCMS, site, themeName)) {
      return res
        .status(200)
        .json({ status: 200, data: themeSettingsForm.emptyView(themeName) });
    }
    return res.status(404).json({
      status: 404,
      data: { message: `Theme "${themeName}" not found` },
    });
  }
  const storage = themeSettingsForm.storageFor(site, {
    systemDirectory: HAXCMS.configDirectory,
  });
  try {
    const body =
      req && req.body && typeof req.body === "object" ? req.body : {};
    const data = saving
      ? await themeSettingsForm.save(
          storage,
          form,
          body.values,
          themeSettingsSave(site, req, form.element),
        )
      : await themeSettingsForm.readView(storage, form);
    return res.status(200).json({ status: 200, data });
  } catch (e) {
    const refused = answerRefusal(res, e);
    if (refused) {
      return refused;
    }
    if (e && e.name === "ConfigStorageError") {
      return res.status(e.status).json({
        status: e.status,
        data: { message: e.message, reason: e.code },
      });
    }
    if (e && e.code === "site-locked") {
      res.set("Retry-After", String(RETRY_AFTER_SECONDS));
      return res.status(503).json({
        status: 503,
        data: { message: e.message, reason: e.code },
      });
    }
    throw e;
  }
}

async function themeSettings(req, res) {
  return themeSettingsRequest(req, res, false);
}

async function saveThemeSettings(req, res) {
  return themeSettingsRequest(req, res, true);
}

module.exports = {
  listThemes,
  themeDetail,
  activeTheme,
  themeSettings,
  saveThemeSettings,
  themeBrowsingFields,
};
