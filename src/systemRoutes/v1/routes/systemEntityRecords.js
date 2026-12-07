"use strict";

// GET /system/api/v1/entities/{type} and /system/api/v1/entities/{type}/{key}
// (haxtheweb/issues#3055): the records of a system-level entity type, read
// through its storage adapter. Only enabled types whose storage is wired
// and whose default scope is system are listed here; site-level types
// (item, file) have their own site routes. Secret and internal entities are
// never served.

const EntityRegistry = require("../../../lib/EntityRegistry.js");
const ConfigStorage = require("../../../lib/ConfigStorage.js");
const { registerReadOnlyStorage } = require("../../../lib/ReadOnlyStorage.js");
const NotImplementedStorage = require("../../../lib/NotImplementedStorage.js");

function notFound(res, message) {
  return res.status(404).json({ status: 404, data: { message } });
}

function servableDefinition(registry, type) {
  const definition = registry.getDefinition(String(type || ""));
  if (!definition || !definition.isEnabled()) {
    return null;
  }
  const storage = definition.getStorageBlock();
  if (
    storage.enabled !== true ||
    storage.secret === true ||
    definition.getAuth() === "internal" ||
    definition.getScope() !== "system"
  ) {
    return null;
  }
  return definition;
}

async function systemEntityRecords(req, res) {
  const params = (req && req.params) || {};
  const registry = new EntityRegistry();
  const definition = servableDefinition(registry, params.type);
  if (!definition) {
    return notFound(res, "entity type not found");
  }
  registerReadOnlyStorage(registry, {});
  ConfigStorage.registerOn(registry, {});
  const storage = definition.getStorage();
  if (storage instanceof NotImplementedStorage) {
    return notFound(res, "entity type not found");
  }
  try {
    if (typeof params.key === "string" && params.key !== "") {
      const entity = await storage.load(params.key);
      if (!entity) {
        return notFound(res, `${definition.getType()} not found`);
      }
      return res.json({ status: 200, data: entity.getFields() });
    }
    const entities = await storage.list();
    const items = entities.map((entity) => entity.getFields());
    return res.json({
      status: 200,
      data: { type: definition.getType(), count: items.length, items },
    });
  } catch (e) {
    if (e && (e.code === "unknown-key" || e.code === "scope-not-allowed")) {
      return notFound(res, `${definition.getType()} not found`);
    }
    return res.status(500).json({
      status: 500,
      data: { message: "internal error" },
    });
  }
}

module.exports = systemEntityRecords;
module.exports.servableDefinition = servableDefinition;
