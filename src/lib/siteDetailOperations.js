const stripTagsImport = require("locutus/php/strings/strip_tags");
const strip_tags = stripTagsImport.strip_tags || stripTagsImport;
const { sanitizeMetadataValue } = require("./sanitizeContent.js");
const { createStatusError } = require("./nodeDetailOperations.js");

/**
 * Single-field site operations: the site-level counterpart of the node
 * detail operations (updateItem setTitle / setDescription / setIcon).
 * One operation changes one value in site.json and nothing else, so a
 * theme or Merlin can change the site title in place without sending the
 * whole Details or SEO form.
 *
 * Invariants:
 * - only the named field (and metadata.site.updated) changes
 * - the site title is trimmed and can never be blank
 * - an empty description is allowed; an empty icon removes the icon
 */
const SITE_DETAIL_OPERATIONS = new Set([
  "setTitle",
  "setDescription",
  "setIcon",
]);

function ensureThemeVariables(site) {
  if (
    !site.manifest.metadata.theme ||
    typeof site.manifest.metadata.theme !== "object"
  ) {
    site.manifest.metadata.theme = {};
  }
  if (
    !site.manifest.metadata.theme.variables ||
    typeof site.manifest.metadata.theme.variables !== "object"
  ) {
    site.manifest.metadata.theme.variables = {};
  }
  return site.manifest.metadata.theme.variables;
}

function siteDetailsSummary(site) {
  const variables =
    site.manifest.metadata &&
    site.manifest.metadata.theme &&
    site.manifest.metadata.theme.variables
      ? site.manifest.metadata.theme.variables
      : {};
  return {
    title: site.manifest.title || "",
    description: site.manifest.description || "",
    icon: variables.icon || "",
    updated:
      site.manifest.metadata && site.manifest.metadata.site
        ? site.manifest.metadata.site.updated
        : null,
  };
}

async function applySiteDetailOperation(site, details = {}) {
  if (!site || !site.manifest || !site.manifest.metadata) {
    throw createStatusError(404, "Unable to resolve site context");
  }
  const operation =
    details && typeof details.operation === "string"
      ? details.operation.trim()
      : "";
  if (!SITE_DETAIL_OPERATIONS.has(operation)) {
    throw createStatusError(400, `Unsupported site operation "${operation}"`);
  }
  const has = (key) => Object.prototype.hasOwnProperty.call(details, key);
  switch (operation) {
    case "setTitle": {
      const title =
        has("title") && typeof details.title === "string"
          ? strip_tags(details.title).trim()
          : "";
      if (title === "" || title.toLowerCase() === "null") {
        throw createStatusError(400, "A site title is required");
      }
      site.manifest.title = title;
      break;
    }
    case "setDescription":
      if (!has("description") || typeof details.description !== "string") {
        throw createStatusError(
          400,
          "description is required for setDescription",
        );
      }
      site.manifest.description = strip_tags(details.description).trim();
      break;
    case "setIcon": {
      if (!has("icon")) {
        throw createStatusError(400, "icon is required for setIcon");
      }
      const variables = ensureThemeVariables(site);
      if (details.icon !== "" && details.icon !== null) {
        variables.icon = sanitizeMetadataValue(String(details.icon));
      } else {
        delete variables.icon;
      }
      break;
    }
  }
  if (
    !site.manifest.metadata.site ||
    typeof site.manifest.metadata.site !== "object"
  ) {
    site.manifest.metadata.site = {};
  }
  site.manifest.metadata.site.updated = Math.floor(Date.now() / 1000);
  await site.manifest.save(false);
  await site.updateAlternateFormats();
  await site.gitCommit(`Site operation: ${operation}`);
  return { operation, site: siteDetailsSummary(site) };
}

module.exports = {
  applySiteDetailOperation,
  siteDetailsSummary,
  SITE_DETAIL_OPERATIONS,
};
