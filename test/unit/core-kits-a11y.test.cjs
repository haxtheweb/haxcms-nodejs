// Every core Kit (src/coreConfig/skeletons) makes a new site that passes the
// page check's accessibility rules before anyone edits it
// (haxtheweb/issues#3508): headings never skip a level under the page title
// (the page's H1), every image has alt text, and the theme colour reads
// against white at 4.5:1 or better. Same checks as haxcms-php
// tests/Unit/CoreKitsAccessibilityTest.php, on the same Kit files.
const test = require("node:test");
const { describe } = test;
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SKELETONS = path.join(__dirname, "../../src/coreConfig/skeletons");
const kits = fs
  .readdirSync(SKELETONS)
  .filter((name) => name.endsWith(".json"))
  .sort();

function pages(raw) {
  const kit = JSON.parse(raw);
  return kit && kit.build && Array.isArray(kit.build.items)
    ? kit.build.items
    : [];
}

function contrastWithWhite(hex) {
  let h = hex.replace("#", "");
  if (h.length === 3) {
    h = h
      .split("")
      .map((c) => c + c)
      .join("");
  }
  const channel = (pair) => {
    const c = parseInt(pair, 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const l =
    0.2126 * channel(h.slice(0, 2)) +
    0.7152 * channel(h.slice(2, 4)) +
    0.0722 * channel(h.slice(4, 6));
  return 1.05 / (l + 0.05);
}

describe("core Kits make accessible sites", () => {
  test("every core Kit is checked", () => {
    assert.ok(kits.length >= 10, `found ${kits.length} Kits`);
  });

  for (const name of kits) {
    const raw = fs.readFileSync(path.join(SKELETONS, name), "utf8");

    test(`${name}: headings never skip a level`, () => {
      const problems = [];
      for (const page of pages(raw)) {
        let previous = 1;
        for (const m of String(page.content || "").matchAll(/<h([1-6])\b/gi)) {
          const level = Number(m[1]);
          if (level > previous + 1) {
            problems.push(`${page.title}: h${level} after h${previous}`);
          }
          previous = level;
        }
      }
      assert.deepEqual(problems, []);
    });

    test(`${name}: every image has alt text`, () => {
      const problems = [];
      for (const page of pages(raw)) {
        for (const m of String(page.content || "").matchAll(
          /<(?:img|media-image|simple-img)\b[^>]*>/gi,
        )) {
          if (!/\salt\s*=/i.test(m[0])) {
            problems.push(`${page.title}: ${m[0].slice(0, 60)}`);
          }
        }
      }
      assert.deepEqual(problems, []);
    });

    test(`${name}: theme colour reads against white`, () => {
      const hexes = new Set(
        Array.from(
          raw.matchAll(/"hexCode":\s*"(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})"/g),
          (m) => m[1],
        ),
      );
      for (const hex of hexes) {
        const ratio = contrastWithWhite(hex);
        assert.ok(ratio >= 4.5, `${hex} is ${ratio.toFixed(2)}:1 with white`);
      }
    });
  }
});
