const { HAXCMS } = require("../../../lib/HAXCMS.js");
const {
  SiteAddressError,
  isRenameEnabled,
  checkRename,
  renameSite: renameSiteAddress,
} = require("../../../lib/siteAddress.js");
const { RETRY_AFTER_SECONDS } = require("../../../lib/siteWriteLock.js");

/**
 * A site's address (haxtheweb/issues#3548); the rules are in
 * lib/siteAddress.js. The caller's right to the named site is checked in
 * lifecycle.js before either of these runs. Mirrors haxcms-php
 * lib/systemRoutes/v1/renameSite.php.
 */

function answerProblem(res, error) {
  if (error.code === "busy") {
    res.set("Retry-After", String(RETRY_AFTER_SECONDS));
  }
  return res.status(error.status).json({
    status: error.status,
    data: {
      message: error.message,
      problem: error.code,
      // a coded 403 is final: front ends do not try to sign in again on it
      code: `SITE_ADDRESS_${error.code.toUpperCase().replace(/-/g, "_")}`,
    },
  });
}

/**
 * GET /system/api/v1/sites/{siteName}/rename?newName=
 * What a rename would do: the cleaned name, why it can't be used, and what
 * else points at the current address. Changes nothing.
 */
async function checkSiteRename(req, res) {
  if (!isRenameEnabled(HAXCMS)) {
    return answerProblem(res, new SiteAddressError("disabled"));
  }
  const site = await HAXCMS.loadSite(req.body.site.name);
  const newName =
    req.query && typeof req.query.newName === "string" ? req.query.newName : "";
  return res.send({ status: 200, data: checkRename(HAXCMS, site, newName) });
}

/**
 * POST /system/api/v1/sites/{siteName}/rename
 * Body: { newName, redirect? }. redirect (default true) keeps the old address
 * working.
 */
async function renameSite(req, res) {
  if (!isRenameEnabled(HAXCMS)) {
    return answerProblem(res, new SiteAddressError("disabled"));
  }
  const site = await HAXCMS.loadSite(req.body.site.name);
  try {
    const result = await renameSiteAddress(HAXCMS, site, req.body.newName, {
      redirect: req.body.redirect !== false,
    });
    return res.send({
      status: 200,
      data: {
        name: result.name,
        previousName: result.previousName,
        location: `${HAXCMS.basePath}${HAXCMS.sitesDirectory}/${result.name}/`,
        redirect: result.redirect,
        notices: result.notices,
        detail: "Site address changed",
      },
    });
  } catch (error) {
    if (error instanceof SiteAddressError) {
      return answerProblem(res, error);
    }
    throw error;
  }
}

module.exports = { checkSiteRename, renameSite };
