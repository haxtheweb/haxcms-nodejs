"use strict";

// GET, POST and DELETE /x/api/v1/redirects: the site's old page addresses
// (haxtheweb/issues#3580), by the rules in lib/siteRedirects.js. All are
// authenticated-site at the route gate (site-spec.yaml). Recording is the
// site setting recordRedirects (PATCH /x/api/v1/site/settings).
// Spec: https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#redirects-the-redirects-entity
// Mirrors haxcms-php lib/siteRoutes/v1/redirects.php.

const siteRedirects = require("../../lib/siteRedirects.js");
const {
  resolveSiteForRequest,
  ensureRequestBodyObject,
  assertSiteFeature,
} = require("./siteRouteUtils.js");
const { RETRY_AFTER_SECONDS } = require("../../lib/siteWriteLock.js");

async function redirectsSite(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    res.status(404).json({
      status: 404,
      data: { message: "Unable to resolve site context for this request" },
    });
    return null;
  }
  return assertSiteFeature(
    site,
    res,
    "seoManifest",
    "SEO settings are disabled for this site",
  )
    ? site
    : null;
}

function answer(res, site, redirects) {
  return res.status(200).json({
    status: 200,
    data: { redirects, recording: siteRedirects.isRecording(site) },
  });
}

async function listRedirects(req, res) {
  const site = await redirectsSite(req, res);
  return site ? answer(res, site, siteRedirects.redirectsOf(site)) : undefined;
}

// run one change, commit it, and answer the list as it is then
async function save(res, site, edit, whenSame) {
  let result;
  try {
    result = await siteRedirects.change(site, edit);
  } catch (e) {
    if (e instanceof siteRedirects.RedirectsError) {
      return res.status(e.status).json({
        status: e.status,
        data: { message: e.message, reason: e.code },
      });
    }
    // longer than a redirect can be stored
    if (e && e.code === "invalid-document") {
      return res
        .status(400)
        .json({ status: 400, data: { message: e.message, reason: e.code } });
    }
    if (e && e.code === "site-locked") {
      res.set("Retry-After", String(RETRY_AFTER_SECONDS));
      return res
        .status(503)
        .json({ status: 503, data: { message: e.message, reason: e.code } });
    }
    throw e;
  }
  if (!result.changed && whenSame) {
    return whenSame();
  }
  if (result.changed) {
    await site.gitCommit("Redirects updated");
  }
  return answer(res, site, result.redirects);
}

async function addRedirect(req, res) {
  const site = await redirectsSite(req, res);
  if (!site) {
    return undefined;
  }
  const { from, item, url } = ensureRequestBodyObject(req);
  const domain = site.manifest.metadata?.site?.domain;
  return save(res, site, (redirects) =>
    siteRedirects.add(
      redirects,
      site.manifest.items,
      { from, item, url },
      typeof domain === "string" ? domain : "",
    ),
  );
}

// ?from=<old address> or ?source=auto, one of them
async function deleteRedirects(req, res) {
  const site = await redirectsSite(req, res);
  if (!site) {
    return undefined;
  }
  const { from, source } = req.query || {};
  const one = typeof from === "string" && from !== "";
  if (one === (source === "auto")) {
    return res.status(400).json({
      status: 400,
      data: { message: "Name one redirect with from, or source=auto" },
    });
  }
  if (!one) {
    return save(res, site, siteRedirects.clearAutomatic);
  }
  return save(
    res,
    site,
    (redirects) => siteRedirects.remove(redirects, from),
    () =>
      res
        .status(404)
        .json({ status: 404, data: { message: "Redirect not found" } }),
  );
}

module.exports = { listRedirects, addRedirect, deleteRedirects };
