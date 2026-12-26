"use strict";

// /x/api/v1/folders (haxtheweb/issues#3525): the folders under a site's
// files/. Same answers as haxcms-php siteRoutes/v1/folders.php.

const {
  ensureRequestBodyObject,
  getApiBasePath,
  getQueryValue,
  isSiteApiRequestAuthenticated,
  resolveSiteForRequest,
  sendFormattedResponse,
} = require("./siteRouteUtils.js");
const {
  featureDisabledResponse,
  platformAllows,
} = require("../../lib/platformFeatures.js");
const {
  resolveClientFacingErrorMessage,
} = require("../../lib/clientErrorMessage.js");
const FilesDataStore = require("../../lib/FilesDataStore.js");
const { listFolders } = require("../../lib/fileFolders.js");
const operations = require("../../lib/fileFolderOperations.js");
const pluginSystem = require("../../lib/plugins/pluginSystem.js");

const refuse = (res, status, message) =>
  res.status(status).json({ status, data: { message } });

/** What a refused move or folder change answers. */
function failure(res, error) {
  const status = error && error.status ? error.status : 500;
  const data = {
    message: resolveClientFacingErrorMessage(
      error,
      "Unable to complete file operation",
    ),
  };
  if (error && Array.isArray(error.lockedPages)) {
    data.reason = "locked";
    data.lockedPages = error.lockedPages;
  }
  if (error && Array.isArray(error.conflicts)) {
    data.conflicts = error.conflicts;
  }
  return res.status(status).json({ status, data });
}

/** true only for true, "true", 1 and "1"; undefined stays undefined */
function flag(value) {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  return value === true || value === 1 || value === "true" || value === "1";
}

const optionsOf = (req, body) => ({
  preview: flag(body.preview) === true,
  updateReferences: flag(body.updateReferences) !== false,
  actor: pluginSystem.userRecord(
    req && req.haxcmsSiteApiAuth && req.haxcmsSiteApiAuth.userName
      ? req.haxcmsSiteApiAuth.userName
      : "",
  ),
});

/** The site a change is for, once it may be made; null when it was answered. */
async function siteForChange(req, res) {
  if (!isSiteApiRequestAuthenticated(req, "authenticated-site")) {
    refuse(res, 403, "Authenticated site access is required for this endpoint");
    return null;
  }
  // lazy: files.js requires this module
  if (!require("./files.js").checkFileOpsRateLimit(req, res)) {
    return null;
  }
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    refuse(res, 404, "Unable to resolve site context for /x/api/v1/folders");
    return null;
  }
  if (!platformAllows(site, "uploadMedia")) {
    featureDisabledResponse(res, "File operations are disabled for this site");
    return null;
  }
  return site;
}

/** Run a change, commit it and answer it. */
async function answer(res, site, work) {
  try {
    const result = await work();
    if (result.commitMessage) {
      await site.gitCommit(result.commitMessage);
    }
    return res.status(200).json({ status: 200, data: result.data });
  } catch (error) {
    return failure(res, error);
  }
}

async function listSiteFolders(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    return refuse(
      res,
      404,
      "Unable to resolve site context for /x/api/v1/folders",
    );
  }
  const store = new FilesDataStore(site);
  try {
    await store.reconcileMissingFromDisk();
  } catch {
    // the folders are still listed
  }
  const orphans = new Set(store.flagOrphans());
  const folders = listFolders(
    site,
    store.getRecords().filter((record) => !orphans.has(record)),
  );
  return sendFormattedResponse(
    req,
    res,
    {
      count: folders.length,
      folders,
      links: { self: `${getApiBasePath(req)}/v1/folders` },
    },
    { allowedFormats: ["json"], defaultFormat: "json" },
  );
}

async function createFolder(req, res) {
  const site = await siteForChange(req, res);
  if (!site) {
    return undefined;
  }
  const body = ensureRequestBodyObject(req);
  return answer(res, site, () => operations.createFolder(site, body.folder));
}

async function updateFolder(req, res) {
  const site = await siteForChange(req, res);
  if (!site) {
    return undefined;
  }
  const body = ensureRequestBodyObject(req);
  const operation =
    typeof body.operation === "string"
      ? body.operation.trim().toLowerCase()
      : "";
  if (operation === "rename") {
    return answer(res, site, () =>
      operations.renameFolder(
        site,
        body.folder,
        body.newName,
        optionsOf(req, body),
      ),
    );
  }
  if (operation === "move-files") {
    return answer(res, site, () =>
      operations.moveFiles(site, body.files, body.folder, optionsOf(req, body)),
    );
  }
  return refuse(
    res,
    400,
    operation === "" ? "Operation is required" : "Unsupported file operation",
  );
}

async function deleteFolder(req, res) {
  const site = await siteForChange(req, res);
  if (!site) {
    return undefined;
  }
  return answer(res, site, () =>
    operations.deleteFolder(site, getQueryValue(req, "folder", "")),
  );
}

module.exports = {
  listSiteFolders,
  createFolder,
  updateFolder,
  deleteFolder,
  failure,
  optionsOf,
};
