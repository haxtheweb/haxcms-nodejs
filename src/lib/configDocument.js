"use strict";

// What a config document may hold (haxtheweb/issues#3447). Spec and
// conformance cases:
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#what-a-config-document-may-hold
// Mirrored in haxcms-php system/backend/php/lib/ConfigDocument.php.
//
// Invariants:
// - a document is a JSON object, at most MAX_DEPTH levels deep, with no
//   object key that is a whole number (JavaScript orders those first, so
//   the two backends would write different bytes);
// - a document as written is at most MAX_BYTES;
// - a value schema is a small subset of JSON Schema. Every keyword here is
//   implemented the same way in both backends and the registry schema
//   refuses any other, so a schema never means two things.

const MAX_BYTES = 262144;
const MAX_DEPTH = 32;
const WHOLE_NUMBER = /^(0|[1-9][0-9]*)$/;

// the JSON kind of a value
function kindOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "object";
  if (typeof value === "number") return "number";
  return typeof value;
}

/**
 * Why a value cannot be a config document, or null when it can.
 * @param {*} value
 * @returns {string|null}
 */
function shapeProblem(value) {
  if (kindOf(value) !== "object") {
    return "a config document is an object";
  }
  const walk = (node, depth, where) => {
    const kind = kindOf(node);
    if (kind !== "object" && kind !== "array") {
      return null;
    }
    if (depth > MAX_DEPTH) {
      return `${where} is nested deeper than ${MAX_DEPTH} levels`;
    }
    for (const key of Object.keys(node)) {
      if (kind === "object" && WHOLE_NUMBER.test(key)) {
        return `${where} has the whole-number key "${key}"; use a list`;
      }
      const problem = walk(node[key], depth + 1, `${where}.${key}`);
      if (problem) {
        return problem;
      }
    }
    return null;
  };
  return walk(value, 1, "document");
}

const isType = (type, value) => {
  const kind = kindOf(value);
  if (type === "integer") {
    return kind === "number" && Number.isInteger(value);
  }
  return kind === type;
};

/**
 * Why a value does not follow a value schema, or null when it does.
 * @param {object} schema the subset the registry schema allows
 * @param {*} value
 * @param {string} where the path, for the message
 * @param {string[]} skip top-level fields the schema does not own
 * @returns {string|null}
 */
function schemaProblem(schema, value, where = "document", skip = []) {
  if (!schema || typeof schema !== "object") {
    return null;
  }
  const kind = kindOf(value);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `${where} is not one of the allowed values`;
  }
  // one type name, or a list of them when a field may be more than one kind
  const types = [].concat(schema.type == null ? [] : schema.type);
  if (types.length && !types.some((type) => isType(type, value))) {
    return `${where} is not ${types.join(" or ")}`;
  }
  if (kind === "string") {
    // characters, not UTF-16 units or bytes
    const length = Array.from(value).length;
    if (Number.isInteger(schema.minLength) && length < schema.minLength) {
      return `${where} is shorter than ${schema.minLength}`;
    }
    if (Number.isInteger(schema.maxLength) && length > schema.maxLength) {
      return `${where} is longer than ${schema.maxLength}`;
    }
  }
  if (kind === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `${where} is less than ${schema.minimum}`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${where} is more than ${schema.maximum}`;
    }
  }
  if (kind === "array") {
    if (Number.isInteger(schema.minItems) && value.length < schema.minItems) {
      return `${where} has fewer than ${schema.minItems} items`;
    }
    if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) {
      return `${where} has more than ${schema.maxItems} items`;
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const problem = schemaProblem(schema.items, value[i], `${where}[${i}]`);
        if (problem) {
          return problem;
        }
      }
    }
  }
  if (kind === "object") {
    const has = (object, key) =>
      Object.prototype.hasOwnProperty.call(object, key);
    const properties =
      schema.properties && typeof schema.properties === "object"
        ? schema.properties
        : {};
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (!has(value, key)) {
        return `${where}.${key} is required`;
      }
    }
    for (const key of Object.keys(value)) {
      if (skip.includes(key)) {
        continue;
      }
      let rule = null;
      if (has(properties, key)) {
        rule = properties[key];
      } else if (schema.additionalProperties === false) {
        return `${where}.${key} is not a field of this document`;
      } else if (
        schema.additionalProperties &&
        typeof schema.additionalProperties === "object"
      ) {
        rule = schema.additionalProperties;
      }
      if (rule) {
        const problem = schemaProblem(rule, value[key], `${where}.${key}`);
        if (problem) {
          return problem;
        }
      }
    }
  }
  return null;
}

module.exports = { shapeProblem, schemaProblem, MAX_BYTES, MAX_DEPTH };
