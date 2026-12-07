"use strict";

// A page whose order is missing or not a number sorts as order 0 on both
// backends and on every Node version. haxcms-php reads the same vectors
// (system/backend/php/tests/fixtures/outline-order-vectors.json).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const JSONOutlineSchema = require("../../src/lib/JSONOutlineSchema.js");
const vectors = require("../fixtures/outline-order-vectors.json");

test("orderValue matches the shared vectors", () => {
  for (const { input, value } of vectors.orderValues) {
    assert.equal(
      JSONOutlineSchema.orderValue(input),
      value,
      JSON.stringify(input),
    );
  }
});

test("orderTree matches the shared vectors", () => {
  assert.ok(vectors.trees.length >= 100);
  for (const { items, orderedIds } of vectors.trees) {
    const jos = new JSONOutlineSchema();
    jos.items = items.map((item) => ({ ...item }));
    const ids = jos.orderTree(jos.items).map((item) => item.id);
    assert.deepEqual(ids, orderedIds, JSON.stringify(items));
  }
});

test("pages with an unusable order sort as order 0, keeping their place", () => {
  const jos = new JSONOutlineSchema();
  jos.items = [
    { id: "a", parent: null, order: 1 },
    { id: "b", parent: null },
    { id: "c", parent: null, order: "x" },
    { id: "d", parent: null, order: -1 },
    { id: "e", parent: null, order: null },
  ];
  assert.deepEqual(
    jos.orderTree(jos.items).map((item) => item.id),
    ["d", "b", "c", "e", "a"],
  );
});
