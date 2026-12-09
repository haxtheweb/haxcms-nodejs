"use strict";

// Config entities (CMI): one JSON document per key, stored at the entity's
// storage.location under the folder its scope resolves to
// (haxtheweb/issues#3447, #3467). Spec and conformance cases:
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#config-entities-storagetype-config
//
// Invariants:
// - keys are declared in entities.yaml (storage.keys) or must be machine
//   names (storage.keyPattern: machine-name, the plugin id form); any other
//   key is refused, so a key can never be a path;
// - an entity with storage.scopes can store in each listed scope and the
//   caller picks one ({ scope }); any other scope is refused;
// - every write is atomic (a temp file in the same folder, renamed over the
//   target): a failed save leaves the previous file and no temp file;
// - a document is checked before anything is written (configDocument.js):
//   an object, not too deep or large, no whole-number keys, and following
//   the entity's value schema and any schema the caller adds for that save
//   (options.valueSchema); a refused document leaves the file as it was;
// - an entity with storage.version stamps schemaVersion on every save,
//   upgrades older documents in memory on load, and never writes over a
//   document with a newer version than it knows;
// - a document saved again without a change keeps its bytes;
// - update() loads, changes and saves inside the lock, so two writers never
//   lose each other's change;
// - secret entities are written 0600, and so is their temp file from the
//   first byte; folders made for a private scope are owner only (0700);
// - a link inside a site's _config is never read, listed or written
//   through (storageResolver pathIn);
// - site and siteData scope writes run inside the site write lock, system
//   and user scope writes inside the system write lock.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const EntityStorage = require("./EntityStorage.js");
const Entity = require("./Entity.js");
const { resolveStorage, pathIn } = require("./storageResolver.js");
const { transaction, systemTransaction } = require("./siteWriteLock.js");
const traceRecorder = require("./plugins/traceRecorder.js");
const {
  shapeProblem,
  schemaProblem,
  MAX_BYTES,
} = require("./configDocument.js");

// the plugin id form, so a key can never be a path
const MACHINE_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const MACHINE_NAME_MAX = 128;

// the HTTP status a route answers each refusal with
const STATUS = { "newer-version": 409 };

class ConfigStorageError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "ConfigStorageError";
    this.code = code;
    this.status = STATUS[code] || 400;
  }
}

// upgrade steps by entity type, then by the version they upgrade from
const upgrades = new Map();

function serialize(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

// atomic write: temp file in the same folder, flushed, renamed over target
// dirMode is the mode for folders this write has to make
function writeFileAtomic(target, contents, mode, dirMode) {
  const dir = path.dirname(target);
  fs.mkdirSync(
    dir,
    dirMode == null ? { recursive: true } : { recursive: true, mode: dirMode },
  );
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
    traceRecorder.file("write", target);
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
    this.scopes = Array.isArray(storage.scopes)
      ? storage.scopes.map(String)
      : [this.scope];
    this.location = String(storage.location || "");
    this.keys = Array.isArray(storage.keys) ? storage.keys.map(String) : [];
    this.keyPattern =
      storage.keyPattern === "machine-name" ? MACHINE_NAME : null;
    this.primaryKey =
      (definition && definition.getPrimaryKey && definition.getPrimaryKey()) ||
      "key";
    this.secret = storage.secret === true;
    this.version =
      Number.isInteger(storage.version) && storage.version >= 1
        ? storage.version
        : null;
    this.valueSchema = storage.valueSchema || null;
    this.valueSchemas = storage.valueSchemas || {};
  }

  /**
   * Register the change that takes a document of an entity type from one
   * version to the next. A version without a step changes nothing.
   * @param {string} type entity type
   * @param {number} fromVersion the version the step upgrades from
   * @param {Function} change (document, key) => document
   */
  static registerUpgrade(type, fromVersion, change) {
    if (!upgrades.has(type)) {
      upgrades.set(type, new Map());
    }
    upgrades.get(type).set(fromVersion, change);
  }

  static clearUpgrades(type) {
    upgrades.delete(type);
  }

  // the version a document says it is; one without a version is version 1
  static versionOf(doc) {
    return doc &&
      !Array.isArray(doc) &&
      Number.isInteger(doc.schemaVersion) &&
      doc.schemaVersion >= 1
      ? doc.schemaVersion
      : 1;
  }

  // an older document brought up to this entity's version, in memory; a
  // newer one is returned as it is
  upgraded(key, doc) {
    if (!this.version || Array.isArray(doc)) {
      return doc;
    }
    const from = ConfigStorage.versionOf(doc);
    if (from > this.version) {
      return doc;
    }
    const steps = upgrades.get(this.definition.getType());
    let next = doc;
    for (let version = from; version < this.version; version++) {
      const change = steps && steps.get(version);
      if (change) {
        next = change(next, key) || next;
      }
    }
    return Object.assign({}, next, { schemaVersion: this.version });
  }

  // the value to store and its bytes, or the refusal. Nothing is written
  // before this passes.
  prepare(key, value, options) {
    let problem = shapeProblem(value);
    for (const schema of [
      this.valueSchema,
      this.valueSchemas[key],
      // a caller's own schema for this save (a theme's settings form)
      options && options.valueSchema,
    ]) {
      problem =
        problem ||
        schemaProblem(
          schema,
          value,
          "document",
          this.version ? ["schemaVersion"] : [],
        );
    }
    if (problem) {
      throw new ConfigStorageError("invalid-document", problem);
    }
    let stored = value;
    if (this.version) {
      const current = this.raw(key, options);
      if (current !== null && ConfigStorage.versionOf(current) > this.version) {
        throw new ConfigStorageError(
          "newer-version",
          "this document was saved by a newer HAXcms and is not written over",
        );
      }
      stored = Object.assign({}, value, { schemaVersion: this.version });
    }
    const contents = serialize(stored);
    if (Buffer.byteLength(contents, "utf8") > MAX_BYTES) {
      throw new ConfigStorageError(
        "document-too-large",
        `a config document is at most ${MAX_BYTES} bytes`,
      );
    }
    return { stored, contents };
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

  // the scope one call uses: the default, or another the entity lists
  scopeFor(options = {}) {
    const scope = options && options.scope ? String(options.scope) : this.scope;
    if (this.scopes.indexOf(scope) === -1) {
      throw new ConfigStorageError(
        "scope-not-allowed",
        `"${this.definition.getType()}" is not stored at scope "${scope}"`,
      );
    }
    return scope;
  }

  isKey(key) {
    if (typeof key !== "string") {
      return false;
    }
    if (this.keyPattern) {
      return key.length <= MACHINE_NAME_MAX && this.keyPattern.test(key);
    }
    return this.keys.indexOf(key) !== -1;
  }

  directory(options = {}) {
    return resolveStorage(this.scopeFor(options), this.context).directory;
  }

  pathFor(key, options = {}) {
    if (!this.isKey(key)) {
      throw new ConfigStorageError(
        "unknown-key",
        `"${String(key)}" is not an accepted key`,
      );
    }
    return pathIn(
      this.scopeFor(options),
      this.location.split("{key}").join(key),
      this.context,
    );
  }

  // folders made for a private scope are for the owner only
  directoryMode(options = {}) {
    return resolveStorage(this.scopeFor(options), this.context).public
      ? undefined
      : 0o700;
  }

  // keys that have a document: declared keys, or for a key pattern the
  // matching file names in the location's folder, in key order
  storedKeys(options = {}) {
    if (!this.keyPattern) {
      return this.keys.filter((key) => this.read(key, options) !== null);
    }
    const [before, after] = this.location.split("{key}");
    // through pathIn, so a linked folder in a site's _config is not listed
    const folder = path.dirname(
      pathIn(this.scopeFor(options), `${before}x${after}`, this.context),
    );
    const prefix = path.basename(`${before}x`).slice(0, -1);
    let names = [];
    try {
      names = fs.readdirSync(folder);
    } catch {
      return [];
    }
    return names
      .filter(
        (name) =>
          name.length > prefix.length + after.length &&
          name.startsWith(prefix) &&
          name.endsWith(after),
      )
      .map((name) => name.slice(prefix.length, name.length - after.length))
      .filter((key) => this.isKey(key))
      .sort();
  }

  // the stored document for key, upgraded to this entity's version; {} when
  // it does not parse, null when none
  read(key, options = {}) {
    const doc = this.raw(key, options);
    return doc === null ? null : this.upgraded(key, doc);
  }

  // the document as the file has it
  raw(key, options = {}) {
    const file = this.pathFor(key, options);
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

  // write inside the lock; the path is worked out there too, so it is the
  // folder as the lock holder sees it
  store(key, value, options) {
    const { stored, contents } = this.prepare(key, value, options);
    writeFileAtomic(
      this.pathFor(key, options),
      contents,
      this.secret ? 0o600 : undefined,
      this.directoryMode(options),
    );
    return stored;
  }

  async write(key, value, options = {}) {
    this.pathFor(key, options);
    return this.locked(this.scopeFor(options), () =>
      this.store(key, value, options),
    );
  }

  /**
   * Load the document, pass it to change (null when there is none) and save
   * what change returns, all inside the lock. Use this for any change to
   * part of a document.
   * @param {string} key
   * @param {Function} change (current) => next, sync or async
   * @param {object} options { scope }
   * @returns the saved document
   */
  async update(key, change, options = {}) {
    this.pathFor(key, options);
    return this.locked(this.scopeFor(options), async () => {
      const next = await change(this.read(key, options));
      return this.store(key, next == null ? {} : next, options);
    });
  }

  async remove(key, options = {}) {
    this.pathFor(key, options);
    await this.locked(this.scopeFor(options), () => {
      const file = this.pathFor(key, options);
      try {
        fs.unlinkSync(file);
        traceRecorder.file("delete", file);
      } catch (e) {
        if (!e || e.code !== "ENOENT") {
          throw e;
        }
      }
    });
  }

  // site and siteData writes take the site lock; system and user writes
  // take the system lock
  locked(scope, work) {
    if (scope === "site" || scope === "siteData") {
      return transaction(this.context.site, work, {
        systemDirectory: this.context.systemDirectory,
        timeoutMs: this.context.lockTimeoutMs,
      });
    }
    return systemTransaction(work, {
      systemDirectory: this.context.systemDirectory,
      timeoutMs: this.context.lockTimeoutMs,
    });
  }

  // EntityStorage interface: entities carry { <primaryKey>: key, value }
  toEntity(key, value) {
    return new Entity(this.definition, { [this.primaryKey]: key, value });
  }

  load(key, options = {}) {
    const value = this.read(key, options);
    return value === null ? null : this.toEntity(String(key), value);
  }

  list(options = {}) {
    return this.storedKeys(options).map((key) =>
      this.toEntity(key, this.read(key, options)),
    );
  }

  save(entity, options = {}) {
    const get = (field) =>
      entity && typeof entity.get === "function" ? entity.get(field) : null;
    const value = get("value");
    return this.write(
      get(this.primaryKey),
      value == null ? {} : value,
      options,
    );
  }

  delete(key, options = {}) {
    return this.remove(key, options);
  }
}

module.exports = ConfigStorage;
module.exports.ConfigStorage = ConfigStorage;
module.exports.ConfigStorageError = ConfigStorageError;
module.exports.writeFileAtomic = writeFileAtomic;
module.exports.MACHINE_NAME = MACHINE_NAME;
