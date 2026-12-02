// The OpenAPI specs (openapi/site-spec.yaml, openapi/system-spec.yaml),
// parsed once per process. Startup reads each spec in more than one place
// (the route auth policies in app.js, the operationId index in
// commitContext.js); parsing a ~140 KB spec costs real time on a slow device,
// so the parsed spec is kept and shared (haxtheweb/issues#3452).
//
// js-yaml is the parser the /openapi discovery route already uses for these
// files; test/unit/openapi-specs.test.cjs checks it reads both specs the same
// as the `yaml` package. The result is frozen: callers only read it, and a
// shared object must not be changed by one of them.
const fs = require("fs");
const path = require("path");
const yaml = require("js-yaml");

const parsed = new Map();

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
  }
  return value;
}

// Throws when the file can't be read or parsed (nothing is kept, so the next
// call tries again), as reading and parsing it directly would.
function readOpenApiSpec(file) {
  const key = path.resolve(file);
  if (!parsed.has(key)) {
    parsed.set(key, deepFreeze(yaml.load(fs.readFileSync(key, "utf8"))));
  }
  return parsed.get(key);
}

module.exports = { readOpenApiSpec };
