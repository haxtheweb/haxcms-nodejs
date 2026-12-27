const { HAXCMS } = require("../../lib/HAXCMS.js");
const { siteHTMLContent } = require("../../lib/JOSHelpers.js");
const linkChecker = require("../../lib/linkChecker.js");
const linkRecord = require("../../lib/linkRecord.js");
const siteWriteLock = require("../../lib/siteWriteLock.js");
const {
  getApiBasePath,
  resolveSiteForRequest,
  sendFormattedResponse,
} = require("./siteRouteUtils.js");

/** the HTML of every page, published or not: authors fix links in drafts too */
function loadSiteHtml(site) {
  return siteHTMLContent(site, null, null, true);
}

/**
 * Keep a check's answers (lib/linkRecord.js, haxtheweb/issues#3574). Best
 * effort: the check has its answers whether or not they can be stored.
 * @returns {Promise<Map>} the stored answers by href
 */
async function keepAnswers(site, rows, siteLinks) {
  let kept = [];
  if (linkRecord.recordPath(HAXCMS.configDirectory, site.manifest.id)) {
    try {
      // this request holds no write lock (siteWriteLock LOCK_FREE_ROUTES)
      kept = await siteWriteLock.transaction(site, () =>
        linkRecord.updateLinks(
          HAXCMS.configDirectory,
          site.manifest.id,
          rows,
          (href) => siteLinks.has(href),
        ),
      );
    } catch (e) {
      console.error("HAXcms: link check answers not stored:", e.message);
    }
  }
  return new Map(kept.map((entry) => [entry.href, entry]));
}

/**
 * Drop the answers for links that are no longer in the pages, so a link
 * somebody removed stops being reported. Reads the pages only when there is
 * something to report.
 */
async function forgetRemovedLinks(site) {
  const links = linkRecord.readLinks(HAXCMS.configDirectory, site.manifest.id);
  if (linkRecord.stoppedWorking(links).count > 0) {
    await keepAnswers(
      site,
      [],
      linkChecker.extractOutsideLinks(await loadSiteHtml(site)),
    );
  }
}

/**
 * GET x/api/v1/site/check-links
 *
 * The last answer for each outside link, with when it stopped working.
 * Private: authenticated-site at the route gate (site-spec.yaml).
 */
async function getSiteLinkChecks(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest) {
    return res.status(404).json({
      status: 404,
      data: {
        message:
          "Unable to resolve site context for /x/api/v1/site/check-links",
      },
    });
  }
  const results = linkRecord
    .readLinks(HAXCMS.configDirectory, site.manifest.id)
    .map(linkRecord.toRow);
  return sendFormattedResponse(req, res, { count: results.length, results });
}

/**
 * POST x/api/v1/site/check-links
 * Body: { links: [href, ...] } (at most linkChecker.LINK_CHECK_MAX_LINKS)
 *
 * Answers whether each outside link still resolves. Only links that appear
 * in this site's own pages are checked; see lib/linkChecker.js for the
 * limits. Mirrors haxcms-php lib/siteRoutes/v1/siteCheckLinks.php.
 */
async function checkSiteLinks(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest) {
    return res.status(404).json({
      status: 404,
      data: {
        message:
          "Unable to resolve site context for /x/api/v1/site/check-links",
      },
    });
  }
  const body = req && req.body && typeof req.body === "object" ? req.body : {};
  const links = Array.isArray(body.links) ? body.links : null;
  if (!links || links.length === 0) {
    return res.status(400).json({
      status: 400,
      data: { message: "links is required" },
    });
  }
  if (links.length > linkChecker.LINK_CHECK_MAX_LINKS) {
    return res.status(400).json({
      status: 400,
      data: {
        message: `invalid links value (at most ${linkChecker.LINK_CHECK_MAX_LINKS} per request)`,
      },
    });
  }
  const auth = req.haxcmsSiteApiAuth || {};
  const rateSettings = HAXCMS.getLinkCheckRateLimitSettings();
  const outcome = await linkChecker.checkSiteLinks({
    site: site,
    links: links,
    loadSiteHtml: loadSiteHtml,
    rateKey: String(auth.userName || "") + "::" + String(auth.siteName || ""),
    rateSettings: rateSettings,
  });
  const windowMinutes = Math.max(1, Math.round(rateSettings.windowMs / 60000));
  if (outcome.rateLimited) {
    res.set("Retry-After", String(outcome.retryAfterSeconds));
    const minutes = Math.max(1, Math.ceil(outcome.retryAfterSeconds / 60));
    return res.status(429).json({
      status: 429,
      data: {
        message: `Link check limit reached: ${rateSettings.max} checks per ${windowMinutes} minute${windowMinutes !== 1 ? "s" : ""} for this site. You can retry in ${minutes} minute${minutes !== 1 ? "s" : ""}.`,
        retryAfterSeconds: outcome.retryAfterSeconds,
      },
    });
  }
  const kept = await keepAnswers(site, outcome.results, outcome.siteLinks);
  const apiBasePath = getApiBasePath(req);
  return sendFormattedResponse(
    req,
    res,
    {
      count: outcome.results.length,
      checked: outcome.checked,
      cached: outcome.cached,
      deferred: outcome.deferred,
      results: outcome.results.map((row) => {
        const entry = kept.get(row.href);
        return {
          ...row,
          brokeAt: entry ? linkRecord.toRow(entry).brokeAt : null,
        };
      }),
      limits: {
        maxLinks: linkChecker.LINK_CHECK_MAX_LINKS,
        windowSeconds: Math.round(rateSettings.windowMs / 1000),
        maxChecksPerWindow: rateSettings.max,
        remaining: outcome.remaining,
        cacheSeconds: Math.round(linkChecker.LINK_CHECK_RESULT_TTL_MS / 1000),
      },
      links: {
        self: `${apiBasePath}/v1/site/check-links`,
      },
    },
    {
      allowedFormats: ["json"],
      defaultFormat: "json",
    },
  );
}

module.exports = {
  checkSiteLinks,
  getSiteLinkChecks,
  forgetRemovedLinks,
};
