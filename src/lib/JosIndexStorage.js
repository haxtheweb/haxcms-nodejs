"use strict";

// JOS index entities (storage.type: jos.index; haxtheweb/issues#3055 Phase
// 3): regions and templates, JSON Outline Schema items kept outside site.json
// as an index at <scope>/entities/<type>s.json plus one HTML file per item at
// storage.location. Spec and conformance cases:
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#jos-index-entities-storagetype-josindex
// Kept identical in haxcms-php (JosIndexStorage.php).
//
// Invariants:
// - an id is a key (^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$), so it can never be a
//   path; storage sets every location from the id, never from the caller or
//   from what an index file says;
// - a record is checked before anything is written (fields, title, order,
//   metadata under the config document rules and storage.valueSchema,
//   content size); a refused record writes nothing;
// - content is sanitized by the same code that sanitizes page content;
// - every path goes through pathIn, so a link inside a site's _config is
//   never read or written through, and nothing private lands in the site;
// - a save writes the HTML, then the index, inside the scope's write lock;
//   a failed save puts back the HTML it was replacing, or removes the new
//   one, so both files are as they were;
// - the index is written atomically, like a config document (two-space
//   JSON, one trailing newline), so both backends write the same bytes.
// - a type that carries files (CARRIES_FILES: templates) keeps them
//   in <location without .html>.files/ beside its HTML: metadata.files is
//   written only by setCarriedFiles (templateFiles.js), a save keeps the
//   stored list whatever it sends, and the folder goes with the record.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const Entity = require("./Entity.js");
const EntityStorage = require("./EntityStorage.js");
const { resolveStorage, pathIn } = require("./storageResolver.js");
const { transaction, systemTransaction } = require("./siteWriteLock.js");
const { writeFileAtomic } = require("./ConfigStorage.js");
const { shapeProblem, schemaProblem } = require("./configDocument.js");
const { sanitizeHTMLForStorage } = require("./sanitizeContent.js");
const { queryRecords, queryFieldsOf } = require("./entityQuery.js");

const KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TITLE_MAX = 200;
const CONTENT_MAX_BYTES = 1048576;
// the types whose records carry copies of the site files they use
// (haxtheweb/issues#3499, templateFiles.js)
const CARRIES_FILES = ["template"];
const FIELDS = ["id", "title", "order", "metadata", "content"];

class JosIndexStorageError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "JosIndexStorageError";
    this.code = code;
    this.status =
      code === "key-exists" ? 409 : code === "content-too-large" ? 413 : 400;
  }
}

function serialize(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

class JosIndexStorage extends EntityStorage {
  /**
   * @param {EntityDefinition} definition a jos.index entity's definition
   * @param {object} context { site, systemDirectory, lockTimeoutMs }
   */
  constructor(definition, context = {}) {
    super();
    this.definition = definition;
    this.context = context || {};
    const storage = definition ? definition.getStorageBlock() : {};
    this.type = definition.getType();
    this.scope = String(storage.scope || definition.getScope() || "");
    this.scopes = Array.isArray(storage.scopes)
      ? storage.scopes.map(String)
      : [this.scope];
    this.location = String(storage.location || "");
    this.valueSchema = storage.valueSchema || null;
    this.primaryKey = definition.getPrimaryKey() || "id";
    this.indexLocation = `entities/${this.type}s.json`;
    this.carriesFiles = CARRIES_FILES.includes(this.type);
  }

  /** where a record's carried files are kept (types that carry files) */
  filesPath(scope, id) {
    return this.contentPath(scope, id).replace(/\.html$/, "") + ".files";
  }

  /**
   * Set the files a record carries (metadata.files), inside the scope's
   * write lock; work() runs first in the lock and its result is the list.
   * @returns {Promise<Array|null>} the list, or null when there's no record
   */
  setCarriedFiles(scope, id, work) {
    return this.locked(scope, async () => {
      const items = this.readIndex(scope);
      const at = items.findIndex((item) => item.id === id);
      if (at === -1) {
        return null;
      }
      const files = await work();
      const metadata = Object.assign({}, items[at].metadata || {});
      if (files.length > 0) {
        metadata.files = files;
      } else {
        delete metadata.files;
      }
      items[at] = this.entry(Object.assign({}, items[at], { metadata }));
      this.writeIndex(scope, items);
      return files;
    });
  }

  // register a JosIndexStorage for every enabled jos.index entity
  static registerOn(registry, context = {}) {
    const site = registry.getSite();
    const registered = [];
    for (const definition of registry.getDefinitions()) {
      const storage = definition.getStorageBlock();
      if (storage.type !== "jos.index" || storage.enabled !== true) {
        continue;
      }
      const adapter = new JosIndexStorage(
        definition,
        Object.assign({ site }, context),
      );
      registry.registerStorage(definition.getType(), adapter);
      registered.push(adapter);
    }
    return registered;
  }

  isKey(key) {
    return typeof key === "string" && KEY.test(key);
  }

  scopeFor(options = {}) {
    const scope = options && options.scope ? String(options.scope) : this.scope;
    if (this.scopes.indexOf(scope) === -1) {
      throw new JosIndexStorageError(
        "scope-not-allowed",
        `"${this.type}" is not stored at scope "${scope}"`,
      );
    }
    return scope;
  }

  locationOf(id) {
    return this.location.split("{key}").join(id);
  }

  indexPath(scope) {
    return pathIn(scope, this.indexLocation, this.context);
  }

  contentPath(scope, id) {
    return pathIn(scope, this.locationOf(id), this.context);
  }

  directoryMode(scope) {
    return resolveStorage(scope, this.context).public ? undefined : 0o700;
  }

  // the index items, cleaned: unreadable files read as empty, items whose id
  // is not a key are skipped, every location is the one storage sets
  readIndex(scope) {
    let text;
    try {
      text = fs.readFileSync(this.indexPath(scope), "utf8");
    } catch (e) {
      if (e && e.code === "ENOENT") {
        return [];
      }
      throw e;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return [];
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.items)) {
      return [];
    }
    const seen = new Set();
    const items = [];
    for (const item of parsed.items) {
      if (!isPlainObject(item) || !this.isKey(item.id) || seen.has(item.id)) {
        continue;
      }
      seen.add(item.id);
      items.push(this.entry(item));
    }
    return items;
  }

  // an index item in its fixed field order
  entry(item) {
    return {
      id: item.id,
      title: typeof item.title === "string" ? item.title : "",
      location: this.locationOf(item.id),
      order: Number.isInteger(item.order) && item.order >= 0 ? item.order : 0,
      metadata: isPlainObject(item.metadata) ? item.metadata : {},
    };
  }

  // the record checked; throws the refusal. Nothing is written before this.
  check(record) {
    if (!isPlainObject(record)) {
      throw new JosIndexStorageError(
        "invalid-document",
        "a record is an object",
      );
    }
    if (
      record.id !== undefined &&
      record.id !== null &&
      !this.isKey(record.id)
    ) {
      throw new JosIndexStorageError(
        "unknown-key",
        `"${String(record.id)}" is not an accepted id`,
      );
    }
    for (const field of Object.keys(record)) {
      if (FIELDS.indexOf(field) === -1) {
        throw new JosIndexStorageError(
          "invalid-document",
          `"${field}" is not a field of a ${this.type}`,
        );
      }
    }
    const title = record.title;
    const titleLength =
      typeof title === "string" ? Array.from(title).length : 0;
    if (titleLength < 1 || titleLength > TITLE_MAX) {
      throw new JosIndexStorageError(
        "invalid-document",
        `title is text of 1 to ${TITLE_MAX} characters`,
      );
    }
    if (
      record.order !== undefined &&
      !(Number.isInteger(record.order) && record.order >= 0)
    ) {
      throw new JosIndexStorageError(
        "invalid-document",
        "order is a whole number from 0",
      );
    }
    const metadata = record.metadata === undefined ? {} : record.metadata;
    const problem =
      shapeProblem(metadata) ||
      schemaProblem(this.valueSchema, metadata, "metadata", []);
    if (problem) {
      throw new JosIndexStorageError("invalid-document", problem);
    }
    if (record.content !== undefined && typeof record.content !== "string") {
      throw new JosIndexStorageError("invalid-document", "content is text");
    }
    if (
      typeof record.content === "string" &&
      Buffer.byteLength(record.content, "utf8") > CONTENT_MAX_BYTES
    ) {
      throw new JosIndexStorageError(
        "content-too-large",
        `content is at most ${CONTENT_MAX_BYTES} bytes`,
      );
    }
    return metadata;
  }

  // the index written atomically; a seam for the fault-injection cases
  writeIndex(scope, items) {
    writeFileAtomic(
      this.indexPath(scope),
      serialize({ items }),
      undefined,
      this.directoryMode(scope),
    );
  }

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

  /**
   * Save a record. Without an id it is a new record named <type>-<uuid>.
   * With options.create it only adds: an id already in the index is refused
   * (key-exists), checked inside the lock.
   * @returns {Promise<object>} the record as stored
   */
  async put(record, options = {}) {
    const scope = this.scopeFor(options);
    const metadata = this.check(record);
    const id =
      record.id === undefined || record.id === null
        ? `${this.type}-${crypto.randomUUID()}`
        : record.id;
    const content = sanitizeHTMLForStorage(
      typeof record.content === "string" ? record.content : "",
    );
    const saved = await this.locked(scope, () => {
      const items = this.readIndex(scope);
      const next = this.entry({
        id,
        title: record.title,
        order: record.order === undefined ? 0 : record.order,
        metadata,
      });
      const at = items.findIndex((item) => item.id === id);
      if (at !== -1 && options && options.create === true) {
        throw new JosIndexStorageError(
          "key-exists",
          `"${id}" is already a ${this.type}`,
        );
      }
      if (this.carriesFiles) {
        // the stored list stays: only setCarriedFiles writes it
        const stored =
          at === -1 || !items[at].metadata ? null : items[at].metadata.files;
        if (Array.isArray(stored) && stored.length > 0) {
          next.metadata = Object.assign({}, next.metadata, { files: stored });
        } else if (next.metadata && next.metadata.files !== undefined) {
          const kept = Object.assign({}, next.metadata);
          delete kept.files;
          next.metadata = kept;
        }
      }
      if (at === -1) {
        items.push(next);
      } else {
        items[at] = next;
      }
      const file = this.contentPath(scope, id);
      fs.mkdirSync(
        path.dirname(file),
        this.directoryMode(scope) === undefined
          ? { recursive: true }
          : { recursive: true, mode: this.directoryMode(scope) },
      );
      // the file being replaced is kept aside until the index is written
      let backup = null;
      if (fs.existsSync(file)) {
        backup = path.join(
          path.dirname(file),
          `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.bak`,
        );
        fs.renameSync(file, backup);
      }
      try {
        writeFileAtomic(file, content, undefined, this.directoryMode(scope));
        this.writeIndex(scope, items);
      } catch (e) {
        try {
          if (backup) {
            fs.renameSync(backup, file);
            backup = null;
          } else {
            fs.unlinkSync(file);
          }
        } catch {
          // the original error is the one to report
        }
        throw e;
      }
      if (backup) {
        try {
          fs.unlinkSync(backup);
        } catch {
          // a leftover backup is a dot file storage never lists
        }
      }
      return Object.assign({}, next, { content });
    });
    // a site-scope record shows on the site's pages (region records), so
    // the framing cuts and simple-img variants its content asks for are made
    // like a page save makes them (haxtheweb/issues#3408); best effort, after
    // the write, never failing it
    await this.cutImages(scope, content);
    return saved;
  }

  /** cutPageImages for a record written at site scope (the site's _config) */
  async cutImages(scope, content) {
    const site = this.context && this.context.site;
    if (scope !== "site" || !site || !site.siteDirectory || !content) return;
    try {
      // loaded here: pageImageCuts pulls in the image tooling
      const { cutPageImages } = require("./pageImageCuts.js");
      await cutPageImages(site.siteDirectory, content);
    } catch {
      // never fail a write over a cut
    }
  }

  /** @returns {object|null} the record with its content, or null */
  get(id, options = {}) {
    const scope = this.scopeFor(options);
    if (!this.isKey(id)) {
      throw new JosIndexStorageError(
        "unknown-key",
        `"${String(id)}" is not an accepted id`,
      );
    }
    const item = this.readIndex(scope).find((entry) => entry.id === id);
    if (!item) {
      return null;
    }
    let content = "";
    try {
      content = fs.readFileSync(this.contentPath(scope, id), "utf8");
    } catch (e) {
      if (!e || e.code !== "ENOENT") {
        throw e;
      }
    }
    return Object.assign({}, item, { content });
  }

  /** take the item out of the index, then remove its file */
  async remove(id, options = {}) {
    const scope = this.scopeFor(options);
    if (!this.isKey(id)) {
      throw new JosIndexStorageError(
        "unknown-key",
        `"${String(id)}" is not an accepted id`,
      );
    }
    await this.locked(scope, () => {
      const items = this.readIndex(scope);
      const kept = items.filter((item) => item.id !== id);
      if (kept.length === items.length) {
        return;
      }
      this.writeIndex(scope, kept);
      try {
        fs.unlinkSync(this.contentPath(scope, id));
      } catch (e) {
        if (!e || e.code !== "ENOENT") {
          throw e;
        }
      }
      if (this.carriesFiles) {
        fs.rmSync(this.filesPath(scope, id), { recursive: true, force: true });
      }
    });
  }

  /** the shared query over the records (no content): { items, total } */
  query(query = {}, options = {}) {
    return queryRecords(
      this.readIndex(this.scopeFor(options)),
      query,
      queryFieldsOf(this.definition),
    );
  }

  // EntityStorage interface
  load(id, options = {}) {
    const record = this.get(id, options);
    return record ? new Entity(this.definition, record) : null;
  }

  list(options = {}) {
    return this.readIndex(this.scopeFor(options)).map(
      (record) => new Entity(this.definition, record),
    );
  }

  save(entity, options = {}) {
    const record = {};
    for (const field of FIELDS) {
      const value =
        entity && typeof entity.get === "function" ? entity.get(field) : null;
      if (value !== null && value !== undefined) {
        record[field] = value;
      }
    }
    return this.put(record, options);
  }

  delete(id, options = {}) {
    return this.remove(id, options);
  }
}

module.exports = JosIndexStorage;
module.exports.JosIndexStorage = JosIndexStorage;
module.exports.JosIndexStorageError = JosIndexStorageError;
module.exports.CONTENT_MAX_BYTES = CONTENT_MAX_BYTES;
module.exports.KEY = KEY;
