"use strict";

// The shared list query for entities (haxtheweb/issues#3055 Phase 3): item,
// region and template lists all go through queryRecords, so a filter means
// the same thing on pages, regions and templates. Spec and conformance:
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#querying-a-list
// Kept identical in haxcms-php (EntityQuery.php).
//
// Invariants:
// - only fields the entity lists in filterableFields, sortableFields and
//   selectableFields can be used; anything else is refused (unknown-field);
// - values compare as text (true, false, null as those words, numbers as JSON
//   writes them), so an HTTP query string and a stored value mean the same;
// - sorting is by Unicode code point, never by locale, and ties fall back to
//   order then id, so both backends answer in the same order;
// - limit is 1 to 500 (50 by default); total counts every match.

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

class EntityQueryError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "EntityQueryError";
    this.code = code;
    this.status = 400;
  }
}

// the value of a top-level field or metadata.<name>; undefined when missing
function fieldValue(record, field) {
  if (!record || typeof record !== "object") {
    return undefined;
  }
  if (field.startsWith("metadata.")) {
    const metadata = record.metadata;
    const name = field.slice("metadata.".length);
    return metadata &&
      typeof metadata === "object" &&
      !Array.isArray(metadata) &&
      Object.prototype.hasOwnProperty.call(metadata, name)
      ? metadata[name]
      : undefined;
  }
  return Object.prototype.hasOwnProperty.call(record, field)
    ? record[field]
    : undefined;
}

// a scalar as the text it is compared by; null for anything else
function asText(value) {
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : null;
  }
  if (typeof value === "string") {
    return value;
  }
  return null;
}

// compare two strings by Unicode code point (not UTF-16 code unit, not locale)
function compareCodePoints(a, b) {
  const x = Array.from(a);
  const y = Array.from(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d !== 0) {
      return d < 0 ? -1 : 1;
    }
  }
  return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
}

// missing and null are lower than anything; two numbers compare as numbers;
// anything else as text
function compareValues(a, b) {
  const aMissing = a === undefined || a === null;
  const bMissing = b === undefined || b === null;
  if (aMissing || bMissing) {
    return aMissing && bMissing ? 0 : aMissing ? -1 : 1;
  }
  if (typeof a === "number" && typeof b === "number") {
    return a === b ? 0 : a < b ? -1 : 1;
  }
  const x = asText(a);
  const y = asText(b);
  return compareCodePoints(
    x === null ? JSON.stringify(a) : x,
    y === null ? JSON.stringify(b) : y,
  );
}

function defaultOrder(a, b) {
  const byOrder = compareValues(
    typeof a.order === "number" ? a.order : 0,
    typeof b.order === "number" ? b.order : 0,
  );
  return byOrder !== 0
    ? byOrder
    : compareValues(
        String(a.id == null ? "" : a.id),
        String(b.id == null ? "" : b.id),
      );
}

// a non-negative whole number from a number or a digit string, else null
function wholeNumber(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string" && /^\d{1,9}$/.test(value)) {
    return parseInt(value, 10);
  }
  return null;
}

/**
 * The records a query asks for.
 * @param {object[]} records plain records
 * @param {object} query { filter, sort, offset, limit, fields }
 * @param {object} fields { primaryKey, filterableFields, sortableFields,
 *   selectableFields }
 * @returns {{ items: object[], total: number }}
 */
function queryRecords(records, query = {}, fields = {}) {
  const q = query && typeof query === "object" ? query : {};
  const filterable = fields.filterableFields || [];
  const sortable = fields.sortableFields || [];
  const selectable = fields.selectableFields || [];
  const primaryKey = fields.primaryKey || "id";

  const filters = [];
  const filter = q.filter && typeof q.filter === "object" ? q.filter : {};
  for (const field of Object.keys(filter)) {
    if (filterable.indexOf(field) === -1) {
      throw new EntityQueryError(
        "unknown-field",
        `"${field}" is not a field this list can be filtered by`,
      );
    }
    const wanted = (
      Array.isArray(filter[field]) ? filter[field] : [filter[field]]
    )
      .map(asText)
      .filter((text) => text !== null);
    filters.push([field, wanted]);
  }

  let sortField = null;
  let descending = false;
  if (q.sort !== undefined && q.sort !== null && q.sort !== "") {
    if (typeof q.sort !== "string") {
      throw new EntityQueryError("invalid-query", "sort is one field name");
    }
    descending = q.sort.startsWith("-");
    sortField = descending ? q.sort.slice(1) : q.sort;
    if (sortable.indexOf(sortField) === -1) {
      throw new EntityQueryError(
        "unknown-field",
        `"${sortField}" is not a field this list can be sorted by`,
      );
    }
  }

  const offset =
    q.offset === undefined || q.offset === null || q.offset === ""
      ? 0
      : wholeNumber(q.offset);
  if (offset === null) {
    throw new EntityQueryError(
      "invalid-query",
      "offset is a whole number from 0",
    );
  }
  const limit =
    q.limit === undefined || q.limit === null || q.limit === ""
      ? DEFAULT_LIMIT
      : wholeNumber(q.limit);
  if (limit === null || limit < 1 || limit > MAX_LIMIT) {
    throw new EntityQueryError(
      "invalid-query",
      `limit is a whole number from 1 to ${MAX_LIMIT}`,
    );
  }

  let selected = null;
  if (q.fields !== undefined && q.fields !== null && q.fields !== "") {
    const list = Array.isArray(q.fields)
      ? q.fields
      : String(q.fields).split(",");
    for (const field of list) {
      if (selectable.indexOf(field) === -1) {
        throw new EntityQueryError(
          "unknown-field",
          `"${field}" is not a field this list can return`,
        );
      }
    }
    selected = [primaryKey].concat(list.filter((f) => f !== primaryKey));
  }

  const matches = records.filter((record) =>
    filters.every(([field, wanted]) => {
      const value = fieldValue(record, field);
      if (value === undefined) {
        return false;
      }
      const values = Array.isArray(value) ? value : [value];
      return values.some((v) => {
        const text = asText(v);
        return text !== null && wanted.indexOf(text) !== -1;
      });
    }),
  );
  matches.sort((a, b) => {
    if (sortField) {
      const c = compareValues(
        fieldValue(a, sortField),
        fieldValue(b, sortField),
      );
      if (c !== 0) {
        return descending ? -c : c;
      }
    }
    return defaultOrder(a, b);
  });
  const page = matches.slice(offset, offset + limit).map((record) => {
    if (!selected) {
      return record;
    }
    const out = {};
    for (const field of selected) {
      if (Object.prototype.hasOwnProperty.call(record, field)) {
        out[field] = record[field];
      }
    }
    return out;
  });
  return { items: page, total: matches.length };
}

// the query fields of an entity definition
function queryFieldsOf(definition) {
  return {
    primaryKey: definition.getPrimaryKey() || "id",
    filterableFields: definition.getFilterableFields(),
    sortableFields: definition.getSortableFields(),
    selectableFields: definition.getSelectableFields(),
  };
}

// a query from an HTTP query string: filter[field]=a&filter[field]=b, sort,
// offset, limit, fields=a,b
function queryFromRequest(params = {}) {
  const query = {};
  const filter = {};
  for (const [name, raw] of Object.entries(params || {})) {
    const match = /^filter\[([A-Za-z0-9_.-]+)\]$/.exec(name);
    if (match) {
      filter[match[1]] = raw;
    } else if (
      name === "filter" &&
      raw &&
      typeof raw === "object" &&
      !Array.isArray(raw)
    ) {
      Object.assign(filter, raw);
    } else if (["sort", "offset", "limit", "fields"].indexOf(name) !== -1) {
      query[name] = Array.isArray(raw) ? raw[raw.length - 1] : raw;
    }
  }
  if (Object.keys(filter).length) {
    query.filter = filter;
  }
  return query;
}

module.exports = {
  queryRecords,
  queryFieldsOf,
  queryFromRequest,
  EntityQueryError,
  DEFAULT_LIMIT,
  MAX_LIMIT,
};
