"use strict";

// Theme settings (haxtheweb/issues#3467): a theme names a HAXSchema
// `configure` form and a site keeps its values for that theme as a config
// document at _config/themes/<element>.json (the theme-settings entity).
// Spec and conformance cases (THS-01 to THS-25):
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#theme-settings-the-theme-settings-entity
//
// Invariants:
// - a form file is only read from inside its theme's folder: the package
//   folder in the build for a registry theme, the site folder for a site's
//   own theme; a path with an empty, dot, hidden or backslash segment, an
//   absolute path, a path that is not .json, or one that leaves its folder
//   through a link is no form;
// - a registry theme's form comes only from its registry entry, never from
//   site.json;
// - a theme setting is never secret: an x-secret field is not part of a form;
// - a save that names a property outside the form, or a value the form's
//   schema refuses, writes nothing;
// - the stored document holds the values in effect, defaults included, so a
//   static host shows what the server shows.

const fs = require("fs");
const path = require("path");
const ConfigStorage = require("./ConfigStorage.js");
const { ConfigStorageError } = ConfigStorage;
const { MAX_BYTES, schemaProblem } = require("./configDocument.js");

const ENTITY_TYPE = "theme-settings";
const MAX_FIELDS = 64;
const PROPERTY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const TEXT_METHODS = ["textfield", "url", "email", "colorpicker"];
const TRUE_WORDS = ["1", "true", "yes", "on"];

const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/**
 * The fields of a configure form a theme may use, in file order, at most 64
 * @param {object} form { configure: [...] }
 * @returns {Array<object>}
 */
function keptFields(form) {
  const list =
    isObject(form) && Array.isArray(form.configure) ? form.configure : [];
  const seen = new Set();
  const kept = [];
  for (const field of list) {
    if (kept.length >= MAX_FIELDS) {
      break;
    }
    if (!isObject(field) || typeof field.property !== "string") {
      continue;
    }
    const property = field.property;
    if (!PROPERTY.test(property) || seen.has(property)) {
      continue;
    }
    // a later field with the same property never replaces the first
    seen.add(property);
    if (field["x-secret"]) {
      continue;
    }
    const method = field.inputMethod;
    if (
      TEXT_METHODS.indexOf(method) === -1 &&
      ["textarea", "number", "boolean", "select"].indexOf(method) === -1
    ) {
      continue;
    }
    if (
      method === "select" &&
      (!isObject(field.options) || Object.keys(field.options).length === 0)
    ) {
      continue;
    }
    kept.push(field);
  }
  return kept;
}

function fieldSchema(field) {
  switch (field.inputMethod) {
    case "textarea":
      return { type: ["string", "null"], maxLength: 10000 };
    case "number":
      return { type: ["number", "null"] };
    case "boolean":
      return { type: ["boolean", "null"] };
    case "select":
      return { enum: [...Object.keys(field.options), null] };
    default:
      return { type: ["string", "null"], maxLength: 2000 };
  }
}

/**
 * The schema a saved document is checked against
 * @param {Array<object>} fields kept fields
 */
function valueSchema(fields) {
  const properties = {};
  for (const field of fields) {
    properties[field.property] = fieldSchema(field);
  }
  return {
    type: "object",
    additionalProperties: false,
    required: ["values"],
    properties: {
      values: { type: "object", additionalProperties: false, properties },
    },
  };
}

// the values of source the fields accept, in form order
function accepted(fields, source) {
  const out = {};
  if (!isObject(source)) {
    return out;
  }
  for (const field of fields) {
    const key = field.property;
    if (!has(source, key)) {
      continue;
    }
    const value = source[key];
    if (value === null || value === "") {
      continue;
    }
    if (!schemaProblem(fieldSchema(field), value)) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * The values in effect: the defaults, then the saved document's values
 * @param {Array<object>} fields kept fields
 * @param {object} defaults settings.defaults.json
 * @param {object|null} saved the stored document
 */
function valuesInEffect(fields, defaults, saved) {
  const base = accepted(fields, defaults);
  const stored = accepted(fields, isObject(saved) ? saved.values : null);
  return accepted(fields, Object.assign({}, base, stored));
}

function coerce(field, value) {
  if (value === null || value === "") {
    return value;
  }
  if (field.inputMethod === "boolean") {
    return (
      value === true ||
      value === 1 ||
      TRUE_WORDS.indexOf(String(value).toLowerCase()) !== -1
    );
  }
  if (
    field.inputMethod === "number" &&
    typeof value === "string" &&
    value.trim() !== "" &&
    Number.isFinite(Number(value))
  ) {
    return Number(value);
  }
  return value;
}

/**
 * The document a save stores, or throws a ConfigStorageError
 * (invalid-document, unknown-setting) and nothing is written
 * @param {Array<object>} fields kept fields
 * @param {object} defaults settings.defaults.json
 * @param {object|null} saved the stored document
 * @param {*} submitted the posted values
 */
function nextDocument(fields, defaults, saved, submitted) {
  if (!isObject(submitted)) {
    throw new ConfigStorageError(
      "invalid-document",
      "theme settings are an object of values",
    );
  }
  const byProperty = {};
  fields.forEach((field) => {
    byProperty[field.property] = field;
  });
  for (const key of Object.keys(submitted)) {
    if (!has(byProperty, key)) {
      throw new ConfigStorageError(
        "unknown-setting",
        `"${key}" is not a setting of this theme`,
      );
    }
  }
  const next = Object.assign({}, valuesInEffect(fields, defaults, saved));
  const base = accepted(fields, defaults);
  for (const key of Object.keys(submitted)) {
    const value = coerce(byProperty[key], submitted[key]);
    if (value === null || value === "") {
      delete next[key];
      if (has(base, key)) {
        next[key] = base[key];
      }
    } else {
      next[key] = value;
    }
  }
  // form order
  const values = {};
  for (const field of fields) {
    if (has(next, field.property)) {
      values[field.property] = next[field.property];
    }
  }
  const document = { values };
  const problem = schemaProblem(valueSchema(fields), document);
  if (problem) {
    throw new ConfigStorageError("invalid-document", problem);
  }
  return document;
}

/**
 * A form path made plain, or null when it is not allowed
 * @param {*} value
 */
function cleanFormPath(value) {
  if (typeof value !== "string") {
    return null;
  }
  let rel = value.startsWith("./") ? value.substring(2) : value;
  if (rel === "" || !rel.endsWith(".json") || rel.indexOf("\\") !== -1) {
    return null;
  }
  const segments = rel.split("/");
  if (!segments.every((segment) => SEGMENT.test(segment))) {
    return null;
  }
  return segments.join("/");
}

// the package folder of a registry theme's path: @scope/name or name
function packageOf(themePath) {
  if (typeof themePath !== "string") {
    return null;
  }
  const segments = themePath.split("/");
  const count = themePath.startsWith("@") ? 2 : 1;
  if (segments.length <= count) {
    return null;
  }
  const pkg = segments.slice(0, count);
  if (!pkg.every((segment) => /^@?[a-z0-9][a-z0-9._-]*$/.test(segment))) {
    return null;
  }
  return pkg.join("/");
}

// a site's own theme: its path is in the site, not a package
function isSitePath(themePath) {
  return typeof themePath === "string" && !themePath.startsWith("@");
}

/**
 * Where a theme's form is: { root: "package", package, file },
 * { root: "site", file } or null
 * @param {object|null} registry the theme's registry entry
 * @param {object|null} site site.json metadata.theme
 */
function formLocation(registry, site) {
  if (isObject(registry)) {
    const pkg = packageOf(registry.path);
    const file = cleanFormPath(registry.settings);
    return pkg && file ? { root: "package", package: pkg, file } : null;
  }
  if (isObject(site) && isSitePath(site.path)) {
    const file = cleanFormPath(site.settings);
    return file ? { root: "site", file } : null;
  }
  return null;
}

// the file at rel under folder, only when its real path stays in the folder
function confined(folder, rel) {
  try {
    const root = fs.realpathSync(folder);
    const file = fs.realpathSync(path.join(root, rel));
    return file.startsWith(root + path.sep) ? file : null;
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) {
      return null;
    }
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function activeTheme(site) {
  return site && site.manifest && site.manifest.metadata
    ? site.manifest.metadata.theme || null
    : null;
}

/**
 * The theme's form for this site: { element, fields, defaults } or null
 * @param {object} haxcms HAXCMS (getThemes)
 * @param {object} site a HAXCMSSite ({ siteDirectory, manifest, localBuildFile })
 * @param {string} element theme element name
 */
function loadForm(haxcms, site, element) {
  if (
    typeof element !== "string" ||
    !ConfigStorage.MACHINE_NAME.test(element)
  ) {
    return null;
  }
  const themes = haxcms && haxcms.getThemes ? haxcms.getThemes() || {} : {};
  const registry = isObject(themes[element]) ? themes[element] : null;
  const own = activeTheme(site);
  const siteTheme = isObject(own) && own.element === element ? own : null;
  const where = formLocation(registry, registry ? null : siteTheme);
  if (!where) {
    return null;
  }
  let folder = null;
  if (where.root === "package") {
    // the build the site loads its elements from (HAXCMSSite.localBuildFile)
    folder =
      site && typeof site.localBuildFile === "function"
        ? site.localBuildFile(where.package)
        : null;
  } else if (site && site.siteDirectory) {
    folder = site.siteDirectory;
  }
  const formFile = folder ? confined(folder, where.file) : null;
  const form = formFile ? readJson(formFile) : null;
  if (!isObject(form)) {
    return null;
  }
  const defaultsRel = path.posix.join(
    path.posix.dirname(where.file),
    "settings.defaults.json",
  );
  const defaultsFile = confined(folder, defaultsRel);
  const defaults = defaultsFile ? readJson(defaultsFile) : null;
  return {
    element,
    fields: keptFields(form),
    defaults: isObject(defaults) ? defaults : {},
  };
}

/**
 * Whether element names a theme this site can use: one in the registry, or
 * the site's own theme. A known theme with no settings form reads as an
 * empty form (emptyView), an unknown one is not found.
 */
function isKnownTheme(haxcms, site, element) {
  if (
    typeof element !== "string" ||
    !ConfigStorage.MACHINE_NAME.test(element)
  ) {
    return false;
  }
  const themes = haxcms && haxcms.getThemes ? haxcms.getThemes() || {} : {};
  if (isObject(themes[element])) {
    return true;
  }
  const own = activeTheme(site);
  return isObject(own) && own.element === element;
}

/**
 * What GET answers for a known theme with no settings form: nothing to
 * set, nothing saved
 */
function emptyView(element) {
  return { theme: element, fields: [], values: {}, saved: false };
}

/**
 * The theme-settings storage for a site
 * @param {object} site
 * @param {object} context { systemDirectory, lockTimeoutMs }
 */
function storageFor(site, context = {}) {
  const EntityRegistry = require("./EntityRegistry.js");
  const definition = new EntityRegistry(site).getDefinition(ENTITY_TYPE);
  return new ConfigStorage(definition, Object.assign({ site }, context));
}

/**
 * What GET answers: { theme, fields, values, saved }
 */
function view(form, saved) {
  return {
    theme: form.element,
    fields: form.fields,
    values: valuesInEffect(form.fields, form.defaults, saved),
    saved: saved !== null,
  };
}

async function readView(storage, form) {
  return view(form, storage.read(form.element));
}

/**
 * Save submitted values; resolves with the view of what was saved, or
 * rejects with a ConfigStorageError and writes nothing. hooks: the plugins'
 * hooks around it (pluginSaves.themeSettingsSave), for a save a person makes
 */
async function save(storage, form, submitted, hooks = null) {
  const stored = await storage.update(
    form.element,
    async (current) => {
      const next = nextDocument(form.fields, form.defaults, current, submitted);
      if (hooks) {
        await hooks.ask(next.values, current && current.values);
      }
      return next;
    },
    { valueSchema: valueSchema(form.fields) },
  );
  if (hooks) {
    await hooks.saved(stored.values);
  }
  return view(form, stored);
}

module.exports = {
  ENTITY_TYPE,
  keptFields,
  valueSchema,
  valuesInEffect,
  nextDocument,
  formLocation,
  loadForm,
  isKnownTheme,
  emptyView,
  storageFor,
  view,
  readView,
  save,
};
