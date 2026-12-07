"use strict";

// Config entities (CMI): one JSON document per declared key, stored at the
// entity's storage.location under the folder its scope resolves to
// (haxtheweb/issues#3447, #3467). Spec and conformance cases:
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#config-entities-storagetype-config
//
// Invariants:
// - keys are declared in entities.yaml (storage.keys); any other key is
//   refused, so a key can never be a path;
// - every write is atomic (a temp file in the same folder, renamed over the
//   target): a failed save leaves the previous file and no temp file;
// - secret entities are written 0600;
// - site and siteData scope writes run inside the site write lock.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const EntityStorage = require("./EntityStorage.js");
const Entity = require("./Entity.js");
const { resolveStorage } = require("./storageResolver.js");
const { transaction } = require("./siteWriteLock.js");

class ConfigStorageError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "ConfigStorageError";
    this.code = code;
  }
}

function serialize(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

// atomic write: temp file in the same folder, flushed, renamed over target
function writeFileAtomic(target, contents, mode) {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(
    dir,
    `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  let fd = null;
  try {
    fd = fs.openSync(temp, "wx", mode);
    fs.writeSync(fd, contents);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    if (mode != null) {
      // openSync's mode is masked by umask; set it exactly
      fs.chmodSync(temp, mode);
    }
    fs.renameSync(temp, target);
  } catch (e) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(temp);
    } catch {
      // nothing was written
    }
    throw e;
  }
}

class ConfigStorage extends EntityStorage {
  /**
   * @param {EntityDefinition} definition a config entity's definition
   * @param {object} context { site, systemDirectory, lockTimeoutMs }
   */
  constructor(definition, context = {}) {
    super();
    this.definition = definition;
    this.context = context || {};
    const storage = definition ? definition.getStorageBlock() : {};
    this.scope = String(
      storage.scope || (definition && definition.getScope()) || "",
    );
    this.location = String(storage.location || "");
    this.keys = Array.isArray(storage.keys) ? storage.keys.map(String) : [];
    this.secret = storage.secret === true;
  }

  // register a ConfigStorage for every enabled config entity in a registry
  static registerOn(registry, context = {}) {
    const site = registry.getSite();
    const registered = [];
    for (const definition of registry.getDefinitions()) {
      const storage = definition.getStorageBlock();
      if (
        storage.type !== "config" ||
        storage.enabled !== true ||
        storage.source
      ) {
        continue;
      }
      const adapter = new ConfigStorage(
        definition,
        Object.assign({ site }, context),
      );
      registry.registerStorage(definition.getType(), adapter);
      registered.push(adapter);
    }
    return registered;
  }

  directory() {
    return resolveStorage(this.scope, this.context).directory;
  }

  pathFor(key) {
    key = String(key);
    if (this.keys.indexOf(key) === -1) {
      throw new ConfigStorageError(
        "unknown-key",
        `"${key}" is not a declared key`,
      );
    }
    return path.join(this.directory(), this.location.split("{key}").join(key));
  }

  // the stored document for key, {} when it does not parse, null when none
  read(key) {
    const file = this.pathFor(key);
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (e) {
      if (e && e.code === "ENOENT") {
        return null;
      }
      throw e;
    }
    try {
      const value = JSON.parse(text);
      return value && typeof value === "object" ? value : {};
    } catch {
      return {};
    }
  }

  async write(key, value) {
    const file = this.pathFor(key);
    const contents = serialize(value);
    await this.locked(() =>
      writeFileAtomic(file, contents, this.secret ? 0o600 : undefined),
    );
    return value;
  }

  async remove(key) {
    const file = this.pathFor(key);
    await this.locked(() => {
      try {
        fs.unlinkSync(file);
      } catch (e) {
        if (!e || e.code !== "ENOENT") {
          throw e;
        }
      }
    });
  }

  // site and siteData writes take the site lock; system and user don't
  locked(work) {
    if (this.scope === "site" || this.scope === "siteData") {
      return transaction(this.context.site, work, {
        systemDirectory: this.context.systemDirectory,
        timeoutMs: this.context.lockTimeoutMs,
      });
    }
    return Promise.resolve().then(work);
  }

  // EntityStorage interface: entities carry { key, value }
  load(key) {
    const value = this.read(key);
    return value === null
      ? null
      : new Entity(this.definition, { key: String(key), value });
  }

  list() {
    const entities = [];
    for (const key of this.keys) {
      const value = this.read(key);
      if (value !== null) {
        entities.push(new Entity(this.definition, { key, value }));
      }
    }
    return entities;
  }

  save(entity) {
    const key =
      entity && typeof entity.get === "function" ? entity.get("key") : null;
    const value =
      entity && typeof entity.get === "function" ? entity.get("value") : null;
    return this.write(key, value == null ? {} : value);
  }

  delete(key) {
    return this.remove(key);
  }
}

module.exports = ConfigStorage;
module.exports.ConfigStorage = ConfigStorage;
module.exports.ConfigStorageError = ConfigStorageError;
module.exports.writeFileAtomic = writeFileAtomic;
