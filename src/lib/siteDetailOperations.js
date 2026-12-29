const { createStatusError } = require("./nodeDetailOperations.js");
const { applySettings } = require("./siteSettings.js");
const lineage = require("./lineage.js");

/**
 * Single-field site operations: the site-level counterpart of the node
 * detail operations (updateItem setTitle / setDescription / setIcon).
 * One operation changes one value in site.json and nothing else, so a
 * theme or Merlin can change the site title in place without sending the
 * whole Details or SEO form.
 *
 * The rule each value follows is the shared one (siteSettings.js), the same
 * as the settings screens and /x/api/v1/site/settings.
 *
 * Invariants:
 * - only the named field (and metadata.site.updated) changes
 * - removing the banner image removes its alt text; the alt text alone can
 *   be empty (a decorative banner)
 * - the title, description, logo and license appear in the generated files
 *   (manifest.json names the site by its title), so changing any of them
 *   rebuilds those files, as the SEO settings save does
 *   (haxtheweb/issues#3593 T6)
 */
const SITE_DETAIL_OPERATIONS = {
  setTitle: { setting: "title" },
  setDescription: { setting: "description" },
  setIcon: { setting: "icon", blank: true },
  setImage: { setting: "image", blank: true },
  setImageAlt: { setting: "imageAlt" },
  setAuthorName: { setting: "authorName", blank: true },
  setAuthorImage: { setting: "authorImage", blank: true },
  setLogo: { setting: "logo", blank: true },
  setLicense: { setting: "license" },
  setAuthorEmail: { setting: "authorEmail", blank: true },
  setAuthorSocialLink: { setting: "authorSocialLink", blank: true },
  setAuthorSocialLink2: { setting: "authorSocialLink2", blank: true },
  setAttribution: { setting: "attribution" },
};

// operations whose value appears in the generated files
const REBUILDS_MANAGED_FILES = new Set([
  "setTitle",
  "setDescription",
  "setLogo",
  "setLicense",
]);

function hasBanner(site) {
  return !!site.manifest.metadata.theme.variables.image;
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
  if (
    !Object.prototype.hasOwnProperty.call(SITE_DETAIL_OPERATIONS, operation)
  ) {
    throw createStatusError(400, `Unsupported site operation "${operation}"`);
  }
  const { setting, blank } = SITE_DETAIL_OPERATIONS[operation];
  const has = Object.prototype.hasOwnProperty.call(details, setting);
  let value = has ? details[setting] : undefined;
  if (setting === "title" && typeof value !== "string") {
    value = "";
  } else if (setting === "license" && typeof value !== "string") {
    value = "";
  } else if (setting !== "attribution") {
    if (!has || (value === null && !blank)) {
      throw createStatusError(400, `${setting} is required for ${operation}`);
    }
    if (value !== null && typeof value !== "string") {
      throw createStatusError(400, `${setting} must be text`);
    }
  }
  applySettings(site, { [setting]: value }, [setting]);
  // the alt text describes the banner, so it goes with it; an empty
  // description or alt text is a value, not a missing one
  if (operation === "setImage" && !hasBanner(site)) {
    delete site.manifest.metadata.theme.variables.imageAlt;
  }
  if (operation === "setDescription" && !site.manifest.description) {
    site.manifest.description = "";
  }
  if (operation === "setImageAlt") {
    const { variables } = site.manifest.metadata.theme;
    variables.imageAlt = variables.imageAlt || "";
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
