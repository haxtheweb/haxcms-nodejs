"use strict";

// Kit answers (haxtheweb/issues#3434): src/lib/skeletonChoices.js against
// test/fixtures/skeleton-choices-cases.json. haxcms-php runs the same file
// (tests/fixtures/skeleton-choices-cases.json, kept identical) through
// SkeletonChoices::apply, so the two backends answer every case the same.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { applySkeletonChoices } = require("../../src/lib/skeletonChoices.js");

const fixture = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "../fixtures/skeleton-choices-cases.json"),
    "utf8",
  ),
);

for (const c of fixture.cases) {
  test(c.name, () => {
    const before = JSON.stringify(c.skeleton);
    const result = applySkeletonChoices(
      c.skeleton,
      c.answers,
      c.installedThemes,
    );
    assert.deepEqual(result, c.expect);
    // the trusted skeleton is never modified
    assert.equal(JSON.stringify(c.skeleton), before);
  });
}

test("the fixture covers refusals and successes", () => {
  assert.ok(fixture.cases.some((c) => c.expect.ok === false));
  assert.ok(fixture.cases.some((c) => c.expect.ok === true));
});

// skeletonsList `choices`: test/fixtures/skeleton-choices-list-cases.json,
// shared with haxcms-php SkeletonChoices::listChoices.
const { listSkeletonChoices } = require("../../src/lib/skeletonChoices.js");
const listFixture = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "../fixtures/skeleton-choices-list-cases.json"),
    "utf8",
  ),
);
for (const c of listFixture.cases) {
  test(`list: ${c.name}`, () => {
    assert.deepEqual(listSkeletonChoices(c.skeleton), c.expect);
  });
}
