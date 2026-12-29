"use strict";

// The order a reader meets pages in: top-level pages by order, each followed
// by its sub-pages. haxcms-php reads the same vectors
// (system/backend/php/tests/fixtures/reading-order-vectors.json).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const JSONOutlineSchema = require("../../src/lib/JSONOutlineSchema.js");
const { vectors } = require("../fixtures/reading-order-vectors.json");

test("readingOrder matches the shared vectors", () => {
  assert.ok(vectors.length >= 10);
  for (const { name, items, expected } of vectors) {
    const ids = JSONOutlineSchema.readingOrder(
      items.map((item) => ({ ...item })),
    ).map((item) => String(item.id));
    assert.deepEqual(ids, expected, name);
  }
});

test("readingOrder leaves the stored items as they were", () => {
  const jos = new JSONOutlineSchema();
  jos.items = [
    { id: "b", parent: null, order: 1 },
    { id: "kid", parent: "b", order: 0 },
    { id: "a", parent: null, order: 0 },
  ];
  const before = jos.items.map((item) => item.id);
  assert.deepEqual(
    jos.readingOrder().map((item) => item.id),
    ["a", "b", "kid"],
  );
  assert.deepEqual(
    jos.items.map((item) => item.id),
    before,
  );
});

test("readingOrder takes a deep outline without recursion limits", () => {
  const items = [];
  for (let i = 0; i < 20000; i++) {
    items.push({
      id: "p" + i,
      parent: i === 0 ? null : "p" + (i - 1),
      order: 0,
    });
  }
  const sorted = JSONOutlineSchema.readingOrder(items);
  assert.equal(sorted.length, 20000);
  assert.equal(sorted[19999].id, "p19999");
});
