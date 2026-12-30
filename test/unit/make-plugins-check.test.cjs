"use strict";

// scripts/make-plugins-check.mjs: which optional plugins Make's list lacks.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const SOURCE = `
const CORE = [
  // "commented" is not listed
  "views",
  "forms",
];
const LISTED_ONLY = [
  "mcp",
];
`;

test("a plugin in neither list is named; a comment doesn't list one", async () => {
  const { unknownToMake } = await import(
    "../../scripts/make-plugins-check.mjs"
  );
  assert.deepEqual(unknownToMake(SOURCE, ["forms", "mcp", "views"]), []);
  assert.deepEqual(unknownToMake(SOURCE, ["commented", "mcp", "new-one"]), [
    "commented",
    "new-one",
  ]);
});

test("a list that can't be found is an error, never a pass", async () => {
  const { unknownToMake } = await import(
    "../../scripts/make-plugins-check.mjs"
  );
  assert.throws(() => unknownToMake("const CORE = [];", ["views"]), /no CORE/);
  assert.throws(
    () => unknownToMake(SOURCE.replace("LISTED_ONLY", "OTHER"), ["views"]),
    /no LISTED_ONLY/,
  );
});

test("the plugins it checks are the ones the spec copy carries", async () => {
  const { optionalPlugins } = await import(
    "../../scripts/make-plugins-check.mjs"
  );
  const plugins = optionalPlugins(path.join(__dirname, "../.."));
  assert.ok(plugins.includes("views"));
  assert.ok(plugins.length > 30);
});
