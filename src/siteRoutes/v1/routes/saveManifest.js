const { HAXCMS } = require("../../../lib/HAXCMS.js");
// DRAFT plugin platform: manifest.before.save / manifest.after.save around the site.json write
const pluginSystem = require("../../../lib/plugins/pluginSystem.js");
const saveAppearanceSettings = require("./saveAppearanceSettings.js");
const fs = require("fs-extra");
const {
  sanitizeURLValue,
  sanitizeSettingText,
  sanitizeURLChars,
} = require("../../../lib/sanitizeContent.js");
const {
  SiteSettingsError,
  applyForm,
  keepLockedPalette,
} = require("../../../lib/siteSettings.js");
const { platformAllows } = require("../../../lib/platformFeatures.js");
const {
  rebuildAlternateFormatsLogged,
} = require("../../../lib/rebuildAlternateFormatsLogged.js");
const {
  getRequestHeaderValue,
  hasOwn,
  ensureSiteMetadataContainers,
  assertSiteFeature,
  loadRequestSite,
} = require("../siteRouteUtils.js");
// site setting: its field in each part of the full settings form
const SCOPED_FORM_SITE = {
  title: "manifest-title",
  homePageId: "manifest-metadata-site-homePageId",
};
const SCOPED_FORM_SEO = {
  sw: "manifest-metadata-site-settings-sw",
  forceUpgrade: "manifest-metadata-site-settings-forceUpgrade",
  pageCache: "manifest-metadata-site-settings-pageCache",
};
const MANIFEST_FORM_SITE = {
  ...SCOPED_FORM_SITE,
  description: "manifest-description",
  domain: "manifest-metadata-site-domain",
  logo: "manifest-metadata-site-logo",
};
const MANIFEST_FORM_SEO = {
  ...SCOPED_FORM_SEO,
  private: "manifest-metadata-site-settings-private",
  canonical: "manifest-metadata-site-settings-canonical",
  lang: "manifest-metadata-site-settings-lang",
  pathauto: "manifest-metadata-site-settings-pathauto",
  publishPagesOn: "manifest-metadata-site-settings-publishPagesOn",
  gaID: "manifest-metadata-site-settings-gaID",
};
const MANIFEST_FORM_AUTHOR = {
  license: "manifest-license",
  authorImage: "manifest-metadata-author-image",
  authorName: "manifest-metadata-author-name",
  authorEmail: "manifest-metadata-author-email",
  authorPhone: "manifest-metadata-author-phone",
  authorLocation: "manifest-metadata-author-location",
  authorWebsite: "manifest-metadata-author-website",
  authorWebsite2: "manifest-metadata-author-website2",
  authorSocialLink: "manifest-metadata-author-socialLink",
  authorSocialLink2: "manifest-metadata-author-socialLink2",
};
const MANIFEST_FORM_THEME = {
  image: "manifest-metadata-theme-variables-image",
  imageAlt: "manifest-metadata-theme-variables-imageAlt",
  imageLink: "manifest-metadata-theme-variables-imageLink",
  icon: "manifest-metadata-theme-variables-icon",
};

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
      const isPlainObject = (value) =>
        !!value && typeof value === "object" && !Array.isArray(value);
      if (
        !isScopedDetailsPayload &&
        !(
          isPlainObject(req.body["manifest"]) &&
          isPlainObject(req.body["manifest"]["site"]) &&
          isPlainObject(req.body["manifest"]["theme"])
        )
      ) {
        // the full settings form sends manifest.site and manifest.theme;
        // without them there is nothing to save (same in haxcms-php)
        return res.status(400).json({
          status: 400,
          data: { message: "Invalid manifest payload" },
        });
      }
      if (isScopedDetailsPayload) {
        try {
          saveScopedDetailsPayload(site, req.body);
        } catch (e) {
          return refused(res, e);
        }
      } else {
        // the running HAXcms version is never written to site.json: the file is
        // public and the version must not be shown to unauthenticated users.
        // Scrub values older saves left behind.
        stripPublicVersion(site.manifest);
        ensureSiteMetadataContainers(site);
        const form = req.body["manifest"];
        // a settings form the platform turned off keeps its values here too
        const formOf = (name, capability) =>
          isPlainObject(form[name]) && platformAllows(site, capability)
            ? form[name]
            : {};
        const themeForm = formOf("theme", "themeManifest");
        try {
          applyForm(site, {
            ...submitted(MANIFEST_FORM_SITE, form["site"]),
            ...submitted(
              MANIFEST_FORM_AUTHOR,
              formOf("author", "authorManifest"),
            ),
            ...submitted(MANIFEST_FORM_SEO, formOf("seo", "seoManifest")),
          });
        } catch (e) {
          return refused(res, e);
        }
        if (hasOwn(form["site"], "manifest-metadata-site-tags")) {
          site.manifest.metadata.site.tags = sanitizeSettingText(
            form["site"]["manifest-metadata-site-tags"],
          );
        }
        if (!site.manifest.metadata.site.static) {
          site.manifest.metadata.site.static = {};
        }
        const restorePalette = keepLockedPalette(site);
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
            sanitizeSettingText(themeForm["manifest-metadata-theme-element"]) ==
            key
          ) {
            // a copy: the site's theme is edited below and must never
            // change the shared HAXCMS.config.themes entry (later sites
            // would inherit those edits, e.g. regions)
            site.manifest.metadata.theme = JSON.parse(JSON.stringify(theme));
          }
        }
        if (!site.manifest.metadata.theme) {
          site.manifest.metadata.theme = {};
        }
        if (keptDesignSystem) {
          site.manifest.metadata.theme.designSystem = keptDesignSystem;
        }
        if (
          typeof themeForm["manifest-metadata-theme-designSystem"] !==
          "undefined"
        ) {
          // same rule as saveAppearanceSettings: "" or "ddd" is DDD (no
          // value); anything else must be a lowercase name
          const designSystem = saveAppearanceSettings.normalizeDesignSystem(
            themeForm["manifest-metadata-theme-designSystem"],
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

        try {
          applyForm(site, submitted(MANIFEST_FORM_THEME, themeForm));
        } catch (e) {
          return refused(res, e);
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
        // a color that is not one is left out, as the palette below is
        const cssVariable = saveAppearanceSettings.normalizeCssVariable(
          themeForm["manifest-metadata-theme-variables-cssVariable"],
        );
        if (cssVariable) {
          site.manifest.metadata.theme.variables.cssVariable =
            "--simple-colors-default-theme-" + cssVariable + "-7";
        }
        if (
          typeof themeForm["manifest-metadata-theme-variables-palette"] !==
          "undefined"
        ) {
          let paletteValue = sanitizeSettingText(
            themeForm["manifest-metadata-theme-variables-palette"],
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
        restorePalette();
        // last: it writes a file, so nothing after it may refuse the save
        if (typeof form["site"]["manifest-domain"] !== "undefined") {
          let domain = sanitizeURLChars(form["site"]["manifest-domain"]);
          domain = sanitizeURLValue(domain, "");
          // support updating the domain CNAME value
          if (site.manifest.metadata.site.domain != domain) {
            site.manifest.metadata.site.domain = domain;
            fs.writeFileSync(site.siteDirectory + "/CNAME", domain);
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
          "undefined"));
  if (!hasDetailsFields) {
    return false;
  }
  return (
    typeof body["haxcms_form_id"] === "undefined" &&
    typeof body["haxcms_form_token"] === "undefined"
  );
}
function saveScopedDetailsPayload(site, body) {
  ensureSiteMetadataContainers(site);
  const section = (name) =>
    body["manifest"] && body["manifest"][name] ? body["manifest"][name] : {};
  const values = {};
  for (const name of [
    "title",
    "homePageId",
    "sw",
    "forceUpgrade",
    "pageCache",
  ]) {
    if (typeof body[name] !== "undefined") {
      values[name] = body[name];
    }
  }
  applyForm(site, {
    ...values,
    ...submitted(SCOPED_FORM_SITE, section("site")),
    ...submitted(SCOPED_FORM_SEO, section("seo")),
  });
  stripPublicVersion(site.manifest);
}

// the settings that came across; one that did not is left as it is
function submitted(form, section) {
  const values = {};
  for (const [name, key] of Object.entries(form)) {
    if (typeof section[key] !== "undefined") {
      values[name] = section[key];
    }
  }
  return values;
}

function refused(res, e) {
  if (!(e instanceof SiteSettingsError)) {
    throw e;
  }
  return res
    .status(e.status)
    .json({ status: e.status, data: { message: e.message } });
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
