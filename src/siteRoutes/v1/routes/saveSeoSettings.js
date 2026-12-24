const { HAXCMS } = require("../../../lib/HAXCMS.js");
const pluginSystem = require("../../../lib/plugins/pluginSystem.js");
const {
  sanitizeURLValue,
  sanitizeSettingText,
  sanitizeURLChars,
  sanitizeEmailChars,
} = require("../../../lib/sanitizeContent.js");
const { toPlainText } = require("../../../lib/sanitizePageMetadata.js");
const { isUnsafeRelativePath } = require("../../../lib/pathConfinement.js");
const { normalizeSameAsList } = require("../../../lib/sameAs.js");
const {
  normalizeKeywords,
  normalizeMcpServers,
} = require("../../../lib/siteDiscovery.js");
const lineage = require("../../../lib/lineage.js");
const {
  platformAllows,
  featureDisabledResponse,
} = require("../../../lib/platformFeatures.js");
const {
  getRequestHeaderValue,
  hasOwn,
  normalizeString,
  parseBooleanFromInput,
  ensureSiteMetadataContainers,
  loadRequestSite,
} = require("../siteRouteUtils.js");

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

    let licenseValue;
    if (hasOwn(bodyAuthor, "license")) {
      licenseValue = normalizeString(bodyAuthor.license);
    } else if (hasOwn(manifestAuthor, "manifest.license")) {
      licenseValue = normalizeString(manifestAuthor["manifest.license"]);
    }
    if (typeof licenseValue !== "undefined") {
      site.manifest.license = sanitizeSettingText(licenseValue);
    }

    // attribution (opt in, haxtheweb/issues#2743): stays on while the site
    // holds a lineage, so credit that came with a remix can't be switched off
    let attributionInput;
    if (hasOwn(bodyAuthor, "attribution")) {
      attributionInput = bodyAuthor.attribution;
    } else if (
      hasOwn(manifestAuthor, "manifest.metadata.site.settings.attribution")
    ) {
      attributionInput =
        manifestAuthor["manifest.metadata.site.settings.attribution"];
    }
    const attributionValue = parseBooleanFromInput(attributionInput, null);
    if (attributionValue !== null) {
      site.manifest.metadata.site.settings.attribution =
        attributionValue || lineage.attributionRequired(site);
    }

    let authorImageValue;
    if (hasOwn(bodyAuthor, "image")) {
      authorImageValue = normalizeString(bodyAuthor.image);
    } else if (hasOwn(manifestAuthor, "manifest.metadata.author.image")) {
      authorImageValue = normalizeString(
        manifestAuthor["manifest.metadata.author.image"],
      );
    }
    if (typeof authorImageValue !== "undefined") {
      site.manifest.metadata.author.image = sanitizeURLChars(authorImageValue);
      site.manifest.metadata.author.image = sanitizeURLValue(
        site.manifest.metadata.author.image,
        "",
      );
    }

    let authorNameValue;
    if (hasOwn(bodyAuthor, "name")) {
      authorNameValue = normalizeString(bodyAuthor.name);
    } else if (hasOwn(manifestAuthor, "manifest.metadata.author.name")) {
      authorNameValue = normalizeString(
        manifestAuthor["manifest.metadata.author.name"],
      );
    }
    if (typeof authorNameValue !== "undefined") {
      site.manifest.metadata.author.name = toPlainText(authorNameValue);
    }

    let authorEmailValue;
    if (hasOwn(bodyAuthor, "email")) {
      authorEmailValue = normalizeString(bodyAuthor.email);
    } else if (hasOwn(manifestAuthor, "manifest.metadata.author.email")) {
      authorEmailValue = normalizeString(
        manifestAuthor["manifest.metadata.author.email"],
      );
    }
    if (typeof authorEmailValue !== "undefined") {
      site.manifest.metadata.author.email =
        sanitizeEmailChars(authorEmailValue);
    }

    let authorPhoneValue;
    if (hasOwn(bodyAuthor, "phone")) {
      authorPhoneValue = normalizeString(bodyAuthor.phone);
    } else if (hasOwn(manifestAuthor, "manifest.metadata.author.phone")) {
      authorPhoneValue = normalizeString(
        manifestAuthor["manifest.metadata.author.phone"],
      );
    }
    if (typeof authorPhoneValue !== "undefined") {
      site.manifest.metadata.author.phone = toPlainText(authorPhoneValue);
    }

    let authorLocationValue;
    if (hasOwn(bodyAuthor, "location")) {
      authorLocationValue = normalizeString(bodyAuthor.location);
    } else if (hasOwn(manifestAuthor, "manifest.metadata.author.location")) {
      authorLocationValue = normalizeString(
        manifestAuthor["manifest.metadata.author.location"],
      );
    }
    if (typeof authorLocationValue !== "undefined") {
      site.manifest.metadata.author.location = toPlainText(authorLocationValue);
    }

    let authorWebsiteValue;
    if (hasOwn(bodyAuthor, "website")) {
      authorWebsiteValue = normalizeString(bodyAuthor.website);
    } else if (hasOwn(manifestAuthor, "manifest.metadata.author.website")) {
      authorWebsiteValue = normalizeString(
        manifestAuthor["manifest.metadata.author.website"],
      );
    }
    if (typeof authorWebsiteValue !== "undefined") {
      site.manifest.metadata.author.website =
        sanitizeURLChars(authorWebsiteValue);
      site.manifest.metadata.author.website = sanitizeURLValue(
        site.manifest.metadata.author.website,
        "",
      );
    }

    let authorWebsite2Value;
    if (hasOwn(bodyAuthor, "website2")) {
      authorWebsite2Value = normalizeString(bodyAuthor.website2);
    } else if (hasOwn(manifestAuthor, "manifest.metadata.author.website2")) {
      authorWebsite2Value = normalizeString(
        manifestAuthor["manifest.metadata.author.website2"],
      );
    }
    if (typeof authorWebsite2Value !== "undefined") {
      site.manifest.metadata.author.website2 =
        sanitizeURLChars(authorWebsite2Value);
      site.manifest.metadata.author.website2 = sanitizeURLValue(
        site.manifest.metadata.author.website2,
        "",
      );
    }

    let authorSocialLinkValue;
    if (hasOwn(bodyAuthor, "socialLink")) {
      authorSocialLinkValue = normalizeString(bodyAuthor.socialLink);
    } else if (hasOwn(manifestAuthor, "manifest.metadata.author.socialLink")) {
      authorSocialLinkValue = normalizeString(
        manifestAuthor["manifest.metadata.author.socialLink"],
      );
    }
    if (typeof authorSocialLinkValue !== "undefined") {
      site.manifest.metadata.author.socialLink = sanitizeURLChars(
        authorSocialLinkValue,
      );
      site.manifest.metadata.author.socialLink = sanitizeURLValue(
        site.manifest.metadata.author.socialLink,
        "",
      );
    }

    let authorSocialLink2Value;
    if (hasOwn(bodyAuthor, "socialLink2")) {
      authorSocialLink2Value = normalizeString(bodyAuthor.socialLink2);
    } else if (hasOwn(manifestAuthor, "manifest.metadata.author.socialLink2")) {
      authorSocialLink2Value = normalizeString(
        manifestAuthor["manifest.metadata.author.socialLink2"],
      );
    }
    if (typeof authorSocialLink2Value !== "undefined") {
      site.manifest.metadata.author.socialLink2 = sanitizeURLChars(
        authorSocialLink2Value,
      );
      site.manifest.metadata.author.socialLink2 = sanitizeURLValue(
        site.manifest.metadata.author.socialLink2,
        "",
      );
    }

    let descriptionValue;
    if (hasOwn(bodySeo, "description")) {
      descriptionValue = normalizeString(bodySeo.description);
    } else if (hasOwn(manifestSeo, "manifest.description")) {
      descriptionValue = normalizeString(manifestSeo["manifest.description"]);
    }
    if (typeof descriptionValue !== "undefined") {
      site.manifest.description = toPlainText(descriptionValue);
    }

    let logoValue;
    if (hasOwn(bodySeo, "logo")) {
      logoValue = normalizeString(bodySeo.logo);
    } else if (hasOwn(manifestSeo, "manifest.metadata.site.logo")) {
      logoValue = normalizeString(manifestSeo["manifest.metadata.site.logo"]);
    }
    if (typeof logoValue !== "undefined") {
      const submittedLogo = sanitizeURLValue(sanitizeURLChars(logoValue), "");
      // Security: logo is a site-relative path that is later read and
      // resized from disk; refuse traversal / absolute paths
      if (submittedLogo && isUnsafeRelativePath(submittedLogo)) {
        res
          .status(400)
          .json({ status: 400, data: { message: "Invalid logo path" } });
        return;
      }
      site.manifest.metadata.site.logo = submittedLogo;
    }

    let domainValue;
    if (hasOwn(bodySeo, "domain")) {
      domainValue = normalizeString(bodySeo.domain);
    } else if (hasOwn(manifestSeo, "manifest.metadata.site.domain")) {
      domainValue = normalizeString(
        manifestSeo["manifest.metadata.site.domain"],
      );
    }
    if (typeof domainValue !== "undefined") {
      site.manifest.metadata.site.domain = sanitizeURLChars(domainValue);
      site.manifest.metadata.site.domain = sanitizeURLValue(
        site.manifest.metadata.site.domain,
        "",
      );
    }

    // the site's profiles elsewhere, published as Organization sameAs
    let sameAsValue;
    if (hasOwn(bodySeo, "sameAs")) {
      sameAsValue = bodySeo.sameAs;
    } else if (hasOwn(manifestSeo, "manifest.metadata.site.sameAs")) {
      sameAsValue = manifestSeo["manifest.metadata.site.sameAs"];
    }
    if (typeof sameAsValue !== "undefined") {
      const sameAs = normalizeSameAsList(sameAsValue);
      if (sameAs.length > 0) {
        site.manifest.metadata.site.sameAs = sameAs;
      } else {
        delete site.manifest.metadata.site.sameAs;
      }
    }

    // the site's keywords: its main subjects (siteDiscovery.js)
    let keywordsValue;
    if (hasOwn(bodySeo, "keywords")) {
      keywordsValue = bodySeo.keywords;
    } else if (hasOwn(manifestSeo, "manifest.metadata.site.keywords")) {
      keywordsValue = manifestSeo["manifest.metadata.site.keywords"];
    }
    if (typeof keywordsValue !== "undefined") {
      const keywords = normalizeKeywords(keywordsValue);
      if (keywords.length > 0) {
        site.manifest.metadata.site.keywords = keywords;
      } else {
        delete site.manifest.metadata.site.keywords;
      }
    }

    // MCP servers the site lists for agents (an opt in, siteDiscovery.js)
    let mcpValue;
    if (hasOwn(bodySeo, "mcp")) {
      mcpValue = bodySeo.mcp;
    } else if (hasOwn(manifestSeo, "manifest.metadata.site.mcp")) {
      mcpValue = manifestSeo["manifest.metadata.site.mcp"];
    }
    if (typeof mcpValue !== "undefined") {
      const mcp = normalizeMcpServers(mcpValue);
      if (mcp.length > 0) {
        site.manifest.metadata.site.mcp = mcp;
      } else {
        delete site.manifest.metadata.site.mcp;
      }
    }

    let langValue;
    if (hasOwn(bodySeo, "lang")) {
      langValue = normalizeString(bodySeo.lang);
    } else if (hasOwn(manifestSeo, "manifest.metadata.site.settings.lang")) {
      langValue = normalizeString(
        manifestSeo["manifest.metadata.site.settings.lang"],
      );
    }
    if (typeof langValue !== "undefined") {
      site.manifest.metadata.site.settings.lang =
        sanitizeSettingText(langValue);
    }

    let gaIDValue;
    if (hasOwn(bodySeo, "gaID")) {
      gaIDValue = normalizeString(bodySeo.gaID);
    } else if (hasOwn(manifestSeo, "manifest.metadata.site.settings.gaID")) {
      gaIDValue = normalizeString(
        manifestSeo["manifest.metadata.site.settings.gaID"],
      );
    }
    if (typeof gaIDValue !== "undefined") {
      site.manifest.metadata.site.settings.gaID =
        sanitizeSettingText(gaIDValue);
    }

    let privateInput;
    if (hasOwn(bodySeo, "private")) {
      privateInput = bodySeo.private;
    } else if (hasOwn(manifestSeo, "manifest.metadata.site.settings.private")) {
      privateInput = manifestSeo["manifest.metadata.site.settings.private"];
    }
    const privateValue = parseBooleanFromInput(privateInput, null);
    if (privateValue !== null) {
      site.manifest.metadata.site.settings.private = privateValue;
    }

    let canonicalInput;
    if (hasOwn(bodySeo, "canonical")) {
      canonicalInput = bodySeo.canonical;
    } else if (
      hasOwn(manifestSeo, "manifest.metadata.site.settings.canonical")
    ) {
      canonicalInput = manifestSeo["manifest.metadata.site.settings.canonical"];
    }
    const canonicalValue = parseBooleanFromInput(canonicalInput, null);
    if (canonicalValue !== null) {
      site.manifest.metadata.site.settings.canonical = canonicalValue;
    }

    let pathautoInput;
    if (hasOwn(bodySeo, "pathauto")) {
      pathautoInput = bodySeo.pathauto;
    } else if (
      hasOwn(manifestSeo, "manifest.metadata.site.settings.pathauto")
    ) {
      pathautoInput = manifestSeo["manifest.metadata.site.settings.pathauto"];
    }
    const pathautoValue = parseBooleanFromInput(pathautoInput, null);
    if (pathautoValue !== null) {
      site.manifest.metadata.site.settings.pathauto = pathautoValue;
    }

    let publishPagesOnInput;
    if (hasOwn(bodySeo, "publishPagesOn")) {
      publishPagesOnInput = bodySeo.publishPagesOn;
    } else if (
      hasOwn(manifestSeo, "manifest.metadata.site.settings.publishPagesOn")
    ) {
      publishPagesOnInput =
        manifestSeo["manifest.metadata.site.settings.publishPagesOn"];
    }
    const publishPagesOnValue = parseBooleanFromInput(
      publishPagesOnInput,
      null,
    );
    if (publishPagesOnValue !== null) {
      site.manifest.metadata.site.settings.publishPagesOn = publishPagesOnValue;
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
    await site.rebuildPluginFiles();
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
