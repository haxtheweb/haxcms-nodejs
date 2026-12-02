const stripTagsImport = require("locutus/php/strings/strip_tags");
const strip_tags = stripTagsImport.strip_tags || stripTagsImport;
const {
  sanitizeMetadataValue,
  sanitizeURLValue,
} = require("./sanitizeContent.js");
const { createStatusError } = require("./nodeDetailOperations.js");
const { platformAllows } = require("./platformFeatures.js");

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
 * - the banner image (theme.variables.image) is tag-free and passes the
 *   shared URL allow-list (no script or data addresses); an empty value
 *   removes the banner and its alt text, and a value that does not pass is
 *   refused, not stored as empty
 * - banner alt text is plain text; it can be empty (a decorative banner)
 * - the author's name (metadata.author.name) is plain text and the author's
 *   image (metadata.author.image) passes the same URL allow-list as the
 *   banner; an empty value removes either, and an image that does not pass
 *   is refused. Both belong to the author settings, so a site whose platform
 *   turns those off (authorManifest: false) refuses them
 */
const SITE_DETAIL_OPERATIONS = new Set([
  "setTitle",
  "setDescription",
  "setIcon",
  "setImage",
  "setImageAlt",
  "setAuthorName",
  "setAuthorImage",
]);

// operations that change a settings form a platform can turn off
const OPERATION_CAPABILITIES = {
  setAuthorName: "authorManifest",
  setAuthorImage: "authorManifest",
};

function ensureAuthor(site) {
  if (
    !site.manifest.metadata.author ||
    typeof site.manifest.metadata.author !== "object"
  ) {
    site.manifest.metadata.author = {};
  }
  return site.manifest.metadata.author;
}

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
  const author =
    site.manifest.metadata &&
    site.manifest.metadata.author &&
    typeof site.manifest.metadata.author === "object"
      ? site.manifest.metadata.author
      : {};
  return {
    title: site.manifest.title || "",
    description: site.manifest.description || "",
    icon: variables.icon || "",
    image: variables.image || "",
    imageAlt: variables.imageAlt || "",
    authorName: author.name || "",
    authorImage: author.image || "",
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
  const capability = OPERATION_CAPABILITIES[operation];
  if (capability && !platformAllows(site, capability)) {
    throw createStatusError(403, "Author settings are disabled for this site");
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
    case "setImage": {
      if (
        !has("image") ||
        (details.image !== null && typeof details.image !== "string")
      ) {
        throw createStatusError(400, "image is required for setImage");
      }
      const variables = ensureThemeVariables(site);
      const raw = details.image === null ? "" : details.image.trim();
      if (raw === "") {
        delete variables.image;
        delete variables.imageAlt;
        break;
      }
      // strip_tags then the shared URL allow-list, the same steps as
      // haxcms-php (the two full saves filter differently; this does not)
      const image = sanitizeURLValue(strip_tags(raw).trim(), "");
      if (!image) {
        throw createStatusError(
          400,
          "image must be a file path or web address",
        );
      }
      variables.image = image;
      break;
    }
    case "setImageAlt": {
      if (!has("imageAlt") || typeof details.imageAlt !== "string") {
        throw createStatusError(400, "imageAlt is required for setImageAlt");
      }
      const variables = ensureThemeVariables(site);
      // plain text like setDescription: tags stripped, not entity-encoded
      // (the theme escapes it when it draws the alt attribute)
      variables.imageAlt = strip_tags(details.imageAlt).trim();
      break;
    }
    case "setAuthorName": {
      if (
        !has("authorName") ||
        (details.authorName !== null && typeof details.authorName !== "string")
      ) {
        throw createStatusError(
          400,
          "authorName is required for setAuthorName",
        );
      }
      const author = ensureAuthor(site);
      const name =
        details.authorName === null
          ? ""
          : strip_tags(details.authorName).trim();
      if (name === "") {
        delete author.name;
      } else {
        author.name = name;
      }
      break;
    }
    case "setAuthorImage": {
      if (
        !has("authorImage") ||
        (details.authorImage !== null &&
          typeof details.authorImage !== "string")
      ) {
        throw createStatusError(
          400,
          "authorImage is required for setAuthorImage",
        );
      }
      const author = ensureAuthor(site);
      const raw =
        details.authorImage === null ? "" : details.authorImage.trim();
      if (raw === "") {
        delete author.image;
        break;
      }
      const image = sanitizeURLValue(strip_tags(raw).trim(), "");
      if (!image) {
        throw createStatusError(
          400,
          "authorImage must be a file path or web address",
        );
      }
      author.image = image;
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
