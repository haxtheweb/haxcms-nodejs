"use strict";

// Read-only entity adapters (haxtheweb/issues#3055): theme, skeleton, site,
// item and system. Each is a thin wrapper over the code that already lists
// these things for their own routes; nothing moves and nothing is written.
// load(key) answers one record or null; list() answers every record;
// save() and delete() refuse with code "read-only".

const path = require("path");
const EntityStorage = require("./EntityStorage.js");
const Entity = require("./Entity.js");
const themeSettings = require("./themeSettings.js");
const skeletonSettings = require("./skeletonSettings.js");
const { listSiteRecords, readSiteRecord } = require("./siteRecords.js");
const { queryRecords, queryFieldsOf } = require("./entityQuery.js");

class ReadOnlyStorageError extends Error {
  constructor(type) {
    super(`"${type}" entities are read-only`);
    this.name = "ReadOnlyStorageError";
    this.code = "read-only";
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

class ReadOnlyStorage extends EntityStorage {
  constructor(definition, context = {}) {
    super();
    this.definition = definition;
    this.context = context || {};
  }

  get haxcms() {
    if (this.context.haxcms) {
      return this.context.haxcms;
    }
    return require("./HAXCMS.js").HAXCMS;
  }

  // records as plain objects; subclasses implement
  records() {
    return [];
  }

  keyOf(record) {
    return record ? record[this.definition.getPrimaryKey()] : undefined;
  }

  async list() {
    const records = await this.records();
    return records.map((record) => new Entity(this.definition, record));
  }

  async load(key) {
    const records = await this.records();
    const found = records.find((record) => this.keyOf(record) === key);
    return found ? new Entity(this.definition, found) : null;
  }

  save() {
    return Promise.reject(new ReadOnlyStorageError(this.definition.getType()));
  }

  delete() {
    return Promise.reject(new ReadOnlyStorageError(this.definition.getType()));
  }
}

// theme: the themes /system/api/v1/themes lists, every one of them with its
// enabled flag. Defaults for newly detected themes apply in memory only;
// listing never writes the enabled map.
class ThemeStorage extends ReadOnlyStorage {
  async records() {
    const haxcms = this.haxcms;
    const discovered = await themeSettings.discoverThemes(haxcms);
    const map = themeSettings.applyDetectedThemeDefaults(
      haxcms,
      await themeSettings.readEnabledThemeMap(haxcms),
      discovered.map((item) => item.machineName),
    ).enabledThemes;
    const out = [];
    for (const item of discovered) {
      if (
        themeSettings.isThemeHidden(item) ||
        themeSettings.isThemeTerrible(item)
      ) {
        continue;
      }
      const enabled = themeSettings.isThemeEnabled(
        haxcms,
        item.machineName,
        map,
      );
      out.push({
        ...item,
        screenshot: themeSettings.getThemeScreenshot(item),
        enabled,
        hidden: !enabled,
      });
    }
    return out;
  }
}

// skeleton: the skeletons /system/api/v1/skeletons lists, keyed by name
// (the skeleton's machine name)
class SkeletonStorage extends ReadOnlyStorage {
  async records() {
    const haxcms = this.haxcms;
    const discovered = await skeletonSettings.discoverSkeletons(haxcms);
    const map = skeletonSettings.applyDetectedSkeletonDefaults(
      haxcms,
      await skeletonSettings.readEnabledSkeletonMap(haxcms),
      discovered.map((item) => item.machineName),
    ).enabledSkeletons;
    return discovered.map((item) => ({
      ...item,
      name: item.machineName,
      enabled: skeletonSettings.isSkeletonEnabled(
        haxcms,
        item.machineName,
        map,
      ),
    }));
  }
}

// site: the records /system/api/v1/sites lists (site.json without items),
// keyed by the site's machine name
class SiteStorage extends ReadOnlyStorage {
  keyOf(record) {
    return record && record.metadata && record.metadata.site
      ? record.metadata.site.name
      : undefined;
  }

  records() {
    return listSiteRecords(this.haxcms);
  }

  async load(key) {
    // the folder is the machine name; never let a key leave the sites folder
    if (
      typeof key !== "string" ||
      key === "" ||
      key !== path.basename(key) ||
      key.startsWith(".")
    ) {
      return null;
    }
    const record = readSiteRecord(this.haxcms, key);
    return record && this.keyOf(record) === key
      ? new Entity(this.definition, record)
      : super.load(key);
  }
}

// item: the pages in one site's site.json; load takes an id or a slug, like
// /x/api/v1/items/{idOrSlug}
class ItemStorage extends ReadOnlyStorage {
  records() {
    const site = this.context.site;
    const items =
      site && site.manifest && Array.isArray(site.manifest.items)
        ? site.manifest.items
        : [];
    return items.map((item) =>
      clone(typeof item.toJSON === "function" ? item.toJSON() : item),
    );
  }

  async load(key) {
    const records = this.records();
    const found =
      records.find((record) => record.id === key) ||
      records.find((record) => record.slug === key);
    return found ? new Entity(this.definition, found) : null;
  }

  // the shared list query (entityQuery.js), the same one regions and
  // templates use: { items, total }
  query(query = {}) {
    return queryRecords(this.records(), query, queryFieldsOf(this.definition));
  }
}

// system: one record describing this HAXcms install. Only what any signed-in
// user may see: never config.json, salts, keys or paths.
class SystemStorage extends ReadOnlyStorage {
  async records() {
    const haxcms = this.haxcms;
    const version =
      haxcms && typeof haxcms.getHAXCMSVersion === "function"
        ? await haxcms.getHAXCMSVersion()
        : "";
    return [{ name: "haxcms", backend: "nodejs", version: String(version) }];
  }
}

const ADAPTERS = {
  theme: ThemeStorage,
  skeleton: SkeletonStorage,
  site: SiteStorage,
  item: ItemStorage,
  system: SystemStorage,
};

// register the read-only adapter for every enabled read-only type in a
// registry; context: { haxcms, site }
function registerReadOnlyStorage(registry, context = {}) {
  const registered = [];
  for (const definition of registry.getDefinitions()) {
    const Adapter = ADAPTERS[definition.getType()];
    if (!Adapter || definition.getStorageBlock().enabled !== true) {
      continue;
    }
    if (definition.getType() === "item" && !context.site) {
      continue;
    }
    const adapter = new Adapter(definition, context);
    registry.registerStorage(definition.getType(), adapter);
    registered.push(adapter);
  }
  return registered;
}

module.exports = {
  ReadOnlyStorage,
  ReadOnlyStorageError,
  ThemeStorage,
  SkeletonStorage,
  SiteStorage,
  ItemStorage,
  SystemStorage,
  ADAPTERS,
  registerReadOnlyStorage,
};
