const { HAXCMS } = require("../../../lib/HAXCMS.js");
const pluginSystem = require("../../../lib/plugins/pluginSystem.js");
const {
  SiteSettingsError,
  applyForm,
} = require("../../../lib/siteSettings.js");
const {
  rebuildAlternateFormatsLogged,
} = require("../../../lib/rebuildAlternateFormatsLogged.js");
const {
  platformAllows,
  featureDisabledResponse,
} = require("../../../lib/platformFeatures.js");
const {
  getRequestHeaderValue,
  hasOwn,
  ensureSiteMetadataContainers,
  loadRequestSite,
} = require("../siteRouteUtils.js");

// site setting: its name in `author` / `seo`, and in the older
// `manifest.author` / `manifest.seo`
const SEO_FORM_AUTHOR = {
  license: ["license", "manifest.license"],
  attribution: ["attribution", "manifest.metadata.site.settings.attribution"],
  authorImage: ["image", "manifest.metadata.author.image"],
  authorName: ["name", "manifest.metadata.author.name"],
  authorEmail: ["email", "manifest.metadata.author.email"],
  authorPhone: ["phone", "manifest.metadata.author.phone"],
  authorLocation: ["location", "manifest.metadata.author.location"],
  authorWebsite: ["website", "manifest.metadata.author.website"],
  authorWebsite2: ["website2", "manifest.metadata.author.website2"],
  authorSocialLink: ["socialLink", "manifest.metadata.author.socialLink"],
  authorSocialLink2: ["socialLink2", "manifest.metadata.author.socialLink2"],
};
const SEO_FORM_SEO = {
  description: ["description", "manifest.description"],
  logo: ["logo", "manifest.metadata.site.logo"],
  domain: ["domain", "manifest.metadata.site.domain"],
  sameAs: ["sameAs", "manifest.metadata.site.sameAs"],
  keywords: ["keywords", "manifest.metadata.site.keywords"],
  mcp: ["mcp", "manifest.metadata.site.mcp"],
  lang: ["lang", "manifest.metadata.site.settings.lang"],
  gaID: ["gaID", "manifest.metadata.site.settings.gaID"],
  private: ["private", "manifest.metadata.site.settings.private"],
  loginLink: ["loginLink", "manifest.metadata.site.settings.loginLink"],
  canonical: ["canonical", "manifest.metadata.site.settings.canonical"],
  pathauto: ["pathauto", "manifest.metadata.site.settings.pathauto"],
  publishPagesOn: [
    "publishPagesOn",
    "manifest.metadata.site.settings.publishPagesOn",
  ],
};

// the settings that came across; one that did not is left as it is
function submitted(form, body, manifest) {
  const values = {};
  for (const [name, [key, manifestKey]] of Object.entries(form)) {
    if (hasOwn(body, key)) {
      values[name] = body[key];
    } else if (hasOwn(manifest, manifestKey)) {
      values[name] = manifest[manifestKey];
    }
  }
  return values;
}

/**
 * @OA\Post(
 *    path="/saveSeoSettings",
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
 *        description="Save SEO and author settings into site.json"
 *   )
 * )
 */
async function saveSeoSettings(req, res) {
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
    const site = await loadRequestSite(req, req.body.site.name);
    if (!site || !site.manifest) {
      res
        .status(400)
        .json({ status: 400, data: { message: "Invalid request" } });
      return;
    }
    if (!platformAllows(site, "seoManifest")) {
      return featureDisabledResponse(
        res,
        "SEO settings are disabled for this site",
      );
    }

    ensureSiteMetadataContainers(site);
    if (!site.manifest.metadata.author) {
      site.manifest.metadata.author = {};
    }

    const bodyAuthor =
      req.body.author && typeof req.body.author === "object"
        ? req.body.author
        : {};
    const bodySeo =
      req.body.seo && typeof req.body.seo === "object" ? req.body.seo : {};
    const manifestAuthor =
      req.body.manifest &&
      req.body.manifest.author &&
      typeof req.body.manifest.author === "object"
        ? req.body.manifest.author
        : {};
    const manifestSeo =
      req.body.manifest &&
      req.body.manifest.seo &&
      typeof req.body.manifest.seo === "object"
        ? req.body.manifest.seo
        : {};

    const values = {
      // author settings the platform turned off are kept as they are
      ...(platformAllows(site, "authorManifest")
        ? submitted(SEO_FORM_AUTHOR, bodyAuthor, manifestAuthor)
        : {}),
      ...submitted(SEO_FORM_SEO, bodySeo, manifestSeo),
    };
    try {
      applyForm(site, values);
    } catch (e) {
      if (!(e instanceof SiteSettingsError)) {
        throw e;
      }
      return res
        .status(e.status)
        .json({ status: e.status, data: { message: e.message } });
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
    // rebuild managed files after manifest changes that may affect generated output
    await site.rebuildManagedFiles();
    // the feeds and the sitemap carry the Domain and title set here
    // (haxtheweb/issues#3596); this writes the plugins' own files too
    await rebuildAlternateFormatsLogged(site, "saveSeoSettings");
    await site.gitCommit("Managed files updated");
    await site.gitCommit("SEO settings updated");

    res.json({ status: 200, data: site.manifest });
  } else {
    res
      .status(403)
      .json({ status: 403, data: { message: "invalid site token" } });
  }
}

module.exports = saveSeoSettings;
