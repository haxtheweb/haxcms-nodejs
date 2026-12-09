"use strict";

// Every Kit (core skeleton) ships starter pages whose slugs follow the
// canonical slug rule: a child's slug is its parent's slug, then its own
// segment. A Kit that did not (online-course shipped lesson-1-introduction
// under lesson-1) had its addresses rewritten by the first outline save
// on every new site (haxtheweb/issues#3466).
//
// Parity: haxcms-php carries the same check in SkeletonSlugsTest.php.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const SKELETONS = path.join(
  __dirname,
  "..",
  "..",
  "src",
  "coreConfig",
  "skeletons",
);

for (const file of fs
  .readdirSync(SKELETONS)
  .filter((f) => f.endsWith(".json"))) {
  test(`skeleton ${file}: child slugs follow the canonical slug rule`, () => {
    const skeleton = JSON.parse(
      fs.readFileSync(path.join(SKELETONS, file), "utf8"),
    );
    const items =
      skeleton && skeleton.build && Array.isArray(skeleton.build.items)
        ? skeleton.build.items
        : [];
    const byId = new Map(items.map((item) => [item.id, item]));
    for (const item of items) {
      if (!item.parent || typeof item.slug !== "string") {
        continue;
      }
      const parent = byId.get(item.parent);
      assert.ok(parent, `${item.id}: parent ${item.parent} is in the Kit`);
      const segments = item.slug.split("/");
      segments.pop();
      assert.equal(
        segments.join("/"),
        parent.slug,
        `${item.id}: slug "${item.slug}" starts with its parent's slug "${parent.slug}/"`,
      );
    }
  });
}
