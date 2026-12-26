const { stripTags } = require("./phpStrings.js");
const {
  sanitizeSettingText,
  sanitizeURLValue,
} = require("./sanitizeContent.js");
const { createStatusError } = require("./nodeDetailOperations.js");
const { platformAllows } = require("./platformFeatures.js");
const { isUnsafeRelativePath } = require("./pathConfinement.js");
const { normalizeLicenseValue } = require("./licenses.js");
const lineage = require("./lineage.js");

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
 * - the logo (metadata.site.logo) is tag-free, passes the URL allow-list and
 *   is never a path that leaves the site (no `..` segment, not absolute):
 *   it is read from disk to size the site's icons. An empty value removes
 *   it. It belongs to the SEO settings (seoManifest)
 * - the license (manifest.license) is a code on the license list
 *   (licenses.js); anything else, empty included, is refused
 * - attribution (metadata.site.settings.attribution) is true or false, an
 *   author setting; turning it off is refused (409) while the site holds a
 *   lineage (lineage.js)
 * - the author's email is a plain address, and the author's two social
 *   links pass the URL allow-list; an empty value removes either. Author
 *   settings, like the name and image
 * - the logo and license appear in the generated files, so changing either
 *   rebuilds them, as the SEO settings save does
 */
const SITE_DETAIL_OPERATIONS = new Set([
  "setTitle",
  "setDescription",
  "setIcon",
  "setImage",
  "setImageAlt",
  "setAuthorName",
  "setAuthorImage",
  "setLogo",
  "setLicense",
  "setAuthorEmail",
  "setAuthorSocialLink",
  "setAuthorSocialLink2",
  "setAttribution",
]);

// operations whose value appears in the generated files
const REBUILDS_MANAGED_FILES = new Set(["setLogo", "setLicense"]);

const EMAIL = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;

// operations that change a settings form a platform can turn off
const OPERATION_CAPABILITIES = {
  setAuthorName: "authorManifest",
  setAuthorImage: "authorManifest",
  setLicense: "authorManifest",
  setAuthorEmail: "authorManifest",
  setAuthorSocialLink: "authorManifest",
  setAuthorSocialLink2: "authorManifest",
  setAttribution: "authorManifest",
  setLogo: "seoManifest",
};

const CAPABILITY_REFUSED = {
  authorManifest: "Author settings are disabled for this site",
  seoManifest: "SEO settings are disabled for this site",
};

// the operation's value: a string, or null / "" to remove it; anything
// else (or no value at all) is refused
function optionalString(details, key) {
  if (!Object.prototype.hasOwnProperty.call(details, key)) {
    throw createStatusError(400, `${key} is required`);
  }
  const value = details[key];
  if (value === null) {
    return "";
  }
  if (typeof value !== "string") {
    throw createStatusError(400, `${key} must be text`);
  }
  return value.trim();
}

function ensureSiteMetadata(site) {
  if (
    !site.manifest.metadata.site ||
    typeof site.manifest.metadata.site !== "object"
  ) {
    site.manifest.metadata.site = {};
  }
  return site.manifest.metadata.site;
}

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
    authorEmail: author.email || "",
    authorSocialLink: author.socialLink || "",
    authorSocialLink2: author.socialLink2 || "",
    logo:
      site.manifest.metadata &&
      site.manifest.metadata.site &&
      site.manifest.metadata.site.logo
        ? site.manifest.metadata.site.logo
        : "",
    license: site.manifest.license || "",
    attribution: lineage.attributionOn(site),
    updated:
      site.manifest.metadata && site.manifest.metadata.site
        ? site.manifest.metadata.site.updated
        : null,
  };
}

async function applySiteDetailOperation(site, details = {}, opts = {}) {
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
    throw createStatusError(403, CAPABILITY_REFUSED[capability]);
  }
  const has = (key) => Object.prototype.hasOwnProperty.call(details, key);
  switch (operation) {
    case "setTitle": {
      const title =
        has("title") && typeof details.title === "string"
          ? stripTags(details.title).trim()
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
      site.manifest.description = stripTags(details.description).trim();
      break;
    case "setIcon": {
      if (!has("icon")) {
        throw createStatusError(400, "icon is required for setIcon");
      }
      const variables = ensureThemeVariables(site);
      if (details.icon !== "" && details.icon !== null) {
        // the same rule as the appearance settings icon: saving it again
        // never encodes an & twice
        variables.icon = sanitizeSettingText(details.icon);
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
      // stripTags then the shared URL allow-list, the same steps as
      // haxcms-php (the two full saves filter differently; this does not)
      const image = sanitizeURLValue(stripTags(raw).trim(), "");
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
      variables.imageAlt = stripTags(details.imageAlt).trim();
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
        details.authorName === null ? "" : stripTags(details.authorName).trim();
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
      const image = sanitizeURLValue(stripTags(raw).trim(), "");
      if (!image) {
        throw createStatusError(
          400,
          "authorImage must be a file path or web address",
        );
      }
      author.image = image;
      break;
    }
    case "setLogo": {
      const raw = optionalString(details, "logo");
      ensureSiteMetadata(site);
      if (raw === "") {
        delete site.manifest.metadata.site.logo;
        break;
      }
      const logo = sanitizeURLValue(stripTags(raw).trim(), "");
      // the logo is read from disk to size the site's icons: it never
      // names a path outside the site
      if (!logo || isUnsafeRelativePath(logo)) {
        throw createStatusError(
          400,
          "logo must be a file in the site or a web address",
        );
      }
      site.manifest.metadata.site.logo = logo;
      break;
    }
    case "setLicense": {
      const code = normalizeLicenseValue(
        has("license") && typeof details.license === "string"
          ? stripTags(details.license)
          : "",
      );
      if (!code) {
        throw createStatusError(400, "license must be a license on the list");
      }
      site.manifest.license = code;
      break;
    }
    case "setAttribution": {
      // opt in to attribution (haxtheweb/issues#2743); it stays on while
      // the site holds a lineage, so credit that came with a remix can't be
      // switched off
      if (!has("attribution") || typeof details.attribution !== "boolean") {
        throw createStatusError(400, "attribution must be true or false");
      }
      if (!details.attribution && lineage.attributionRequired(site)) {
        throw createStatusError(
          409,
          "This site credits work it was remixed from, so attribution stays on",
        );
      }
      ensureSiteMetadata(site);
      if (
        !site.manifest.metadata.site.settings ||
        typeof site.manifest.metadata.site.settings !== "object"
      ) {
        site.manifest.metadata.site.settings = {};
      }
      site.manifest.metadata.site.settings.attribution = details.attribution;
      break;
    }
    case "setAuthorEmail": {
      const raw = optionalString(details, "authorEmail");
      const author = ensureAuthor(site);
      const email = stripTags(raw).trim();
      if (email === "") {
        delete author.email;
        break;
      }
      if (email.length > 254 || !EMAIL.test(email)) {
        throw createStatusError(400, "authorEmail must be an email address");
      }
      author.email = email;
      break;
    }
    case "setAuthorSocialLink":
    case "setAuthorSocialLink2": {
      const key =
        operation === "setAuthorSocialLink" ? "socialLink" : "socialLink2";
      const field =
        operation === "setAuthorSocialLink"
          ? "authorSocialLink"
          : "authorSocialLink2";
      const raw = optionalString(details, field);
      const author = ensureAuthor(site);
      if (raw === "") {
        delete author[key];
        break;
      }
      const link = sanitizeURLValue(stripTags(raw).trim(), "");
      if (!link) {
        throw createStatusError(400, `${field} must be a web address`);
      }
      author[key] = link;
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
  // a plugin may refuse the change before anything is written
  const pluginSave =
    typeof opts.beforeSave === "function" ? await opts.beforeSave(site) : null;
  if (pluginSave && pluginSave.veto) {
    return { operation, veto: pluginSave.veto };
  }
  await site.manifest.save(false);
  if (pluginSave) {
    await pluginSave.after();
  }
  if (REBUILDS_MANAGED_FILES.has(operation)) {
    await site.rebuildManagedFiles();
  }
  await site.updateAlternateFormats();
  await site.gitCommit(`Site operation: ${operation}`);
  return { operation, site: siteDetailsSummary(site) };
}

module.exports = {
  applySiteDetailOperation,
  siteDetailsSummary,
  SITE_DETAIL_OPERATIONS,
};
