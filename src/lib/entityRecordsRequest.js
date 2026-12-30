"use strict";

// The answers of /x/api/v1/entities/{type} and /x/api/v1/entities/{type}/{key}
// for a jos.index type (regions, templates; haxtheweb/issues#3055, #3408,
// #3052). The site route and the conformance cases (routes.json) both call
// entityRecordsRequest, so the cases check the answers the route gives.
// Spec: https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#routes
// Kept identical in haxcms-php (EntityRecordsRequest.php).
//
// Invariants:
// - only an enabled, non-secret, non-internal type with enabled jos.index
//   storage is served; anything else is 404, before any file is touched;
// - every read and write goes through JosIndexStorage, so ids are keys,
//   locations come from storage, content is sanitized and writes are locked;
// - a refusal answers its code; anything unexpected is a fixed 500 message,
//   so no path or internal detail reaches the caller;
// - an anonymous caller (request.caller "anonymous") only reads, and only at
//   site scope: the site's public _config, the same records a static host
//   serves as files. Anything else is 401 sign-in-required, before any file
//   is touched;
// - when the host's user scope is one folder for every user
//   (context.sharedUserScope, HAXiam until haxtheweb/issues#2479), the user
//   scope is refused before anything is read or written, so one person's
//   records never show up as another's;
// - a site-scope save or delete goes through the plugins' entity hooks when
//   the caller passes context.recordSave (haxtheweb/issues#3564): after the
//   record is checked, before anything is written. A veto writes nothing.
//   Of what the hooks return only the content is taken, and it is checked
//   and sanitized like any other. The user scope is one person's own and no
//   plugin of the site hears about it.

const JosIndexStorage = require("./JosIndexStorage.js");
const { queryFromRequest } = require("./entityQuery.js");
const { RETRY_AFTER_SECONDS } = require("./siteWriteLock.js");

const REFUSALS = {
  "sign-in-required": 401,
  "invalid-document": 400,
  "unknown-key": 400,
  "scope-not-allowed": 400,
  "unknown-field": 400,
  "invalid-query": 400,
  "content-too-large": 413,
  "key-exists": 409,
  "site-locked": 503,
  "system-locked": 503,
};

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// is this type served by the entity record routes?
function servable(definition) {
  if (!definition || !definition.isEnabled()) {
    return false;
  }
  const storage = definition.getStorageBlock();
  return (
    storage.type === "jos.index" &&
    storage.enabled === true &&
    storage.secret !== true &&
    definition.getAuth() !== "internal"
  );
}

function answer(status, data, extra = {}) {
  return Object.assign({ status, data }, extra);
}

function refusal(code, message) {
  const status = REFUSALS[code];
  return answer(
    status,
    { message: message || code, reason: code },
    status === 503 ? { retryAfter: RETRY_AFTER_SECONDS } : {},
  );
}

function notFound(message) {
  return answer(404, { message });
}

// the record from a request body; a site member is ignored
function recordFrom(body) {
  if (!isPlainObject(body)) {
    return null;
  }
  const record = Object.assign({}, body);
  delete record.site;
  return record;
}

// what a plugin that refused the change says
function refused(veto) {
  return answer(veto.status || 409, {
    message: veto.message,
    plugin: veto.plugin,
  });
}

function hooksFor(context, scope) {
  return scope === "site" && typeof context.recordSave === "function"
    ? context.recordSave
    : null;
}

// save a record with the entity hooks around it; { saved } or { veto }
async function saveRecord(storage, record, options, context) {
  const recordSave = hooksFor(context, options.scope);
  if (!recordSave) {
    return { saved: await storage.put(record, options) };
  }
  // a record that would be refused never reaches a plugin
  const metadata = storage.check(record);
  const hasId = record.id !== undefined && record.id !== null;
  const previous = hasId ? storage.get(record.id, options) : null;
  if (previous && options.create === true) {
    return { saved: await storage.put(record, options) };
  }
  const submitted = Object.assign(hasId ? { id: record.id } : {}, {
    title: record.title,
    order: record.order === undefined ? 0 : record.order,
    metadata,
    content: typeof record.content === "string" ? record.content : "",
  });
  const save = await recordSave(storage.type, submitted, previous);
  if (save.veto) {
    return { veto: save.veto };
  }
  let next = record;
  const content = isPlainObject(save.record) ? save.record.content : undefined;
  if (typeof content === "string" && content !== submitted.content) {
    const changed = Object.assign({}, record, { content });
    try {
      storage.check(changed);
      next = changed;
    } catch {
      // what a hook made of it can't be stored: the submitted one is saved
    }
  }
  const saved = await storage.put(next, options);
  await save.after(saved);
  return { saved };
}

// delete a record with the entity hooks around it; a veto, or null
async function removeRecord(storage, key, options, context) {
  const recordSave = hooksFor(context, options.scope);
  const previous = recordSave ? storage.get(key, options) : null;
  if (!previous) {
    await storage.remove(key, options);
    return null;
  }
  const save = await recordSave(storage.type, previous, null, { delete: true });
  if (save.veto) {
    return save.veto;
  }
  await storage.remove(key, options);
  await save.after(previous);
  return null;
}

/**
 * Answer one entity record request.
 * @param {EntityDefinition} definition the requested type
 * @param {object} request { method, key, query, body, caller }: key is null
 *   for the collection; query is the parsed address query; caller is
 *   "anonymous" for a caller who is not signed in
 * @param {object} context { site, systemDirectory, lockTimeoutMs,
 *   sharedUserScope, recordSave }: recordSave(type, record, previous, opts)
 *   is pluginSystem.recordSave for this site and user
 * @returns {Promise<object>} { status, data, retryAfter? }
 */
async function entityRecordsRequest(definition, request = {}, context = {}) {
  if (!servable(definition)) {
    return notFound("entity type not found");
  }
  const type = definition.getType();
  const method = String(request.method || "GET").toUpperCase();
  const query = isPlainObject(request.query) ? request.query : {};
  const hasKey = typeof request.key === "string" && request.key !== "";
  const key = hasKey ? request.key : null;
  const anonymous = request.caller === "anonymous";
  if (anonymous && method !== "GET") {
    return refusal("sign-in-required", "sign in to change records");
  }
  if (
    anonymous &&
    typeof query.scope === "string" &&
    query.scope !== "" &&
    query.scope !== "site"
  ) {
    return refusal("sign-in-required", "sign in to read this scope");
  }
  const storage = new JosIndexStorage(definition, context);
  try {
    const scope = storage.scopeFor(
      typeof query.scope === "string" && query.scope !== ""
        ? { scope: query.scope }
        : {},
    );
    if (anonymous && scope !== "site") {
      return refusal("sign-in-required", "sign in to read this scope");
    }
    if (scope === "user" && context.sharedUserScope === true) {
      return refusal(
        "scope-not-allowed",
        "the user scope is not per user on this host",
      );
    }
    const options = { scope };
    if (!hasKey && method === "GET") {
      const result = storage.query(queryFromRequest(query), options);
      return answer(200, {
        type,
        scope,
        total: result.total,
        items: result.items,
      });
    }
    if (!hasKey && method === "POST") {
      const record = recordFrom(request.body);
      if (!record) {
        return refusal("invalid-document", "the body is a record object");
      }
      const created = await saveRecord(
        storage,
        record,
        Object.assign({ create: true }, options),
        context,
      );
      return created.veto ? refused(created.veto) : answer(201, created.saved);
    }
    if (hasKey && method === "PUT") {
      if (!storage.isKey(key)) {
        return refusal("unknown-key", "the address does not name an id");
      }
      const record = recordFrom(request.body);
      if (!record) {
        return refusal("invalid-document", "the body is a record object");
      }
      if (record.id !== undefined && record.id !== null && record.id !== key) {
        return refusal(
          "invalid-document",
          "the id in the body is not the id in the address",
        );
      }
      record.id = key;
      const stored = await saveRecord(storage, record, options, context);
      return stored.veto ? refused(stored.veto) : answer(200, stored.saved);
    }
    if (hasKey && (method === "GET" || method === "DELETE")) {
      if (!storage.isKey(key)) {
        return notFound(`${type} not found`);
      }
      if (method === "DELETE") {
        const veto = await removeRecord(storage, key, options, context);
        return veto ? refused(veto) : answer(200, { type, scope, id: key });
      }
      const record = storage.get(key, options);
      return record ? answer(200, record) : notFound(`${type} not found`);
    }
    return answer(405, { message: "method not allowed" });
  } catch (e) {
    if (e && Object.prototype.hasOwnProperty.call(REFUSALS, e.code)) {
      return refusal(e.code, e.message);
    }
    return answer(500, { message: "internal error" });
  }
}

module.exports = entityRecordsRequest;
module.exports.entityRecordsRequest = entityRecordsRequest;
module.exports.servable = servable;
