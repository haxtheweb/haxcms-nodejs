const {
  extractPageMedia,
  rebuildPageMedia,
} = require("../../lib/pageMedia.js");
const {
  resolveSiteForRequest,
  sendFormattedResponse,
} = require("./siteRouteUtils.js");

/**
 * POST x/api/v1/site/media-index
 *
 * Rebuilds every page's image and video lists in site.json from its stored
 * HTML (lib/pageMedia.js, haxtheweb/issues#3574), for pages that were
 * imported or written outside the editor.
 *
 * Invariants:
 * - Page content, the outline and every page's updated date are left alone:
 *   nobody edited these pages, and Reports > Freshness goes by those dates.
 * - site.json is written once and committed once, and only when a list
 *   changed.
 * - A page whose HTML cannot be read keeps the lists it has.
 * Mirrors haxcms-php lib/siteRoutes/v1/siteMediaIndex.php.
 */
async function rebuildSiteMediaIndex(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest) {
    return res.status(404).json({
      status: 404,
      data: {
        message:
          "Unable to resolve site context for /x/api/v1/site/media-index",
      },
    });
  }
  const totals = { pages: 0, changed: 0, images: 0, videos: 0 };
  for (const page of Object.values(site.manifest.items || {})) {
    if (!page) {
      continue;
    }
    totals.pages++;
    const html = await site.getPageContent(page);
    if (typeof html !== "string" || html === "") {
      continue;
    }
    const media = extractPageMedia(html);
    totals.images += media.images.length;
    totals.videos += media.videos.length;
    if (rebuildPageMedia(page, html)) {
      totals.changed++;
    }
  }
  if (totals.changed > 0) {
    await site.manifest.save(false);
    await site.updateAlternateFormats();
    await site.gitCommit(
      `Media index rebuilt: ${totals.changed} of ${totals.pages} pages changed`,
    );
  }
  return sendFormattedResponse(req, res, totals);
}

module.exports = { rebuildSiteMediaIndex };
