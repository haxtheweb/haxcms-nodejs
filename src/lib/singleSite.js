"use strict";

// One site at the web root (haxtheweb/issues#2910). This server was started
// in a site's own folder, so the site answers at "/" and there is no list of
// sites in front of it. The system's own screens (mail, plugins, scheduled
// jobs) are on the workbench page at system/workbench/, which the editor's
// user menu links to. haxcms-php does the same (lib/SingleSite.php); there
// the site is in _sites/<name>/ and "singleSite" in config.json says so.

const WORKBENCH = "system/workbench/";

/** Whether this server runs one site. Never the HAX CLI, which has no pages. */
function isSingleSiteServer(haxcms) {
  return haxcms.runtimeServerMode === "single-site";
}

/** The folder of the one site, where this server was started; "" otherwise. */
function singleSiteFolder(haxcms) {
  return isSingleSiteServer(haxcms) ? process.cwd() : "";
}

/** The address of the workbench page. */
function workbenchPath(haxcms) {
  return haxcms.basePath + WORKBENCH;
}

/** Whether a request path is the workbench page's. */
function isWorkbenchPath(haxcms, requestPath) {
  return (
    isSingleSiteServer(haxcms) &&
    (requestPath === workbenchPath(haxcms) ||
      requestPath + "/" === workbenchPath(haxcms))
  );
}

/** The workbench page, told where the one site is. */
function stampSingleSite(indexFile, haxcms) {
  return String(indexFile || "").replace(
    /<app-hax (?=base-path=")/,
    () => '<app-hax single-site="' + haxcms.basePath + '" ',
  );
}

/**
 * Answer a request that would add a second site. Returns true when it was
 * refused. The same status and words as haxcms-php.
 */
function refuseSecondSite(haxcms, res) {
  if (!isSingleSiteServer(haxcms)) {
    return false;
  }
  res.status(409).json({
    status: 409,
    data: {
      message: "This HAXcms holds one site, and it already has it.",
    },
  });
  return true;
}

module.exports = {
  isSingleSiteServer,
  singleSiteFolder,
  workbenchPath,
  isWorkbenchPath,
  stampSingleSite,
  refuseSecondSite,
};
