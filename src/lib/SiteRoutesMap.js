function toPascalCaseFromKebab(value = "") {
  return String(value || "")
    .split("-")
    .filter((part) => part !== "")
    .map((part) => part.charAt(0).toUpperCase() + part.substring(1))
    .join("");
}

function toSingularEntityType(entityType = "") {
  const cleanEntityType = String(entityType || "");
  if (cleanEntityType.length <= 1) {
    return cleanEntityType;
  }
  if (
    cleanEntityType.toLowerCase().endsWith("ies") &&
    cleanEntityType.length > 3
  ) {
    return cleanEntityType.substring(0, cleanEntityType.length - 3) + "y";
  }
  if (
    cleanEntityType.toLowerCase().endsWith("s") &&
    !cleanEntityType.toLowerCase().endsWith("ss")
  ) {
    return cleanEntityType.substring(0, cleanEntityType.length - 1);
  }
  return cleanEntityType;
}

function lowerFirst(value = "") {
  const cleanValue = String(value || "");
  if (cleanValue === "") {
    return "";
  }
  return cleanValue.charAt(0).toLowerCase() + cleanValue.substring(1);
}

function resolveNamedExportHandler(moduleReference, exportName = "") {
  if (
    !moduleReference ||
    typeof moduleReference !== "object" ||
    Array.isArray(moduleReference)
  ) {
    return null;
  }
  if (!Object.prototype.hasOwnProperty.call(moduleReference, exportName)) {
    return null;
  }
  const handler = moduleReference[exportName];
  if (typeof handler === "function") {
    return handler;
  }
  return null;
}

function resolveCollectionHandler(moduleReference, listExportName = "") {
  const listHandler = resolveNamedExportHandler(
    moduleReference,
    listExportName,
  );
  if (listHandler) {
    return listHandler;
  }
  if (typeof moduleReference === "function") {
    return moduleReference;
  }
  return null;
}

function addRouteHandler(
  routesMap,
  method = "get",
  route = "",
  handler = null,
) {
  if (typeof handler !== "function") {
    return;
  }
  const normalizedMethod = String(method || "get").toLowerCase();
  if (!routesMap[normalizedMethod]) {
    routesMap[normalizedMethod] = {};
  }
  routesMap[normalizedMethod][route] = handler;
}

const discoveryApiRoute = require("../siteRoutes/discovery/api.js");
const discoveryOpenApiRoute = require("../siteRoutes/discovery/openapi.js");
const v1ExportRoutes = require("../siteRoutes/v1/exports.js");
const v1RevisionRoutes = require("../siteRoutes/v1/revisions.js");
const v1TrashRoutes = require("../siteRoutes/v1/trash.js");
const v1BlocksRoutes = require("../siteRoutes/v1/blocks.js");
const v1ThemesRoutes = require("../siteRoutes/v1/themes.js");
const v1SiteRoutes = require("../siteRoutes/v1/site.js");
const v1SiteDetailsRoutes = require("../siteRoutes/v1/siteDetails.js");
const v1ContentRoutes = require("../siteRoutes/v1/content.js");
const v1ContentBlockRoutes = require("../siteRoutes/v1/contentBlocks.js");
const v1LinkCheckRoutes = require("../siteRoutes/v1/linkChecks.js");
const v1MediaIndexRoutes = require("../siteRoutes/v1/mediaIndex.js");
const v1PageCheckRoutes = require("../siteRoutes/v1/pageCheck.js");
const v1InsightsRoutes = require("../siteRoutes/v1/insights.js");

const V1_ENTITY_ROUTE_DEFINITIONS = [
  { route: "site", file: "site", detailParam: "" },
  { route: "entities", file: "entities", detailParam: "" },
  { route: "schemas", file: "schemas", detailParam: "" },
  { route: "items", file: "items", detailParam: "idOrSlug" },
  { route: "content", file: "content", detailParam: "idOrSlug" },
  { route: "files", file: "files", detailParam: "fileUuid" },
  { route: "tags", file: "tags", detailParam: "" },
  { route: "search", file: "search", detailParam: "" },
  {
    route: "custom-elements",
    file: "customElements",
    detailParam: "webcomponentName",
  },
  { route: "blocks", file: "blocks", detailParam: "webcomponentName" },
  { route: "themes", file: "themes", detailParam: "themeName" },
  { route: "reports", file: "reports", detailParam: "report" },
  { route: "analytics", file: "analytics", detailParam: "" },
];

const SiteRoutesMap = {
  get: {
    "": discoveryApiRoute,
    openapi: discoveryOpenApiRoute,
    "openapi.json": discoveryOpenApiRoute,
    "openapi.yaml": discoveryOpenApiRoute,
  },
  post: {},
  put: {},
  patch: {},
  delete: {},
};

for (let i = 0; i < V1_ENTITY_ROUTE_DEFINITIONS.length; i++) {
  const definition = V1_ENTITY_ROUTE_DEFINITIONS[i];
  const moduleReference = require(`../siteRoutes/v1/${definition.file}.js`);
  const collectionRoute = `v1/${definition.route}`;
  const entityType = toPascalCaseFromKebab(definition.route);
  const singularEntityType = toSingularEntityType(entityType);
  const singularEntityName = lowerFirst(singularEntityType);
  const listExportName = `list${entityType}`;
  const detailExportName = `${singularEntityName}Detail`;
  const createExportName = `create${singularEntityType}`;
  const updateExportName = `update${singularEntityType}`;
  const deleteExportName = `delete${singularEntityType}`;

  addRouteHandler(
    SiteRoutesMap,
    "get",
    collectionRoute,
    resolveCollectionHandler(moduleReference, listExportName),
  );
  addRouteHandler(
    SiteRoutesMap,
    "post",
    collectionRoute,
    resolveNamedExportHandler(moduleReference, createExportName),
  );
  if (definition.detailParam && definition.route !== "themes") {
    const detailRoute = `${collectionRoute}/:${definition.detailParam}`;
    addRouteHandler(
      SiteRoutesMap,
      "get",
      detailRoute,
      resolveNamedExportHandler(moduleReference, detailExportName),
    );
    addRouteHandler(
      SiteRoutesMap,
      "patch",
      detailRoute,
      resolveNamedExportHandler(moduleReference, updateExportName),
    );
    addRouteHandler(
      SiteRoutesMap,
      "delete",
      detailRoute,
      resolveNamedExportHandler(moduleReference, deleteExportName),
    );
  }
}

// haxtheweb/issues#2743: where a remixed site came from (public)
const v1LineageRoutes = require("../siteRoutes/v1/lineage.js");
addRouteHandler(SiteRoutesMap, "get", "v1/lineage", v1LineageRoutes.getLineage);
addRouteHandler(
  SiteRoutesMap,
  "put",
  "v1/lineage",
  v1LineageRoutes.saveLineage,
);

// haxtheweb/issues#3483: what a site says about itself in site.json
const v1SiteSettingsRoutes = require("../siteRoutes/v1/siteSettings.js");
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/site/settings",
  v1SiteSettingsRoutes.getSiteSettings,
);
addRouteHandler(
  SiteRoutesMap,
  "patch",
  "v1/site/settings",
  v1SiteSettingsRoutes.updateSiteSettings,
);

// haxtheweb/issues#3483: a site's publishing settings, its Waypoint wiring
// (private)
const v1PublishingRoutes = require("../siteRoutes/v1/publishing.js");
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/publishing",
  v1PublishingRoutes.getPublishing,
);
addRouteHandler(
  SiteRoutesMap,
  "put",
  "v1/publishing",
  v1PublishingRoutes.savePublishing,
);

// haxtheweb/issues#3580: old page addresses that still work
const v1RedirectsRoutes = require("../siteRoutes/v1/redirects.js");
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/redirects",
  v1RedirectsRoutes.listRedirects,
);
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/redirects",
  v1RedirectsRoutes.addRedirect,
);
addRouteHandler(
  SiteRoutesMap,
  "delete",
  "v1/redirects",
  v1RedirectsRoutes.deleteRedirects,
);

// haxtheweb/issues#3499: a template carries the files it uses
const v1TemplateFilesRoutes = require("../siteRoutes/v1/templateFiles.js");
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/templates/:key/files",
  v1TemplateFilesRoutes.carryTemplateFiles,
);
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/templates/:key/use",
  v1TemplateFilesRoutes.useTemplate,
);

// haxtheweb/issues#3055: the records of a jos.index type (regions, templates)
const v1EntityRecordRoutes = require("../siteRoutes/v1/entityRecords.js");
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/entities/:type",
  v1EntityRecordRoutes.listEntityRecords,
);
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/entities/:type",
  v1EntityRecordRoutes.createEntityRecord,
);
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/entities/:type/:key",
  v1EntityRecordRoutes.entityRecordDetail,
);
addRouteHandler(
  SiteRoutesMap,
  "put",
  "v1/entities/:type/:key",
  v1EntityRecordRoutes.saveEntityRecord,
);
addRouteHandler(
  SiteRoutesMap,
  "delete",
  "v1/entities/:type/:key",
  v1EntityRecordRoutes.deleteEntityRecord,
);

// haxtheweb/issues#3525: the folders under files/
const v1FolderRoutes = require("../siteRoutes/v1/folders.js");
for (const [method, handler] of [
  ["get", v1FolderRoutes.listSiteFolders],
  ["post", v1FolderRoutes.createFolder],
  ["patch", v1FolderRoutes.updateFolder],
  ["delete", v1FolderRoutes.deleteFolder],
]) {
  addRouteHandler(SiteRoutesMap, method, "v1/folders", handler);
}

// haxtheweb/issues#1149: replace an image's contents with a browser-made one
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/files/:fileUuid/content",
  require("../siteRoutes/v1/files.js").replaceFileContent,
);
addRouteHandler(SiteRoutesMap, "patch", "v1/site", v1SiteRoutes.updateSite);
addRouteHandler(
  SiteRoutesMap,
  "patch",
  "v1/site/appearance",
  v1SiteRoutes.updateSiteAppearance,
);
addRouteHandler(
  SiteRoutesMap,
  "patch",
  "v1/site/platform",
  v1SiteRoutes.updateSitePlatform,
);
addRouteHandler(
  SiteRoutesMap,
  "patch",
  "v1/site/blocks",
  v1SiteRoutes.updateSiteBlocks,
);
addRouteHandler(
  SiteRoutesMap,
  "patch",
  "v1/site/editor",
  v1SiteRoutes.updateSiteEditor,
);
addRouteHandler(
  SiteRoutesMap,
  "patch",
  "v1/site/seo",
  v1SiteRoutes.updateSiteSeo,
);
addRouteHandler(
  SiteRoutesMap,
  "patch",
  "v1/site/details",
  v1SiteDetailsRoutes.updateSiteDetails,
);
addRouteHandler(
  SiteRoutesMap,
  "patch",
  "v1/site/outline",
  v1SiteRoutes.updateSiteOutline,
);
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/site/normalize-slugs",
  v1SiteRoutes.normalizeSiteSlugs,
);
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/site/updateAlternativeFormats",
  v1SiteRoutes.updateSiteAlternativeFormats,
);
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/content/:idOrSlug/blocks",
  v1ContentBlockRoutes.listContentBlocks,
);
addRouteHandler(
  SiteRoutesMap,
  "patch",
  "v1/content/:idOrSlug/blocks",
  v1ContentBlockRoutes.updateContentBlocks,
);
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/site/check-links",
  v1LinkCheckRoutes.checkSiteLinks,
);
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/site/check-links",
  v1LinkCheckRoutes.getSiteLinkChecks,
);
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/site/media-index",
  v1MediaIndexRoutes.rebuildSiteMediaIndex,
);
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/site/page-check",
  v1PageCheckRoutes.reportSitePageCheck,
);
// haxtheweb/issues#3574: what Reports keeps for a site (private)
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/site/insights",
  v1InsightsRoutes.getSiteInsights,
);
addRouteHandler(
  SiteRoutesMap,
  "patch",
  "v1/site/insights",
  v1InsightsRoutes.updateSiteInsights,
);
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/site/insights/scans",
  v1InsightsRoutes.addSiteInsightsScan,
);
addRouteHandler(
  SiteRoutesMap,
  "patch",
  "v1/content",
  v1ContentRoutes.replaceContent,
);
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/site/export/:format",
  v1ExportRoutes.siteExport,
);
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/site/export/:format",
  v1ExportRoutes.siteExportMutation,
);
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/items/:idOrSlug/revisions",
  v1RevisionRoutes.listItemRevisions,
);
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/items/:idOrSlug/revisions/:revisionId",
  v1RevisionRoutes.itemRevisionDetail,
);
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/items/:idOrSlug/revisions/:revisionId/compare/:compareRevisionId",
  v1RevisionRoutes.compareItemRevisions,
);
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/items/:idOrSlug/revisions/:revisionId/restore",
  v1RevisionRoutes.restoreItemRevision,
);
addRouteHandler(SiteRoutesMap, "get", "v1/trash", v1TrashRoutes.listTrash);
addRouteHandler(SiteRoutesMap, "delete", "v1/trash", v1TrashRoutes.emptyTrash);
addRouteHandler(
  SiteRoutesMap,
  "delete",
  "v1/trash/:trashId",
  v1TrashRoutes.purgeTrashItem,
);
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/trash/:trashId/restore",
  v1TrashRoutes.restoreTrashItem,
);
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/items/:idOrSlug/export/:format",
  v1ExportRoutes.itemExport,
);
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/themes/active",
  v1ThemesRoutes.activeTheme,
);
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/themes/:themeName",
  v1ThemesRoutes.themeDetail,
);
// haxtheweb/issues#3467: a theme's settings for this site
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/themes/:themeName/settings",
  v1ThemesRoutes.themeSettings,
);
addRouteHandler(
  SiteRoutesMap,
  "post",
  "v1/themes/:themeName/settings",
  v1ThemesRoutes.saveThemeSettings,
);
addRouteHandler(
  SiteRoutesMap,
  "get",
  "v1/blocks/:webcomponentName/usage",
  v1BlocksRoutes.blockUsage,
);
module.exports = { SiteRoutesMap };
