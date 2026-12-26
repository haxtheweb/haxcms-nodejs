const { HAXCMS } = require("../../../lib/HAXCMS.js");
const pluginSystem = require("../../../lib/plugins/pluginSystem.js");
const { stripTags } = require("../../../lib/phpStrings.js");
const {
  sanitizeURLValue,
  sanitizeSettingText,
  sanitizeURLChars,
} = require("../../../lib/sanitizeContent.js");
const {
  rebuildAlternateFormatsLogged,
} = require("../../../lib/rebuildAlternateFormatsLogged.js");
const {
  platformAllows,
  featureDisabledResponse,
} = require("../../../lib/platformFeatures.js");
const {
  getRequestHeaderValue,
  isPlainObject,
  hasOnlyAllowedKeys,
  loadRequestSite,
} = require("../siteRouteUtils.js");

const ALLOWED_TOP_LEVEL_KEYS = new Set(["site", "manifest"]);
const ALLOWED_SITE_KEYS = new Set(["name"]);
const ALLOWED_MANIFEST_KEYS = new Set(["theme"]);
// The old page-per-region fields. Regions are region records now
// (haxtheweb/issues#3408), written through the entity routes and edited
// where they show; metadata.theme.regions is not written here. An older
// client still sends these: they are accepted, so the rest of its save
// goes through, and ignored, so no new page-based regions appear (they
// would be moved to records, and their pages hidden, on the next write).
const RETIRED_REGION_FIELDS = [
  "manifest-metadata-theme-regions-header",
  "manifest-metadata-theme-regions-sidebarFirst",
  "manifest-metadata-theme-regions-sidebarSecond",
  "manifest-metadata-theme-regions-contentTop",
  "manifest-metadata-theme-regions-contentBottom",
  "manifest-metadata-theme-regions-footerPrimary",
  "manifest-metadata-theme-regions-footerSecondary",
];
const ALLOWED_THEME_KEYS = new Set([
  "manifest-metadata-theme-element",
  "manifest-metadata-theme-variables-image",
  "manifest-metadata-theme-variables-imageAlt",
  "manifest-metadata-theme-variables-imageLink",
  "manifest-metadata-theme-variables-cssVariable",
  "manifest-metadata-theme-variables-palette",
  "manifest-metadata-theme-variables-icon",
  "manifest-metadata-theme-designSystem",
  ...RETIRED_REGION_FIELDS,
]);

/**
 * The site's design system (metadata.theme.designSystem): a lowercase name
 * such as "carbon". "" and "ddd" mean DDD, which is stored as no value.
 * The front end only ever imports a system its own registry lists, so the
 * name is stored as given once it passes this shape check.
 * @returns {string|null} "" for DDD, the name, or null when invalid
 */
function normalizeDesignSystem(value) {
  if (value === null) {
    return "";
  }
  if (typeof value !== "string") {
    return null;
  }
  const name = value.trim().toLowerCase();
  if (name === "" || name === "ddd") {
    return "";
  }
  if (name.length > 64 || !/^[a-z0-9-]+$/.test(name)) {
    return null;
  }
  return name;
}

function normalizeCssVariable(value) {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = sanitizeSettingText(value)
    .replace("--simple-colors-default-theme-", "")
    .replace(/-7$/g, "")
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9-]+$/.test(normalized)) {
    return null;
  }
  return normalized;
}

/**
 * @OA\Post(
 *    path="/saveAppearanceSettings",
 *    tags={"cms","authenticated"},
 *    @OA\Parameter(
 *         name="site_token",
 *         description="Site-specific validation token",
 *         in="query",
 *         required=true,
 *         @OA\Schema(type="string")
 *    ),
 *    @OA\Response(
 *        response="200",
 *        description="Save appearance settings into site.json manifest metadata.theme"
 *   )
 * )
 */
async function saveAppearanceSettings(req, res) {
  const siteNameForToken = req.body && req.body.site ? req.body.site.name : "";
  const siteToken = getRequestHeaderValue(req, "x-haxcms-site-token");
  // Security: use the per-request authenticated identity resolved by
  // validateSiteApiRouteAccess rather than a process-global username so a
  // token minted for one authenticated user cannot validate under another.
  const activeUserName =
    req.haxcmsSiteApiAuth && req.haxcmsSiteApiAuth.userName
      ? req.haxcmsSiteApiAuth.userName
      : "";
  if (
    !(
      siteToken &&
      activeUserName &&
      HAXCMS.validateRequestToken(
        siteToken,
        activeUserName + ":" + siteNameForToken,
      )
    )
  ) {
    res
      .status(403)
      .json({ status: 403, data: { message: "invalid site token" } });
    return;
  }

  if (!hasOnlyAllowedKeys(req.body, ALLOWED_TOP_LEVEL_KEYS)) {
    res.status(400).json({ status: 400, data: { message: "Invalid request" } });
    return;
  }
  // Same order and messages as haxcms-php saveAppearanceSettings: the site,
  // then whether theme settings are allowed, then the payload.
  if (
    !req.body.site ||
    typeof req.body.site.name !== "string" ||
    req.body.site.name.trim() === ""
  ) {
    res
      .status(400)
      .json({ status: 400, data: { message: "invalid site payload" } });
    return;
  }
  const site = await loadRequestSite(req, req.body.site.name);
  if (!site || !site.manifest) {
    res.status(400).json({ status: 400, data: { message: "invalid site" } });
    return;
  }
  if (!platformAllows(site, "themeManifest")) {
    return featureDisabledResponse(
      res,
      "Theme settings are disabled for this site",
    );
  }
  if (!hasOnlyAllowedKeys(req.body.site, ALLOWED_SITE_KEYS)) {
    res
      .status(400)
      .json({ status: 400, data: { message: "invalid site payload" } });
    return;
  }
  if (!hasOnlyAllowedKeys(req.body.manifest, ALLOWED_MANIFEST_KEYS)) {
    res
      .status(400)
      .json({ status: 400, data: { message: "invalid manifest payload" } });
    return;
  }
  if (!hasOnlyAllowedKeys(req.body.manifest.theme, ALLOWED_THEME_KEYS)) {
    res
      .status(400)
      .json({ status: 400, data: { message: "invalid appearance payload" } });
    return;
  }

  const themePayload = req.body.manifest.theme;
  if (!site.manifest.metadata || !isPlainObject(site.manifest.metadata)) {
    site.manifest.metadata = {};
  }
  if (
    !site.manifest.metadata.site ||
    !isPlainObject(site.manifest.metadata.site)
  ) {
    site.manifest.metadata.site = {};
  }
  if (
    !site.manifest.metadata.theme ||
    !isPlainObject(site.manifest.metadata.theme)
  ) {
    site.manifest.metadata.theme = {};
  }
  // a Kit can keep its palette (platform feature "palette" off): the save
  // keeps the palette as it is, a theme change included
  const platform = site.manifest.metadata.platform;
  const paletteLocked =
    isPlainObject(platform) &&
    isPlainObject(platform.features) &&
    platform.features.palette === false;
  const lockedPalette =
    isPlainObject(site.manifest.metadata.theme.variables) &&
    typeof site.manifest.metadata.theme.variables.palette === "string"
      ? site.manifest.metadata.theme.variables.palette
      : null;

  if (
    Object.prototype.hasOwnProperty.call(
      themePayload,
      "manifest-metadata-theme-element",
    )
  ) {
    const themeElementValue = themePayload["manifest-metadata-theme-element"];
    if (typeof themeElementValue !== "string") {
      res
        .status(400)
        .json({ status: 400, data: { message: "invalid theme element" } });
      return;
    }
    const themeElement = sanitizeSettingText(themeElementValue).trim();
    const themes = await HAXCMS.getThemes();
    // the site's own theme (custom/, not in the registry) is valid as long
    // as it stays the theme: saving the rest of Appearance keeps it as it is
    const keepsOwnTheme =
      themeElement !== "" &&
      site.manifest.metadata.theme.element === themeElement &&
      (!themes || typeof themes[themeElement] === "undefined");
    if (!keepsOwnTheme) {
      if (
        !themeElement ||
        !themes ||
        typeof themes[themeElement] === "undefined"
      ) {
        res
          .status(400)
          .json({ status: 400, data: { message: "invalid theme element" } });
        return;
      }
      // the design system is the site's choice, not the theme's: keep it
      // when the theme changes
      const designSystem = site.manifest.metadata.theme.designSystem;
      // a copy: the site's theme is edited below and must never change the
      // shared HAXCMS.config.themes entry (later sites would inherit regions)
      site.manifest.metadata.theme = JSON.parse(
        JSON.stringify(themes[themeElement]),
      );
      if (typeof designSystem === "string" && designSystem !== "") {
        site.manifest.metadata.theme.designSystem = designSystem;
      }
    }
  }

  if (
    Object.prototype.hasOwnProperty.call(
      themePayload,
      "manifest-metadata-theme-designSystem",
    )
  ) {
    const designSystem = normalizeDesignSystem(
      themePayload["manifest-metadata-theme-designSystem"],
    );
    if (designSystem === null) {
      res.status(400).json({
        status: 400,
        data: { message: "invalid design system value" },
      });
      return;
    }
    if (designSystem === "") {
      delete site.manifest.metadata.theme.designSystem;
    } else {
      site.manifest.metadata.theme.designSystem = designSystem;
    }
  }

  if (
    !site.manifest.metadata.theme.variables ||
    !isPlainObject(site.manifest.metadata.theme.variables)
  ) {
    site.manifest.metadata.theme.variables = {};
  }
  if (
    Object.prototype.hasOwnProperty.call(
      themePayload,
      "manifest-metadata-theme-variables-image",
    )
  ) {
    const imageValue = themePayload["manifest-metadata-theme-variables-image"];
    if (imageValue !== null && typeof imageValue !== "string") {
      res
        .status(400)
        .json({ status: 400, data: { message: "invalid image value" } });
      return;
    }
    site.manifest.metadata.theme.variables.image = sanitizeURLValue(
      sanitizeURLChars(imageValue),
      "",
    );
  }
  if (
    Object.prototype.hasOwnProperty.call(
      themePayload,
      "manifest-metadata-theme-variables-imageAlt",
    )
  ) {
    const imageAltValue =
      themePayload["manifest-metadata-theme-variables-imageAlt"];
    if (imageAltValue !== null && typeof imageAltValue !== "string") {
      res
        .status(400)
        .json({ status: 400, data: { message: "invalid imageAlt value" } });
      return;
    }
    // plain text, not entity-encoded: themes escape it when they draw it, so
    // an encoded & would be read out as "&amp;"
    site.manifest.metadata.theme.variables.imageAlt =
      stripTags(imageAltValue).trim();
  }
  if (
    Object.prototype.hasOwnProperty.call(
      themePayload,
      "manifest-metadata-theme-variables-imageLink",
    )
  ) {
    const imageLinkValue =
      themePayload["manifest-metadata-theme-variables-imageLink"];
    if (imageLinkValue !== null && typeof imageLinkValue !== "string") {
      res
        .status(400)
        .json({ status: 400, data: { message: "invalid imageLink value" } });
      return;
    }
    site.manifest.metadata.theme.variables.imageLink = sanitizeURLValue(
      sanitizeURLChars(imageLinkValue),
      "",
    );
  }
  if (
    Object.prototype.hasOwnProperty.call(
      themePayload,
      "manifest-metadata-theme-variables-cssVariable",
    )
  ) {
    const cssVariableValue =
      themePayload["manifest-metadata-theme-variables-cssVariable"];
    if (
      cssVariableValue === null ||
      (typeof cssVariableValue === "string" && cssVariableValue.trim() === "")
    ) {
      delete site.manifest.metadata.theme.variables.cssVariable;
    } else {
      const cssVariable = normalizeCssVariable(cssVariableValue);
      if (!cssVariable) {
        res.status(400).json({
          status: 400,
          data: { message: "invalid cssVariable value" },
        });
        return;
      }
      site.manifest.metadata.theme.variables.cssVariable =
        "--simple-colors-default-theme-" + cssVariable + "-7";
    }
  }
  if (
    Object.prototype.hasOwnProperty.call(
      themePayload,
      "manifest-metadata-theme-variables-palette",
    )
  ) {
    const paletteValue =
      themePayload["manifest-metadata-theme-variables-palette"];
    if (paletteValue !== null && typeof paletteValue !== "string") {
      res
        .status(400)
        .json({ status: 400, data: { message: "invalid palette value" } });
      return;
    }
    let palette = sanitizeSettingText(paletteValue);
    if (typeof palette === "string") {
      palette = palette.trim().toLowerCase();
      if (palette === "") {
        delete site.manifest.metadata.theme.variables.palette;
      } else if (/^[a-z0-9-]+$/.test(palette)) {
        site.manifest.metadata.theme.variables.palette = palette;
      } else {
        res
          .status(400)
          .json({ status: 400, data: { message: "invalid palette value" } });
        return;
      }
    } else if (palette === null) {
      delete site.manifest.metadata.theme.variables.palette;
    } else {
      res
        .status(400)
        .json({ status: 400, data: { message: "invalid palette value" } });
      return;
    }
  }
  if (
    Object.prototype.hasOwnProperty.call(
      themePayload,
      "manifest-metadata-theme-variables-icon",
    )
  ) {
    const iconValue = themePayload["manifest-metadata-theme-variables-icon"];
    if (iconValue !== null && typeof iconValue !== "string") {
      res
        .status(400)
        .json({ status: 400, data: { message: "invalid icon value" } });
      return;
    }
    site.manifest.metadata.theme.variables.icon =
      sanitizeSettingText(iconValue);
  }

  if (paletteLocked) {
    if (lockedPalette === null) {
      delete site.manifest.metadata.theme.variables.palette;
    } else {
      site.manifest.metadata.theme.variables.palette = lockedPalette;
    }
  }

  site.manifest.metadata.site.updated = Math.floor(Date.now() / 1000);
  // DRAFT plugin platform: this screen writes site.json, so it is a manifest save (manifest.before.save, and
  // theme.before.change when the theme changed). A veto refuses it before anything is written.
  const pluginSave = await pluginSystem.siteSave(site, {
    stored: () => HAXCMS.loadSite(site.manifest.metadata.site.name),
    user: pluginSystem.userRecord(activeUserName),
  });
  if (pluginSave.veto) {
    return res.status(pluginSave.veto.status || 409).json({
      status: pluginSave.veto.status || 409,
      data: {
        message: pluginSave.veto.message,
        plugin: pluginSave.veto.plugin,
      },
    });
  }
  await site.manifest.save(false);
  await pluginSave.after();
  await site.gitCommit("Appearance settings updated");
  await site.rebuildManagedFiles();
  await rebuildAlternateFormatsLogged(site, "saveAppearanceSettings");
  await site.gitCommit("Managed files updated");

  res.send({
    status: 200,
    data: {
      saved: true,
      appearance: {
        theme: true,
      },
    },
  });
}

saveAppearanceSettings.normalizeCssVariable = normalizeCssVariable;
saveAppearanceSettings.normalizeDesignSystem = normalizeDesignSystem;
module.exports = saveAppearanceSettings;
