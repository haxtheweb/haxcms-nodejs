const fs = require("node:fs/promises");
const path = require("node:path");
const store = require("./customCodeStore.js");
const preview = require("./customCodePreview.js");
const { siteOwner, customCodeSiteKey } = require("./customCodeOwnership.js");

function isSiteRoute(req) {
  return String(req.route && req.route.path).includes(
    "/x/api/v1/configuration/custom-code",
  );
}

async function resolve(haxcms, req, account) {
  const query = req.query || {};
  const scope =
    query.scope === undefined
      ? isSiteRoute(req)
        ? "site"
        : "user"
      : query.scope;
  const siteRoute = isSiteRoute(req);
  const reauthentication = String(req.route && req.route.path).endsWith(
    "session/reauthenticate",
  );
  if (
    !["user", "site"].includes(scope) ||
    (siteRoute && scope !== "site") ||
    (!siteRoute && !reauthentication && scope !== "user") ||
    (scope === "user" &&
      (query.siteId !== undefined || query.siteName !== undefined))
  )
    throw store.failure(
      "CODE_INPUT_INVALID",
      "Choose a valid custom-code scope and site.",
      400,
    );
  if (scope === "user") return { scope, user: account.user, key: null };
  if (
    typeof query.siteId !== "string" ||
    !query.siteId ||
    query.siteId.length > 256 ||
    typeof query.siteName !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(query.siteName)
  )
    throw store.failure(
      "CODE_INPUT_INVALID",
      "Choose a site from your authorized sites.",
      400,
    );
  const site = await haxcms.loadSite(query.siteName);
  if (
    !site ||
    site.manifest.id !== query.siteId ||
    site.manifest.metadata.site.name !== query.siteName ||
    (await siteOwner(haxcms, site)) !== account.user
  )
    throw store.failure(
      "PERMISSION_DENIED",
      "You cannot manage custom code for this site. Your draft is preserved.",
      403,
    );
  const key = await customCodeSiteKey(haxcms, site);
  if (!key)
    throw store.failure(
      "PERMISSION_DENIED",
      "Site is outside your ownership boundary.",
      403,
    );
  return { scope, user: account.user, key, site, siteId: site.manifest.id };
}

async function listSites(haxcms, account, req) {
  let entries = [];
  try {
    entries = await fs.readdir(
      path.join(haxcms.HAXCMS_ROOT, haxcms.sitesDirectory),
    );
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  // loadSite also supports the single-site installation context.
  if (!entries.length)
    entries = [path.basename(path.resolve(haxcms.HAXCMS_ROOT))];
  const sites = [];
  for (const name of entries) {
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) continue;
    const site = await haxcms.loadSite(name);
    if (!site || (await siteOwner(haxcms, site)) !== account.user) continue;
    const key = await customCodeSiteKey(haxcms, site);
    if (!key) continue;
    const siteName = site.manifest.metadata.site.name;
    const theme =
      site.manifest.metadata.theme && site.manifest.metadata.theme.element;
    if (
      sites.some(
        (entry) => entry.id === site.manifest.id && entry.name === siteName,
      )
    )
      continue;
    sites.push({
      id: site.manifest.id,
      name: siteName,
      title: site.manifest.title || siteName,
      key,
      ...(typeof theme === "string" && theme ? { theme } : {}),
      url: preview.siteUrl(haxcms, site),
      ...(req && preview.available(req, haxcms, site)
        ? {
            previewUrl: `${haxcms.basePath}system/custom-code/preview/${siteName}`,
          }
        : {}),
    });
  }
  return sites.sort((a, b) => a.title.localeCompare(b.title));
}
module.exports = { resolve, listSites, isSiteRoute };
