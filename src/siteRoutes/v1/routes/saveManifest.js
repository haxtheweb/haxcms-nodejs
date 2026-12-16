const { HAXCMS } = require("../../../lib/HAXCMS.js");
// DRAFT plugin platform: manifest.before.save / manifest.after.save around the site.json write
const pluginSystem = require("../../../lib/plugins/pluginSystem.js");
const saveAppearanceSettings = require("./saveAppearanceSettings.js");
const fs = require("fs-extra");
const {
  sanitizeURLValue,
  sanitizeSettingText,
  sanitizeURLChars,
  sanitizeEmailChars,
  settingBoolean,
} = require("../../../lib/sanitizeContent.js");
const { stripTags } = require("../../../lib/phpStrings.js");
const { isUnsafeRelativePath } = require("../../../lib/pathConfinement.js");
const {
  rebuildAlternateFormatsLogged,
} = require("../../../lib/rebuildAlternateFormatsLogged.js");
const {
  getRequestHeaderValue,
  ensureSiteMetadataContainers,
  assertSiteFeature,
  loadRequestSite,
} = require("../siteRouteUtils.js");
/**
 * @OA\Post(
 *    path="/saveManifest",
 *    tags={"cms","authenticated"},
 *    @OA\Parameter(
 *         name="jwt",
 *         description="JSON Web token, obtain by using  /login",
 *         in="query",
 *         required=true,
 *         @OA\Schema(type="string")
 *    ),
 *    @OA\Response(
 *        response="200",
 *        description="Save the manifest of the site"
 *   )
 * )
 */
async function saveManifest(req, res) {
  const siteToken = getRequestHeaderValue(req, "x-haxcms-site-token");
  // Security: use the per-request authenticated identity resolved by
  // validateSiteApiRouteAccess rather than a process-global username so a
  // token minted for one authenticated user cannot validate under another.
  const activeUserName =
    req.haxcmsSiteApiAuth && req.haxcmsSiteApiAuth.userName
      ? req.haxcmsSiteApiAuth.userName
      : "";
  if (
    siteToken &&
    req.body &&
    req.body.site &&
    req.body.site.name &&
    activeUserName &&
    HAXCMS.validateRequestToken(
      siteToken,
      activeUserName + ":" + req.body.site.name,
    )
  ) {
    // load the site from name
    let site = await loadRequestSite(req, req.body["site"]["name"]);
    if (
      !assertSiteFeature(
        site,
        res,
        "siteManifest",
        "Manifest editing is disabled for this site",
      )
    ) {
      return;
    }
    // standard form submit
    // @todo
    // make the form point to a form submission endpoint with appropriate name
    // add a hidden field to the output that always has the haxcms_form_id as well
    // as a dynamically generated Request token relative to the name of the
    // form
    // pull the form schema for the form itself internally
    // ensure ONLY the things that appear in that schema get set
    // if something DID NOT COME ACROSS, don't unset it, only set what shows up
    // if something DID COME ACROSS WE DIDN'T SET, kill the transaction (xss)

    // - snag the form
    // @todo see if we can dynamically save the valus in the same format we loaded
    // the original form in. This would involve removing the vast majority of
    // what's below
    /*if (HAXCMS.validateRequestToken(null, 'form')) {
        let context = {
          'site' : [],
          'node' : [],
        };
        if ((req.body['site'])) {
          context['site'] = req.body['site'];
        }
        if ((req.body['node'])) {
          context['node'] = req.body['node'];
        }
        form = HAXCMS.loadForm(req.body['haxcms_form_id'], context);
      }*/
    const isScopedDetailsPayload = isScopedDetailsManifestPayload(req.body);
    if (
      isScopedDetailsPayload ||
      HAXCMS.validateRequestToken(
        req.body["haxcms_form_token"],
        req.body["haxcms_form_id"],
      )
    ) {
      // preserve platform settings regardless of what the client sends
      // (platform settings are saved via savePlatformSettings)
      const existingPlatform =
        site.manifest && site.manifest.metadata
          ? site.manifest.metadata.platform
          : null;
      if (isScopedDetailsPayload) {
        // the HAX network bar setting is refused, before anything is
        // written, on a deployment that hasn't turned it on
        if (
          typeof scopedNetworkBarValue(req.body) !== "undefined" &&
          !HAXCMS.networkBarAllowed()
        ) {
          return res.status(403).json({
            status: 403,
            // the deployment's config.json networkBar.enabled is off
            data: {
              message: "The HAX network bar setting is disabled for this site",
            },
          });
        }
        await saveScopedDetailsPayload(site, req.body);
      } else {
        // PHP strip_tags, as haxcms-php does
        site.manifest.title = stripTags(
          req.body["manifest"]["site"]["manifest-title"],
        );
        site.manifest.description = stripTags(
          req.body["manifest"]["site"]["manifest-description"],
        );
        // the running HAXcms version is never written to site.json: the file is
        // public and the version must not be shown to unauthenticated users.
        // Scrub values older saves left behind.
        stripPublicVersion(site.manifest);
        site.manifest.metadata.site.domain = sanitizeURLChars(
          req.body["manifest"]["site"]["manifest-metadata-site-domain"],
        );
        site.manifest.metadata.site.domain = sanitizeURLValue(
          site.manifest.metadata.site.domain,
          "",
        );
        const submittedLogo = sanitizeURLValue(
          sanitizeURLChars(
            req.body["manifest"]["site"]["manifest-metadata-site-logo"],
          ),
          "",
        );
        // Security: logo is a site-relative path that is later read and
        // resized from disk; refuse traversal / absolute paths
        if (submittedLogo && isUnsafeRelativePath(submittedLogo)) {
          res
            .status(400)
            .json({ status: 400, data: { message: "Invalid logo path" } });
          return;
        }
        site.manifest.metadata.site.logo = submittedLogo;
        site.manifest.metadata.site.tags = sanitizeSettingText(
          req.body["manifest"]["site"]["manifest-metadata-site-tags"],
        );
        if (!site.manifest.metadata.site.static) {
          site.manifest.metadata.site.static = {};
        }
        if (!site.manifest.metadata.site.settings) {
          site.manifest.metadata.site.settings = {};
        }
        if (
          typeof req.body["manifest"]["site"]["manifest-domain"] !== "undefined"
        ) {
          let domain = sanitizeURLChars(
            req.body["manifest"]["site"]["manifest-domain"],
          );
          domain = sanitizeURLValue(domain, "");
          // support updating the domain CNAME value
          if (site.manifest.metadata.site.domain != domain) {
            site.manifest.metadata.site.domain = domain;
            fs.writeFileSync(site.siteDirectory + "/CNAME", domain);
          }
        }
        let hThemes = await HAXCMS.getThemes();
        // the design system is the site's choice, not the theme's: keep it
        // when the theme changes
        const keptDesignSystem =
          site.manifest.metadata.theme &&
          typeof site.manifest.metadata.theme.designSystem === "string"
            ? site.manifest.metadata.theme.designSystem
            : "";
        // look for a match so we can set the correct data
        for (var key in hThemes) {
          let theme = hThemes[key];
          if (
            sanitizeSettingText(
              req.body["manifest"]["theme"]["manifest-metadata-theme-element"],
            ) == key
          ) {
            // a copy: the site's theme is edited below and must never
            // change the shared HAXCMS.config.themes entry (later sites
            // would inherit those edits, e.g. regions)
            site.manifest.metadata.theme = JSON.parse(JSON.stringify(theme));
          }
        }
        if (keptDesignSystem) {
          site.manifest.metadata.theme.designSystem = keptDesignSystem;
        }
        if (
          typeof req.body["manifest"]["theme"][
            "manifest-metadata-theme-designSystem"
          ] !== "undefined"
        ) {
          // same rule as saveAppearanceSettings: "" or "ddd" is DDD (no
          // value); anything else must be a lowercase name
          const designSystem = saveAppearanceSettings.normalizeDesignSystem(
            req.body["manifest"]["theme"][
              "manifest-metadata-theme-designSystem"
            ],
          );
          if (designSystem === "") {
            delete site.manifest.metadata.theme.designSystem;
          } else if (designSystem) {
            site.manifest.metadata.theme.designSystem = designSystem;
          }
        }
        if (!site.manifest.metadata.theme.variables) {
          site.manifest.metadata.theme.variables = {};
        }

        if (
          typeof req.body["manifest"]["theme"][
            "manifest-metadata-theme-variables-image"
          ] !== "undefined"
        ) {
          site.manifest.metadata.theme.variables.image = sanitizeURLChars(
            req.body["manifest"]["theme"][
              "manifest-metadata-theme-variables-image"
            ],
          );
          site.manifest.metadata.theme.variables.image = sanitizeURLValue(
            site.manifest.metadata.theme.variables.image,
            "",
          );
        }
        if (
          typeof req.body["manifest"]["theme"][
            "manifest-metadata-theme-variables-imageAlt"
          ] !== "undefined"
        ) {
          site.manifest.metadata.theme.variables.imageAlt = sanitizeSettingText(
            req.body["manifest"]["theme"][
              "manifest-metadata-theme-variables-imageAlt"
            ],
          );
        }
        if (
          typeof req.body["manifest"]["theme"][
            "manifest-metadata-theme-variables-imageLink"
          ] !== "undefined"
        ) {
          site.manifest.metadata.theme.variables.imageLink = sanitizeURLChars(
            req.body["manifest"]["theme"][
              "manifest-metadata-theme-variables-imageLink"
            ],
          );
          site.manifest.metadata.theme.variables.imageLink = sanitizeURLValue(
            site.manifest.metadata.theme.variables.imageLink,
            "",
          );
        }
        // Regions are region records (haxtheweb/issues#3408), written
        // through the entity routes and edited where they show. The old
        // page-per-region map (metadata.theme.regions) is not written from
        // here: an older client that still sends
        // manifest-metadata-theme-regions-* has them ignored, so no new
        // page-based regions appear (they would be moved to records, and
        // their pages hidden, on the next write). A map already in
        // site.json is left as it is until it moves.
        // hexCode removed: v1 API uses cssVariable exclusively
        site.manifest.metadata.theme.variables.cssVariable =
          "--simple-colors-default-theme-" +
          sanitizeSettingText(
            req.body["manifest"]["theme"][
              "manifest-metadata-theme-variables-cssVariable"
            ],
          ) +
          "-7";
        if (
          typeof req.body["manifest"]["theme"][
            "manifest-metadata-theme-variables-palette"
          ] !== "undefined"
        ) {
          let paletteValue = sanitizeSettingText(
            req.body["manifest"]["theme"][
              "manifest-metadata-theme-variables-palette"
            ],
          );
          if (typeof paletteValue === "string") {
            paletteValue = paletteValue.trim().toLowerCase();
            if (paletteValue === "") {
              delete site.manifest.metadata.theme.variables.palette;
            } else if (/^[a-z0-9-]+$/.test(paletteValue)) {
              site.manifest.metadata.theme.variables.palette = paletteValue;
            }
          }
        }
        site.manifest.metadata.theme.variables.icon = sanitizeSettingText(
          req.body["manifest"]["theme"][
            "manifest-metadata-theme-variables-icon"
          ],
        );
        if (
          typeof req.body["manifest"]["author"]["manifest-license"] !==
          "undefined"
        ) {
          site.manifest.license = sanitizeSettingText(
            req.body["manifest"]["author"]["manifest-license"],
          );
          if (!site.manifest.metadata.author) {
            site.manifest.metadata.author = {};
          }
          site.manifest.metadata.author.image = sanitizeURLChars(
            req.body["manifest"]["author"]["manifest-metadata-author-image"],
          );
          site.manifest.metadata.author.image = sanitizeURLValue(
            site.manifest.metadata.author.image,
            "",
          );
          site.manifest.metadata.author.name = sanitizeSettingText(
            req.body["manifest"]["author"]["manifest-metadata-author-name"],
          );
          site.manifest.metadata.author.email = sanitizeEmailChars(
            req.body["manifest"]["author"]["manifest-metadata-author-email"],
          );
          site.manifest.metadata.author.phone = sanitizeSettingText(
            req.body["manifest"]["author"]["manifest-metadata-author-phone"],
          );
          site.manifest.metadata.author.location = sanitizeSettingText(
            req.body["manifest"]["author"]["manifest-metadata-author-location"],
          );
          site.manifest.metadata.author.website = sanitizeURLChars(
            req.body["manifest"]["author"]["manifest-metadata-author-website"],
          );
          site.manifest.metadata.author.website = sanitizeURLValue(
            site.manifest.metadata.author.website,
            "",
          );
          site.manifest.metadata.author.website2 = sanitizeURLChars(
            req.body["manifest"]["author"]["manifest-metadata-author-website2"],
          );
          site.manifest.metadata.author.website2 = sanitizeURLValue(
            site.manifest.metadata.author.website2,
            "",
          );
          site.manifest.metadata.author.socialLink = sanitizeURLChars(
            req.body["manifest"]["author"][
              "manifest-metadata-author-socialLink"
            ],
          );
          site.manifest.metadata.author.socialLink = sanitizeURLValue(
            site.manifest.metadata.author.socialLink,
            "",
          );
          site.manifest.metadata.author.socialLink2 = sanitizeURLChars(
            req.body["manifest"]["author"][
              "manifest-metadata-author-socialLink2"
            ],
          );
          site.manifest.metadata.author.socialLink2 = sanitizeURLValue(
            site.manifest.metadata.author.socialLink2,
            "",
          );
        }
        if (
          typeof req.body["manifest"]["seo"][
            "manifest-metadata-site-settings-private"
          ] !== "undefined"
        ) {
          site.manifest.metadata.site.settings.private = settingBoolean(
            req.body["manifest"]["seo"][
              "manifest-metadata-site-settings-private"
            ],
          );
        }
        if (
          typeof req.body["manifest"]["seo"][
            "manifest-metadata-site-settings-canonical"
          ] !== "undefined"
        ) {
          site.manifest.metadata.site.settings.canonical = settingBoolean(
            req.body["manifest"]["seo"][
              "manifest-metadata-site-settings-canonical"
            ],
          );
        }
        if (
          typeof req.body["manifest"]["seo"][
            "manifest-metadata-site-settings-lang"
          ] !== "undefined"
        ) {
          site.manifest.metadata.site.settings.lang = sanitizeSettingText(
            req.body["manifest"]["seo"]["manifest-metadata-site-settings-lang"],
          );
        }
        if (
          typeof req.body["manifest"]["seo"][
            "manifest-metadata-site-settings-pathauto"
          ] !== "undefined"
        ) {
          site.manifest.metadata.site.settings.pathauto = settingBoolean(
            req.body["manifest"]["seo"][
              "manifest-metadata-site-settings-pathauto"
            ],
          );
        }
        if (
          typeof req.body["manifest"]["seo"][
            "manifest-metadata-site-settings-publishPagesOn"
          ] !== "undefined"
        ) {
          site.manifest.metadata.site.settings.publishPagesOn = settingBoolean(
            req.body["manifest"]["seo"][
              "manifest-metadata-site-settings-publishPagesOn"
            ],
          );
        }
        if (
          typeof req.body["manifest"]["seo"][
            "manifest-metadata-site-settings-sw"
          ] !== "undefined"
        ) {
          site.manifest.metadata.site.settings.sw = settingBoolean(
            req.body["manifest"]["seo"]["manifest-metadata-site-settings-sw"],
          );
        }
        if (
          typeof req.body["manifest"]["seo"][
            "manifest-metadata-site-settings-forceUpgrade"
          ] !== "undefined"
        ) {
          site.manifest.metadata.site.settings.forceUpgrade = settingBoolean(
            req.body["manifest"]["seo"][
              "manifest-metadata-site-settings-forceUpgrade"
            ],
          );
        }
        if (
          typeof req.body["manifest"]["seo"][
            "manifest-metadata-site-settings-pageCache"
          ] !== "undefined"
        ) {
          site.manifest.metadata.site.settings.pageCache = settingBoolean(
            req.body["manifest"]["seo"][
              "manifest-metadata-site-settings-pageCache"
            ],
          );
        }
        if (
          typeof req.body["manifest"]["seo"][
            "manifest-metadata-site-settings-gaID"
          ] !== "undefined"
        ) {
          site.manifest.metadata.site.settings.gaID = sanitizeSettingText(
            req.body["manifest"]["seo"]["manifest-metadata-site-settings-gaID"],
          );
        }
        // Handle homepage setting - validate it exists in the site outline
        if (
          typeof req.body["manifest"]["site"][
            "manifest-metadata-site-homePageId"
          ] !== "undefined"
        ) {
          let homePageId = sanitizeSettingText(
            req.body["manifest"]["site"]["manifest-metadata-site-homePageId"],
          );
          // Validate that the page exists in the site manifest
          let validPage = false;
          if (homePageId && homePageId !== "" && site.manifest.items) {
            for (let item of site.manifest.items) {
              if (item.id === homePageId) {
                validPage = true;
                break;
              }
            }
          }
          // Only set if valid, otherwise leave as null/unset
          if (validPage) {
            site.manifest.metadata.site.homePageId = homePageId;
          } else {
            // Remove the setting if it was previously set but is now invalid
            delete site.manifest.metadata.site.homePageId;
          }
        }
      }
      // ensure platform exists; do not overwrite existing platform settings
      if (!site.manifest.metadata.platform) {
        site.manifest.metadata.platform = {};
      }
      if (existingPlatform) {
        site.manifest.metadata.platform = existingPlatform;
      }

      site.manifest.metadata.site.updated = Math.floor(Date.now() / 1000);
      // DRAFT plugin platform: plugins see the proposed site record (entity.before.update on site, aliased as
      // manifest.before.save) and may veto; the stored record before this request is ctx.previous
      let pluginSiteRecord = null;
      let pluginSitePrevious = null;
      if (process.env.HAXCMS_PLUGINS !== "off") {
        const stored = await HAXCMS.loadSite(req.body["site"]["name"]);
        pluginSitePrevious = {
          id: stored.manifest.id,
          title: stored.manifest.title,
          description: stored.manifest.description,
          metadata: JSON.parse(JSON.stringify(stored.manifest.metadata || {})),
        };
        const proposed = {
          id: site.manifest.id,
          title: site.manifest.title,
          description: site.manifest.description,
          metadata: JSON.parse(JSON.stringify(site.manifest.metadata || {})),
        };
        const pre = await pluginSystem.before(
          site,
          "site",
          proposed,
          pluginSitePrevious,
        );
        if (pre.veto) {
          return res.status(pre.veto.status || 409).json({
            status: pre.veto.status || 409,
            data: { message: pre.veto.message, plugin: pre.veto.plugin },
          });
        }
        pluginSiteRecord = pre.record;
        if (pluginSiteRecord.metadata && pluginSiteRecord.metadata.plugins) {
          site.manifest.metadata.plugins = pluginSiteRecord.metadata.plugins;
        }
      }
      // don't reorganize the structure
      await site.manifest.save(false);
      await site.gitCommit("Manifest updated");
      if (pluginSiteRecord) {
        await pluginSystem.after(
          site,
          "site",
          pluginSiteRecord,
          pluginSitePrevious,
        );
      }
      // rebuild the files that twig processes
      await site.rebuildManagedFiles();
      await rebuildAlternateFormatsLogged(site, "saveManifest");
      await site.gitCommit("Managed files updated");
      res.json({ status: 200, data: site.manifest });
    } else {
      // a valid site token, but neither a scoped details payload nor a valid
      // form token: the same message as haxcms-php saveManifest
      res
        .status(403)
        .json({ status: 403, data: { message: "invalid request token" } });
    }
  } else {
    res
      .status(403)
      .json({ status: 403, data: { message: "invalid site token" } });
  }
}
function isScopedDetailsManifestPayload(body) {
  if (!body || typeof body !== "object") {
    return false;
  }
  if (!body["manifest"] || typeof body["manifest"] !== "object") {
    return false;
  }
  const manifestSite = body["manifest"]["site"];
  const manifestSeo = body["manifest"]["seo"];
  const hasSitePayload = manifestSite && typeof manifestSite === "object";
  const hasSeoPayload = manifestSeo && typeof manifestSeo === "object";
  const hasDetailsFields =
    typeof body["title"] !== "undefined" ||
    typeof body["homePageId"] !== "undefined" ||
    typeof body["sw"] !== "undefined" ||
    typeof body["forceUpgrade"] !== "undefined" ||
    typeof body["pageCache"] !== "undefined" ||
    typeof body["networkBar"] !== "undefined" ||
    (hasSitePayload &&
      (typeof manifestSite["manifest-title"] !== "undefined" ||
        typeof manifestSite["manifest-metadata-site-homePageId"] !==
          "undefined")) ||
    (hasSeoPayload &&
      (typeof manifestSeo["manifest-metadata-site-settings-sw"] !==
        "undefined" ||
        typeof manifestSeo["manifest-metadata-site-settings-forceUpgrade"] !==
          "undefined" ||
        typeof manifestSeo["manifest-metadata-site-settings-pageCache"] !==
          "undefined" ||
        typeof manifestSeo["manifest-metadata-site-settings-networkBar"] !==
          "undefined"));
  if (!hasDetailsFields) {
    return false;
  }
  return (
    typeof body["haxcms_form_id"] === "undefined" &&
    typeof body["haxcms_form_token"] === "undefined"
  );
}
async function saveScopedDetailsPayload(site, body) {
  ensureSiteMetadataContainers(site);
  const manifestSite =
    body["manifest"] && body["manifest"]["site"]
      ? body["manifest"]["site"]
      : {};
  const manifestSeo =
    body["manifest"] && body["manifest"]["seo"] ? body["manifest"]["seo"] : {};

  let titleValue;
  if (typeof manifestSite["manifest-title"] !== "undefined") {
    titleValue = manifestSite["manifest-title"];
  } else if (typeof body["title"] !== "undefined") {
    titleValue = body["title"];
  }
  if (typeof titleValue !== "undefined") {
    site.manifest.title = stripTags(titleValue);
  }

  let homePageId;
  if (
    typeof manifestSite["manifest-metadata-site-homePageId"] !== "undefined"
  ) {
    homePageId = manifestSite["manifest-metadata-site-homePageId"];
  } else if (typeof body["homePageId"] !== "undefined") {
    homePageId = body["homePageId"];
  }
  if (typeof homePageId !== "undefined") {
    homePageId = sanitizeSettingText(homePageId);
    let validPage = false;
    if (homePageId && homePageId !== "" && site.manifest.items) {
      for (let i = 0; i < site.manifest.items.length; i++) {
        if (site.manifest.items[i].id === homePageId) {
          validPage = true;
          break;
        }
      }
    }
    if (validPage) {
      site.manifest.metadata.site.homePageId = homePageId;
    } else {
      delete site.manifest.metadata.site.homePageId;
    }
  }

  let swValue;
  if (
    typeof manifestSeo["manifest-metadata-site-settings-sw"] !== "undefined"
  ) {
    swValue = manifestSeo["manifest-metadata-site-settings-sw"];
  } else if (typeof body["sw"] !== "undefined") {
    swValue = body["sw"];
  }
  if (typeof swValue !== "undefined") {
    site.manifest.metadata.site.settings.sw = settingBoolean(swValue);
  }

  let forceUpgradeValue;
  if (
    typeof manifestSeo["manifest-metadata-site-settings-forceUpgrade"] !==
    "undefined"
  ) {
    forceUpgradeValue =
      manifestSeo["manifest-metadata-site-settings-forceUpgrade"];
  } else if (typeof body["forceUpgrade"] !== "undefined") {
    forceUpgradeValue = body["forceUpgrade"];
  }
  if (typeof forceUpgradeValue !== "undefined") {
    site.manifest.metadata.site.settings.forceUpgrade =
      settingBoolean(forceUpgradeValue);
  }

  // whether visitors' page loads may come from a page cache (haxcms-php lib/PageCache.php)
  let pageCacheValue;
  if (
    typeof manifestSeo["manifest-metadata-site-settings-pageCache"] !==
    "undefined"
  ) {
    pageCacheValue = manifestSeo["manifest-metadata-site-settings-pageCache"];
  } else if (typeof body["pageCache"] !== "undefined") {
    pageCacheValue = body["pageCache"];
  }
  if (typeof pageCacheValue !== "undefined") {
    site.manifest.metadata.site.settings.pageCache =
      settingBoolean(pageCacheValue);
  }

  // the HAX network bar (haxtheweb/issues#3535), one site setting for every
  // theme; saveManifest checked the deployment allows it before this runs
  const networkBarValue = scopedNetworkBarValue(body);
  if (typeof networkBarValue !== "undefined") {
    applyNetworkBarSetting(site.manifest, settingBoolean(networkBarValue));
  }

  stripPublicVersion(site.manifest);
}
/**
 * The network bar value a scoped details payload carries, or undefined.
 * @param {Object} body
 */
function scopedNetworkBarValue(body) {
  if (!body || typeof body !== "object") {
    return undefined;
  }
  const manifestSeo =
    body["manifest"] &&
    body["manifest"]["seo"] &&
    typeof body["manifest"]["seo"] === "object"
      ? body["manifest"]["seo"]
      : {};
  if (
    typeof manifestSeo["manifest-metadata-site-settings-networkBar"] !==
    "undefined"
  ) {
    return manifestSeo["manifest-metadata-site-settings-networkBar"];
  }
  return body["networkBar"];
}
/**
 * Store the HAX network bar setting as metadata.site.settings.networkBar.
 * Older sites asked for the bar with the theme variable network: "hax"; it
 * is still read when the setting is unset, so turning the bar off also
 * removes that variable, and the bar is off whichever theme the site uses.
 * Same as haxcms-php applyNetworkBarSetting.
 * @param {Object} manifest site.json
 * @param {boolean} enabled
 */
function applyNetworkBarSetting(manifest, enabled) {
  manifest.metadata.site.settings.networkBar = enabled === true;
  if (
    enabled !== true &&
    manifest.metadata.theme &&
    manifest.metadata.theme.variables &&
    typeof manifest.metadata.theme.variables === "object" &&
    manifest.metadata.theme.variables.network === "hax"
  ) {
    delete manifest.metadata.theme.variables.network;
  }
}
/**
 * Remove the running HAXcms version from a manifest. site.json is served
 * publicly and the version must never reach unauthenticated users; older
 * releases wrote it to metadata.site.version and metadata.build.version.
 */
function stripPublicVersion(manifest) {
  if (!manifest || !manifest.metadata) {
    return;
  }
  if (manifest.metadata.site && "version" in manifest.metadata.site) {
    delete manifest.metadata.site.version;
  }
  if (manifest.metadata.build && "version" in manifest.metadata.build) {
    delete manifest.metadata.build.version;
  }
}
module.exports = saveManifest;
module.exports.stripPublicVersion = stripPublicVersion;
module.exports.applyNetworkBarSetting = applyNetworkBarSetting;
