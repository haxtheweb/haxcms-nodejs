"use strict";

// One door for the system config stores (haxtheweb/issues#3467): the
// settings documents under <systemConfig>/settings/ are config entities,
// read and written through ConfigStorage, so each one gets the same path
// from the storage resolver, an atomic write inside the system write lock,
// and (for secret-config) an owner-only file from its first byte.
// Kept identical in haxcms-php (SystemConfigStore.php).
//
// Invariants:
// - the files and their contents stay where and what they were: a store
//   moved onto this door keeps its file name and document shape;
// - reads stay lenient: a missing file reads as null, one that does not
//   parse as {}; each module normalizes what it gets as before;
// - a secret document (apiKeys) is a secret-config entity: written 0600
//   and never served by an entity route (auth internal, no endpoints).

const path = require("path");
const EntityRegistry = require("./EntityRegistry.js");
const ConfigStorage = require("./ConfigStorage.js");

// the system _config folder this HAXcms uses
function systemConfigDirectory(haxcms) {
  return haxcms &&
    typeof haxcms.configDirectory === "string" &&
    haxcms.configDirectory
    ? haxcms.configDirectory
    : path.join(process.cwd(), "_config");
}

/**
 * The ConfigStorage for a system config entity type.
 * @param {object} haxcms the HAXCMS instance (its configDirectory)
 * @param {string} type "config" or "secret-config"
 */
function systemConfigStorage(haxcms, type = "config") {
  const definition = new EntityRegistry().getDefinition(type);
  return new ConfigStorage(definition, {
    systemDirectory: systemConfigDirectory(haxcms),
  });
}

module.exports = { systemConfigDirectory, systemConfigStorage };
