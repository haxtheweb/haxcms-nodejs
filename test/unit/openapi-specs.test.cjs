"use strict";

// src/lib/openapiSpecs.js parses each OpenAPI spec once and shares it between
// the route auth policies (app.js) and the operationId index
// (commitContext.js) (haxtheweb/issues#3452). It uses js-yaml, the parser the
// /openapi discovery route already uses; this checks js-yaml reads both specs
// exactly as the `yaml` package (which read them before) does, so a spec
// written with something the two read differently fails here first.
//
// Constraints honored: CommonJS (.cjs), require(), NO optional chaining,
// node:test + node:assert/strict.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const YAML = require("yaml");
const { readOpenApiSpec } = require("../../src/lib/openapiSpecs.js");

const SPECS = ["site-spec.yaml", "system-spec.yaml"].map((file) =>
  path.join(__dirname, "..", "..", "src", "openapi", file),
);

for (const spec of SPECS) {
  test(path.basename(spec) + " reads the same as with the yaml package", () => {
    const expected = YAML.parse(fs.readFileSync(spec, "utf8"));
    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(readOpenApiSpec(spec))),
      JSON.parse(JSON.stringify(expected)),
    );
  });
}

test("a spec is parsed once, shared and frozen", () => {
  const first = readOpenApiSpec(SPECS[0]);
  assert.equal(readOpenApiSpec(SPECS[0]), first, "the same object again");
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.paths));
  assert.throws(() => {
    "use strict";
    first.paths.injected = {};
  }, TypeError);
});

test("a missing spec throws and is not remembered", () => {
  const missing = path.join(__dirname, "no-such-spec.yaml");
  assert.throws(() => readOpenApiSpec(missing));
  assert.throws(() => readOpenApiSpec(missing));
});
