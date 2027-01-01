"use strict";

/**
 * Site settings (haxtheweb/issues#3483): the one set of rules for the values
 * a site keeps about itself in site.json (title, description, license,
 * metadata.author, metadata.site and metadata.site.settings). Every door
 * uses it: the site details, SEO and appearance screens, in-place edits
 * (siteDetailOperations.js) and /x/api/v1/site/settings.
 * Spec: https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#site-settings-the-site-settings-entity
 * Mirrors haxcms-php lib/HAXCMSSiteSettings.php.
 *
 * Invariants:
 * - values stay at the keys they have always had; nothing moves
 * - reading never checks: a value an old site holds is answered as it is
 * - every value of a save is checked before any is written, so a refused
 *   save changes nothing
 * - only the named keys change; a key this file does not know is kept
 * - a license or email that did not change is always accepted, so an old
 *   value can't block saving the others
 * - an address passes the URL allow-list; one that does not is refused, not
 *   stored as empty
 * - the logo never names a path outside the site: it is read from disk
 * - attribution stays on while the site holds a lineage
 */

const { stripTags } = require("./phpStrings.js");
const {
  sanitizeSettingText,
  sanitizeURLChars,
  sanitizeURLValue,
} = require("./sanitizeContent.js");
const { toPlainText } = require("./sanitizePageMetadata.js");
const { isUnsafeRelativePath } = require("./pathConfinement.js");
const { normalizeLicenseValue } = require("./licenses.js");
const { normalizeSameAsList } = require("./sameAs.js");
const {
  normalizeKeywords,
  normalizeMcpServers,
} = require("./siteDiscovery.js");
const { platformAllows } = require("./platformFeatures.js");
const lineage = require("./lineage.js");

const EMAIL = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f]/g;

const AUTHOR = ["metadata", "author"];
const SITE = ["metadata", "site"];
const SETTINGS = ["metadata", "site", "settings"];
const VARIABLES = ["metadata", "theme", "variables"];

// name: { at: the object that holds it, key, rule, form: the settings form a
// platform can turn off, theme: an appearance value, not a site setting }
const FIELDS = {
  title: { at: [], key: "title", rule: "title" },
  description: { at: [], key: "description", rule: "text" },
  license: { at: [], key: "license", rule: "license", form: "authorManifest" },
  attribution: {
    at: SETTINGS,
    key: "attribution",
    rule: "attribution",
    form: "authorManifest",
  },
  authorName: { at: AUTHOR, key: "name", rule: "text", form: "authorManifest" },
  authorImage: {
    at: AUTHOR,
    key: "image",
    rule: "file",
    form: "authorManifest",
  },
  authorEmail: {
    at: AUTHOR,
    key: "email",
    rule: "email",
    form: "authorManifest",
  },
  authorPhone: {
    at: AUTHOR,
    key: "phone",
    rule: "text",
    form: "authorManifest",
  },
  authorLocation: {
    at: AUTHOR,
    key: "location",
    rule: "text",
    form: "authorManifest",
  },
  authorWebsite: {
    at: AUTHOR,
    key: "website",
    rule: "link",
    form: "authorManifest",
  },
  authorWebsite2: {
    at: AUTHOR,
    key: "website2",
    rule: "link",
    form: "authorManifest",
  },
  authorSocialLink: {
    at: AUTHOR,
    key: "socialLink",
    rule: "link",
    form: "authorManifest",
  },
  authorSocialLink2: {
    at: AUTHOR,
    key: "socialLink2",
    rule: "link",
    form: "authorManifest",
  },
  logo: { at: SITE, key: "logo", rule: "logo", form: "seoManifest" },
  domain: { at: SITE, key: "domain", rule: "domain", form: "seoManifest" },
  sameAs: { at: SITE, key: "sameAs", rule: "sameAs", form: "seoManifest" },
  keywords: {
    at: SITE,
    key: "keywords",
    rule: "keywords",
    form: "seoManifest",
  },
  mcp: { at: SITE, key: "mcp", rule: "mcp", form: "seoManifest" },
  homePageId: {
    at: SITE,
    key: "homePageId",
    rule: "page",
    form: "siteManifest",
  },
  lang: { at: SETTINGS, key: "lang", rule: "setting", form: "seoManifest" },
  gaID: { at: SETTINGS, key: "gaID", rule: "setting", form: "seoManifest" },
  private: { at: SETTINGS, key: "private", rule: "flag", form: "seoManifest" },
  canonical: {
    at: SETTINGS,
    key: "canonical",
    rule: "flag",
    form: "seoManifest",
  },
  pathauto: {
    at: SETTINGS,
    key: "pathauto",
    rule: "flag",
    form: "seoManifest",
  },
  publishPagesOn: {
    at: SETTINGS,
    key: "publishPagesOn",
    rule: "flag",
    form: "seoManifest",
  },
  // absent means off: a visitor sees a "Log in" link only where the site's
  // owner asked for one (haxtheweb/issues#2345)
  loginLink: {
    at: SETTINGS,
    key: "loginLink",
    rule: "flag",
    form: "seoManifest",
  },
  // absent means on (siteRedirects.js)
  recordRedirects: {
    at: SETTINGS,
    key: "recordRedirects",
    rule: "flag",
    form: "seoManifest",
  },
  sw: { at: SETTINGS, key: "sw", rule: "flag", form: "siteManifest" },
  forceUpgrade: {
    at: SETTINGS,
    key: "forceUpgrade",
    rule: "flag",
    form: "siteManifest",
  },
  pageCache: {
    at: SETTINGS,
    key: "pageCache",
    rule: "flag",
    form: "siteManifest",
  },
  icon: { at: VARIABLES, key: "icon", rule: "setting", theme: true },
  image: { at: VARIABLES, key: "image", rule: "file", theme: true },
  imageAlt: { at: VARIABLES, key: "imageAlt", rule: "alt", theme: true },
  imageLink: { at: VARIABLES, key: "imageLink", rule: "link", theme: true },
};

const FORM_REFUSED = {
  authorManifest: "Author settings are disabled for this site",
  seoManifest: "SEO settings are disabled for this site",
  siteManifest: "Manifest editing is disabled for this site",
};

const LISTS = {
  sameAs: normalizeSameAsList,
  keywords: normalizeKeywords,
  mcp: normalizeMcpServers,
};

class SiteSettingsError extends Error {
  constructor(status, message, setting = "") {
    super(message);
    this.name = "SiteSettingsError";
    this.status = status;
    this.setting = setting;
  }
}

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function asText(value) {
  return typeof value === "string" || typeof value === "number"
    ? String(value)
    : "";
}

// true, false, or null when the value says neither
function asFlag(value) {
  if (typeof value === "boolean") {
    return value;
  }
  const text = asText(value).trim().toLowerCase();
  if (["1", "true", "on", "yes"].includes(text)) {
    return true;
  }
  return ["0", "false", "off", "no"].includes(text) ? false : null;
}

function holderOf(site, field, create = false) {
  let holder = site.manifest;
  for (const key of field.at) {
    if (!isObject(holder[key])) {
      if (!create) {
        return null;
      }
      holder[key] = {};
    }
    holder = holder[key];
  }
  return holder;
}

function storedValue(site, name) {
  const field = FIELDS[name];
  const holder = holderOf(site, field);
  return holder && hasOwn(holder, field.key) ? holder[field.key] : undefined;
}

/**
 * One value by its rule. Answers { value } to store it, { empty: true } when
 * there is no value, or { keep: true } to leave what is stored; throws
 * SiteSettingsError when the value can't be used.
 */
function checked(site, name, input) {
  const refuse = (message, status = 400) => {
    throw new SiteSettingsError(status, message, name);
  };
  const text = asText(input).trim();
  const answer = (value) => (value === "" ? { empty: true } : { value });
  switch (FIELDS[name].rule) {
    case "title": {
      const title = stripTags(text).trim();
      if (title === "" || title.toLowerCase() === "null") {
        refuse("A site title is required");
      }
      return { value: title };
    }
    case "text":
      return answer(toPlainText(text).trim());
    case "alt":
      // plain text, not entity-encoded: themes escape it when they draw it
      return answer(stripTags(text).trim());
    case "setting":
      return answer(sanitizeSettingText(text));
    case "license": {
      if (text !== "" && text === storedValue(site, name)) {
        return { keep: true };
      }
      const code = normalizeLicenseValue(stripTags(text));
      return code
        ? { value: code }
        : refuse("The license must be one on the list");
    }
    case "email": {
      const email = stripTags(text).trim().replace(/ *@ */, "@");
      if (email === "") {
        return { empty: true };
      }
      if (text === storedValue(site, name)) {
        return { keep: true };
      }
      if (email.length > 254 || !EMAIL.test(email)) {
        refuse("That is not an email address");
      }
      return { value: email };
    }
    case "file":
    case "link":
    case "logo": {
      if (text === "") {
        return { empty: true };
      }
      const address = sanitizeURLValue(
        stripTags(text).replace(CONTROL_CHARACTERS, "").trim(),
        "",
      );
      if (FIELDS[name].rule === "logo") {
        if (!address || isUnsafeRelativePath(address)) {
          refuse("The logo must be a file in this site or a web address");
        }
      } else if (!address) {
        refuse(
          FIELDS[name].rule === "file"
            ? `${name} must be a file path or web address`
            : `${name} must be a web address`,
        );
      }
      return { value: address };
    }
    case "domain": {
      // also written to the CNAME file, so only URL characters are kept
      const domain = sanitizeURLValue(sanitizeURLChars(text), "");
      return text !== "" && domain === ""
        ? refuse("The domain must be a web address")
        : answer(domain);
    }
    case "page": {
      if (text === "") {
        return { empty: true };
      }
      const items = Array.isArray(site.manifest.items)
        ? site.manifest.items
        : [];
      return items.some((item) => item && item.id === text)
        ? { value: text }
        : refuse("The home page must be a page in this site");
    }
    case "flag": {
      const flag = asFlag(input);
      return flag === null ? { keep: true } : { value: flag };
    }
    case "attribution": {
      const flag = asFlag(input);
      if (flag === null) {
        return { keep: true };
      }
      if (!flag && lineage.attributionRequired(site)) {
        refuse(
          "This site credits work it was remixed from, so attribution stays on",
          409,
        );
      }
      return { value: flag };
    }
    default: {
      const list = LISTS[FIELDS[name].rule](input);
      return list.length > 0 ? { value: list } : { empty: true };
    }
  }
}

function store(site, name, result, whenEmpty) {
  if (result.keep) {
    return;
  }
  const field = FIELDS[name];
  const holder = holderOf(site, field, true);
  if (name === "homePageId" && isObject(site.manifest.metadata.site.settings)) {
    // older saves also wrote it here
    delete site.manifest.metadata.site.settings.homePageId;
  }
  if (!result.empty) {
    holder[field.key] = result.value;
  } else if (whenEmpty === "store" && !hasOwn(LISTS, field.rule)) {
    holder[field.key] = "";
  } else {
    delete holder[field.key];
  }
}

/**
 * The values of a settings form. A form sends every field it shows, so it
 * is forgiving where a value has an obvious safe reading: null (no answer)
 * and a blank license leave what is stored, a start page that is gone is
 * unset, and attribution a remix requires stays on. Blank text is stored as
 * "", as the forms always have.
 */
function applyForm(site, values) {
  const results = [];
  for (const name of Object.keys(values)) {
    let input = values[name];
    if (input === null && !hasOwn(LISTS, name)) {
      continue;
    }
    if (name === "license" && asText(input).trim() === "") {
      continue;
    }
    if (name === "attribution" && lineage.attributionRequired(site)) {
      input = asFlag(input) === null ? null : true;
    }
    if (name === "homePageId") {
      const items = Array.isArray(site.manifest.items)
        ? site.manifest.items
        : [];
      input = items.some((item) => item && item.id === asText(input).trim())
        ? input
        : "";
      const found = checked(site, name, input);
      results.push([name, found, "remove"]);
      continue;
    }
    results.push([name, checked(site, name, input), "store"]);
  }
  for (const [name, result, whenEmpty] of results) {
    store(site, name, result, whenEmpty);
  }
}

// what a save through the API may send for a rule
function typeProblem(name, input) {
  const { rule } = FIELDS[name];
  if (rule === "flag" || rule === "attribution") {
    return typeof input === "boolean" || (input === null && rule === "flag")
      ? ""
      : `${name} must be true or false`;
  }
  if (hasOwn(LISTS, rule)) {
    return input === null || Array.isArray(input)
      ? ""
      : `${name} must be a list`;
  }
  return input === null || typeof input === "string"
    ? ""
    : `${name} must be text`;
}

/**
 * Change the named settings and nothing else: null or "" removes a value.
 * `names` limits which may be sent (the API leaves appearance values out).
 */
function applySettings(site, changes, names = settingNames()) {
  if (!isObject(changes) || Object.keys(changes).length === 0) {
    throw new SiteSettingsError(400, "settings must name at least one setting");
  }
  const results = [];
  for (const name of Object.keys(changes)) {
    if (!names.includes(name)) {
      throw new SiteSettingsError(400, `Unknown site setting "${name}"`);
    }
    const { form, rule } = FIELDS[name];
    if (form && !platformAllows(site, form)) {
      throw new SiteSettingsError(403, FORM_REFUSED[form], name);
    }
    const problem = typeProblem(name, changes[name]);
    if (problem) {
      throw new SiteSettingsError(400, problem, name);
    }
    results.push([
      name,
      rule === "flag" && changes[name] === null
        ? { empty: true }
        : checked(site, name, changes[name]),
    ]);
  }
  for (const [name, result] of results) {
    store(site, name, result, "remove");
  }
}

function settingNames() {
  return Object.keys(FIELDS).filter((name) => !FIELDS[name].theme);
}

/** Every site setting as stored, null for one the site doesn't have. */
function readSettings(site) {
  const out = {};
  for (const name of settingNames()) {
    const value = storedValue(site, name);
    out[name] = value === undefined ? null : value;
  }
  return out;
}

/**
 * A Kit can keep its palette (platform feature "palette" off). Call before a
 * theme save; the function it answers puts the palette back afterwards, a
 * theme change included.
 */
function keepLockedPalette(site) {
  const metadata = site.manifest.metadata || {};
  const features = isObject(metadata.platform)
    ? metadata.platform.features
    : null;
  if (!isObject(features) || features.palette !== false) {
    return () => {};
  }
  const field = { at: VARIABLES };
  const variables = holderOf(site, field);
  const palette =
    variables && typeof variables.palette === "string"
      ? variables.palette
      : null;
  return () => {
    const holder = holderOf(site, field, true);
    if (palette === null) {
      delete holder.palette;
    } else {
      holder.palette = palette;
    }
  };
}

module.exports = {
  SiteSettingsError,
  applyForm,
  applySettings,
  keepLockedPalette,
  readSettings,
  settingNames,
};
