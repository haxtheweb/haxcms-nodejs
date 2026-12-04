const test = require("node:test");
const assert = require("node:assert/strict");
const fc = require("fast-check");
const { fuzzConfig } = require("../_helpers/fuzz-config.cjs");
const {
  validateJavaScriptSyntax,
  validateCSS,
} = require("../../src/lib/customCodeValidation.js");
const RUNS = fuzzConfig({ defaultSeed: 20261113 });

test("custom-code parsers report results without executing arbitrary source", () => {
  globalThis.haxCustomCodeExecuted = false;
  try {
    assert.equal(
      validateJavaScriptSyntax("globalThis.haxCustomCodeExecuted = true;")
        .valid,
      true,
    );
    fc.assert(
      fc.property(fc.string({ maxLength: 2048 }), (code) => {
        for (const validate of [validateJavaScriptSyntax, validateCSS]) {
          const result = validate(code);
          assert.equal(typeof result.valid, "boolean");
          if (!result.valid) {
            assert.ok(result.line >= 1);
            assert.ok(result.column >= 1);
          }
        }
        assert.equal(globalThis.haxCustomCodeExecuted, false);
      }),
      RUNS,
    );
  } finally {
    delete globalThis.haxCustomCodeExecuted;
  }
});

test("module imports/exports are rejected as syntax policy, including nested dynamic imports", () => {
  for (const source of [
    'import "x";',
    "export default 1;",
    'async function x() { return import("x"); }',
  ])
    assert.equal(validateJavaScriptSyntax(source).valid, false);
  for (const source of [
    "",
    "await Promise.resolve();",
    'const text = "import(\\"x\\")";',
    'const html = "</template><img src=x>";',
  ])
    assert.equal(validateJavaScriptSyntax(source).valid, true);
  assert.equal(validateCSS("").valid, true);
  assert.equal(validateCSS("body { color: red;").valid, false);
});
