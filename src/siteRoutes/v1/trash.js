/**
 * The site's trash (haxtheweb/issues#3466):
 *   GET    /x/api/v1/trash                    listTrash
 *   POST   /x/api/v1/trash/:trashId/restore   restoreTrashItem
 *   DELETE /x/api/v1/trash/:trashId           purgeTrashItem
 *   DELETE /x/api/v1/trash                    emptyTrash
 * Bearer + site token are enforced by the site API policy from site-spec.yaml
 * before these run. Mirrors siteRoutes/v1/trash.php in haxcms-php.
 */
const siteTrash = require("../../lib/siteTrash.js");
const {
  resolveSiteForRequest,
  assertSiteFeature,
} = require("./siteRouteUtils.js");

async function trashSite(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    res.status(404).json({ status: 404, data: { message: "Site not found" } });
    return null;
  }
  if (
    !assertSiteFeature(
      site,
      res,
      "deletePage",
      "Delete is disabled for this site",
    )
  ) {
    return null;
  }
  return site;
}

function trashIdOf(req) {
  return req && req.params && typeof req.params.trashId === "string"
    ? req.params.trashId
    : "";
}

async function listTrash(req, res) {
  const site = await trashSite(req, res);
  if (!site) {
    return;
  }
  res.json({ status: 200, data: { items: siteTrash.listEntries(site) } });
}

async function restoreTrashItem(req, res) {
  const site = await trashSite(req, res);
  if (!site) {
    return;
  }
  const result = await siteTrash.restore(site, trashIdOf(req));
  if (!result.page) {
    res
      .status(result.status)
      .json({ status: result.status, data: { message: result.message } });
    return;
  }
  res.json({ status: 200, data: result.page });
}

async function purgeTrashItem(req, res) {
  const site = await trashSite(req, res);
  if (!site) {
    return;
  }
  const trashId = trashIdOf(req);
  if (!siteTrash.purge(site, trashId)) {
    res
      .status(404)
      .json({ status: 404, data: { message: "Trash entry not found" } });
    return;
  }
  res.json({ status: 200, data: { id: trashId } });
}

async function emptyTrash(req, res) {
  const site = await trashSite(req, res);
  if (!site) {
    return;
  }
  res.json({ status: 200, data: { purged: siteTrash.emptyTrash(site) } });
}

module.exports = { listTrash, restoreTrashItem, purgeTrashItem, emptyTrash };
