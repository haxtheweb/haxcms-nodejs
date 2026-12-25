"use strict";

// Server paths in API answers (haxtheweb/issues#3570).
//
// Invariant: nothing a client is sent names where HAXcms is installed on the
// server: not in a success, an error, a header or a file name.
//
// probesFor() builds the requests: every operation in both OpenAPI specs with
// a valid session, each write several times with bodies a handler is likely
// to fail on (nothing, filled from the schema, the wrong types, names that
// climb out of the site, files that are not what they say). findLeaks() reads
// one answer. Shared by both backends, so they are asked exactly the same.

const { fillPath } = require("./method-matrix.cjs");

const WRITES = ["post", "put", "patch", "delete"];
// ends the session or the server under test, or needs another server
const SKIP = new Set([
  "/system/api/v1/session/logout",
  "/system/api/v1/session/refresh",
]);
// writes that only answer with what they saved when the body is right
const WORKING = {
  "patch /x/api/v1/site": {
    manifest: { site: { "manifest-title": "Path leaks" } },
  },
  "patch /x/api/v1/site/appearance": {
    manifest: { theme: { "manifest-metadata-theme-element": "clean-two" } },
  },
  "patch /x/api/v1/site/platform": { platform: { features: {} } },
  "patch /x/api/v1/site/editor": { platform: { audience: "expert" } },
  "patch /x/api/v1/site/blocks": { platform: { allowedBlocks: ["p"] } },
};
// last: they take away what the others work on
const LAST = /archive|delete|trash|rename|restore/i;

function resolveRef(spec, node) {
  let at = node;
  for (let i = 0; i < 5 && at && at.$ref; i++) {
    at = String(at.$ref)
      .replace(/^#\//, "")
      .split("/")
      .reduce((o, k) => (o ? o[k] : undefined), spec);
  }
  return at || {};
}

/** A value for a schema; text() gives the strings. */
function sample(spec, schema, text, name = "", depth = 0) {
  const s = resolveRef(spec, schema);
  if (depth > 5) {
    return null;
  }
  if (s.allOf || s.oneOf || s.anyOf) {
    const parts = (s.allOf || [(s.oneOf || s.anyOf)[0]]).map((p) =>
      sample(spec, p, text, name, depth + 1),
    );
    return parts.every((p) => p && typeof p === "object" && !Array.isArray(p))
      ? Object.assign({}, ...parts)
      : parts[0];
  }
  if (Array.isArray(s.enum)) {
    return s.enum[0];
  }
  const type = Array.isArray(s.type) ? s.type[0] : s.type;
  if (type === "object" || s.properties) {
    const out = {};
    Object.keys(s.properties || {}).forEach((key) => {
      out[key] = sample(spec, s.properties[key], text, key, depth + 1);
    });
    return out;
  }
  if (type === "array") {
    return [sample(spec, s.items || {}, text, name, depth + 1)];
  }
  if (type === "integer" || type === "number") {
    return 1;
  }
  if (type === "boolean") {
    return true;
  }
  return text(name);
}

/** The same shape with every value of another type than asked. */
function wrongTypes(value) {
  if (Array.isArray(value)) {
    return "not-a-list";
  }
  if (value && typeof value === "object") {
    const out = {};
    Object.keys(value).forEach((key) => {
      out[key] = wrongTypes(value[key]);
    });
    return out;
  }
  return typeof value === "string" ? { not: ["text"] } : "not-a-number";
}

/**
 * Every request to make: { id, method, url, json | file, last }.
 * @param {object} spec parsed OpenAPI document
 * @param {object} opts { prefix, params, siteName }
 */
function probesFor(spec, opts) {
  const out = [];
  Object.keys(spec.paths || {}).forEach((template) => {
    if (SKIP.has(template)) {
      return;
    }
    const operations = spec.paths[template];
    const good = opts.prefix + fillPath(template, opts.params);
    const climbing = {};
    (template.match(/\{([^}]*)\}/g) || []).forEach((name) => {
      climbing[name.slice(1, -1)] = "../../../nope";
    });
    const bad = opts.prefix + fillPath(template, climbing);
    const add = (method, variant, url, body = {}) =>
      out.push({
        id: `${method.toUpperCase()} ${template} (${variant})`,
        method: method.toUpperCase(),
        url,
        last: LAST.test(template) || method === "delete",
        ...body,
      });
    if (operations.get) {
      add("get", "as documented", good);
      if (bad !== good) {
        add("get", "climbing address", bad);
      }
      const query = {};
      (operations.get.parameters || []).forEach((ref) => {
        const p = resolveRef(spec, ref);
        if (p.in === "query") {
          query[p.name] = "../../../nope";
        }
      });
      if (Object.keys(query).length) {
        add("get", "climbing query", good + "?" + new URLSearchParams(query));
      }
    }
    WRITES.filter((method) => operations[method]).forEach((method) => {
      const content =
        resolveRef(spec, operations[method].requestBody).content || {};
      const json = content["application/json"];
      add(method, "nothing sent", good, { json: {} });
      const site = { name: opts.siteName };
      const working = WORKING[`${method} ${template}`];
      if (working) {
        add(method, "a body that works", good, { json: { ...working, site } });
      }
      if (json && json.schema) {
        const filled = (text) => {
          const body = sample(spec, json.schema, text);
          return body && typeof body === "object" && !Array.isArray(body)
            ? { ...body, site }
            : body;
        };
        add(method, "names that don't exist", good, {
          json: filled(() => "nope-3570"),
        });
        add(method, "names that climb", good, {
          json: filled(() => "../../../nope"),
        });
        add(method, "wrong types", good, {
          json: { ...wrongTypes(filled(() => "x")), site },
        });
      }
      if (content["multipart/form-data"]) {
        ["docx", "zip", "png"].forEach((ext) => {
          add(method, `a .${ext} that isn't one`, good, {
            file: { name: `broken.${ext}`, body: "not really a " + ext },
          });
        });
      }
      if (bad !== good) {
        add(method, "climbing address", bad, { json: { site } });
      }
    });
  });
  return out;
}

/** The ways a path can be written in an answer. */
function writtenAs(root) {
  return [
    root,
    root.replace(/\//g, "\\/"),
    encodeURIComponent(root),
    encodeURI(root),
    Buffer.from(root).toString("base64").replace(/=+$/, "").slice(0, -2),
  ];
}

/**
 * Which server folders an answer names.
 * @param {{headers: object, text: string}} answer
 * @param {Array<string>} roots absolute folders no answer may name
 * @returns {Array<string>} what was found, with a little of what is around it
 */
function findLeaks(answer, roots) {
  const texts = [
    ["header", JSON.stringify(answer.headers || {})],
    ["body", String(answer.text || "")],
  ];
  const found = [];
  roots.filter(Boolean).forEach((root) => {
    texts.forEach(([where, text]) => {
      const at = writtenAs(root)
        .map((form) => text.indexOf(form))
        .find((index) => index !== -1);
      if (at !== undefined) {
        found.push(
          `${where}: …${text.slice(Math.max(0, at - 60), at + root.length + 60).replace(/\s+/g, " ")}…`,
        );
      }
    });
  });
  return found;
}

module.exports = { findLeaks, probesFor, sample, wrongTypes };
