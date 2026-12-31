"use strict";

// Plugin records on the plugin entity (haxtheweb/issues#3465 Phase 1B; the
// entity is specified in
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#the-plugin-entity).
// Mirrored in haxcms-php system/backend/php/lib/plugins/HAXCMSPluginRecords.php.
//
// `configDir` is HAXcms's system config folder (HAXCMS.configDirectory: <HAXCMS_ROOT>/_config on a server,
// ~/.haxcmsconfig for desktop and npx, the private store in haxcms-browser), the systemConfig of ENTITIES.md.
//
// Invariants:
// - a plugin's record is one config document per plugin machine name:
//   { enabled, version, enabledAt, by, settings, options }. The system's is at system
//   scope (<systemConfig>/plugins/<id>.json), a site's at siteData scope
//   (<systemConfig>/siteData/<site uuid>/plugins/<id>.json). Nothing about
//   which plugins a site uses or how they are set is written in the site
//   folder, so a clone, commit or static build never carries it;
// - every read and write goes through ConfigStorage: the folder comes from
//   the one storage resolver, a write is atomic and runs inside the site or
//   system write lock, and a site id claimed by another site folder reaches
//   no record (it reads as no record and a write is refused);
// - enabling or setting one plugin never rewrites another plugin's record;
// - secret settings are never in a record: they stay in their own 0600 files
//   (secretsFile), the site's under the same resolved siteData folder;
// - the deployment's policy (locked, blocked) is not a plugin record: it is
//   <systemConfig>/plugins/plugins.yaml, which core only reads.

const path = require("path");
const EntityRegistry = require("../EntityRegistry.js");
const ConfigStorage = require("../ConfigStorage.js");
const { resolveStorage } = require("../storageResolver.js");

const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/**
 * A site as the resolver takes it: its folder and its site.json id. A static
 * copy being built (site:build-static) names the folder it was copied from in
 * recordsDirectory, set in code and never read from the site.
 */
function siteRef(site) {
  if (!site) {
    return null;
  }
  const siteDirectory =
    site.recordsDirectory || site.siteDirectory || site.path || "";
  const id =
    site.manifest && site.manifest.id != null ? site.manifest.id : site.id;
  return siteDirectory && id != null ? { siteDirectory, id: String(id) } : null;
}

function storageFor(configDir, site) {
  const definition = new EntityRegistry().getDefinition("plugin");
  const context = { systemDirectory: configDir };
  const ref = siteRef(site);
  if (ref) {
    context.site = ref;
  }
  return new ConfigStorage(definition, context);
}

const scopeOf = (site) => (site ? "siteData" : "system");

/** The record for one plugin, or null. A site id claimed by another folder has no records. */
function read(configDir, site, id) {
  if (!ID.test(String(id)) || (site && !siteRef(site))) {
    return null;
  }
  try {
    return storageFor(configDir, site).read(String(id), {
      scope: scopeOf(site),
    });
  } catch {
    return null;
  }
}

/** Every record in a scope: { id: record }. */
function all(configDir, site) {
  if (site && !siteRef(site)) {
    return {};
  }
  const out = {};
  try {
    const storage = storageFor(configDir, site);
    const options = { scope: scopeOf(site) };
    for (const id of storage.storedKeys(options)) {
      const doc = storage.read(id, options);
      if (doc && typeof doc === "object") {
        out[id] = doc;
      }
    }
  } catch {
    return {};
  }
  return out;
}

/** The ids enabled in a scope, sorted. */
function enabledIds(configDir, site) {
  const records = all(configDir, site);
  return Object.keys(records)
    .filter((id) => records[id].enabled === true)
    .sort();
}

/** A plugin's saved (non-secret) settings in a scope. */
function settingsOf(configDir, site, id) {
  const doc = read(configDir, site, id);
  return doc &&
    doc.settings &&
    typeof doc.settings === "object" &&
    !Array.isArray(doc.settings)
    ? doc.settings
    : {};
}

async function change(configDir, site, id, next) {
  if (!ID.test(String(id))) {
    throw new Error(`"${String(id)}" is not a plugin machine name`);
  }
  if (site && !siteRef(site)) {
    throw new Error("a site record needs the site folder and its id");
  }
  return storageFor(configDir, site).update(
    String(id),
    (current) =>
      next(current && typeof current === "object" ? { ...current } : {}),
    { scope: scopeOf(site) },
  );
}

/**
 * Record that a plugin was enabled in a scope (its settings are kept). `options` are the enable choices it was
 * turned on with (spec/03, Enable choices), kept so its disable hooks get them back; none leaves none on the record.
 */
function markEnabled(
  configDir,
  site,
  id,
  { version = "", by = "", options = null } = {},
) {
  return change(configDir, site, id, (doc) => {
    doc.enabled = true;
    doc.version = String(version || "");
    doc.enabledAt = new Date().toISOString();
    doc.by = String(by || "");
    if (isChoices(options) && Object.keys(options).length) {
      doc.options = { ...options };
    } else {
      delete doc.options;
    }
    return doc;
  });
}

const isChoices = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** The enable choices a plugin was turned on with in a scope, or null. */
function optionsOf(configDir, site, id) {
  const doc = read(configDir, site, id);
  return doc && isChoices(doc.options) && Object.keys(doc.options).length
    ? doc.options
    : null;
}

/**
 * Record that a plugin was disabled in a scope. Its settings stay, so enabling it again finds them; its enable
 * choices go (choosing again means turning it off and on, spec/03).
 */
function markDisabled(configDir, site, id) {
  return change(configDir, site, id, (doc) => {
    const next = { enabled: false };
    if (doc.settings && typeof doc.settings === "object") {
      next.settings = doc.settings;
    }
    return next;
  });
}

/** Save a plugin's non-secret settings (an object) in a scope; an empty object removes them from the record. */
async function saveSettings(configDir, site, id, values) {
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    throw new Error("plugin settings are an object");
  }
  return change(configDir, site, id, (doc) => {
    if (Object.keys(values).length) {
      doc.settings = values;
    } else {
      delete doc.settings;
    }
    return doc;
  });
}

/**
 * Where a plugin's secret settings are kept: <systemConfig>/plugins/secrets/<id>.json for the system,
 * <siteData folder>/plugins/<id>.secrets.json for a site, that folder from the storage resolver. Null when the
 * site's private folder cannot be resolved (no id, or the id is claimed by another site folder).
 */
function secretsFile(configDir, site, id) {
  if (!ID.test(String(id))) {
    return null;
  }
  if (!site) {
    return path.join(configDir, "plugins", "secrets", `${id}.json`);
  }
  const ref = siteRef(site);
  if (!ref) {
    return null;
  }
  try {
    const { directory } = resolveStorage("siteData", {
      site: ref,
      systemDirectory: configDir,
    });
    return path.join(directory, "plugins", `${id}.secrets.json`);
  } catch {
    return null;
  }
}

/** A site's private folder for plugin stores (spec/04 siteData scope), from the storage resolver; null when it cannot be resolved. */
function siteDataDirectory(configDir, site) {
  const ref = siteRef(site);
  if (!ref) {
    return null;
  }
  try {
    return resolveStorage("siteData", {
      site: ref,
      systemDirectory: configDir,
    }).directory;
  } catch {
    return null;
  }
}

module.exports = {
  read,
  all,
  enabledIds,
  settingsOf,
  markEnabled,
  markDisabled,
  optionsOf,
  saveSettings,
  secretsFile,
  siteDataDirectory,
  siteRef,
};
