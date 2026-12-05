"use strict";

// haxcms-nodejs no longer ships locutus. Every place it was used now calls
// src/lib/phpStrings.js or a native Array/String method:
//   strip_tags          -> stripTags            (page/site metadata, saves)
//   html_entity_decode  -> decodeNamedEntity    (sanitizePageMetadata)
//   usort               -> Array.prototype.sort (outline order, sort by key)
//   array_search        -> Array.prototype.some with == (outline walks)
//   explode / implode / array_unshift / strtr -> split / join / unshift / replace
//
// stripTags is held to PHP itself: vectors recorded from PHP 8.3 strip_tags,
// plus a live comparison when a php binary is on the PATH. locutus'
// strip_tags was a regex approximation that kept "<!--", "<?php" and
// "<!DOCTYPE" when they were not closed, and cut tags at a ">" inside a
// quoted attribute, so it did not match haxcms-php.
//
// Everything else is held to the exact output locutus gave (locutus stays a
// devDependency only for this), so nothing stored or rendered changes.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fc = require("fast-check");

const { stripTags, decodeNamedEntity } = require("../../src/lib/phpStrings.js");
const phpVectors = require("../fixtures/php-strip-tags-vectors.json");
const {
  html_entity_decode,
} = require("locutus/php/strings/html_entity_decode");
const {
  get_html_translation_table,
} = require("locutus/php/strings/get_html_translation_table");
const { usort } = require("locutus/php/array/usort");
const { array_search } = require("locutus/php/array/array_search");
const { explode } = require("locutus/php/strings/explode");
const { implode } = require("locutus/php/strings/implode");
const { strtr } = require("locutus/php/strings/strtr");

const RUNS = Number(process.env.HAX_PARITY_RUNS || 3000);

// strings made of the pieces tag stripping cares about, so random input
// actually hits tags, comments, PHP tags, nesting and stray brackets
const markupPieces = fc.constantFrom(
  "<",
  ">",
  "</",
  "/>",
  "<b>",
  "</b>",
  "<script>",
  "</script>",
  "<img src=x onerror=alert(1)>",
  "<a href='x'>",
  "<!--",
  "-->",
  "<?php",
  "<?",
  "?>",
  "<<",
  "1 < 5",
  "a",
  " ",
  "\n",
  "&amp;",
  "é",
  "😀",
  '<B CLASS="x">',
  "<p",
  "<0>",
  "<-x>",
);
const markupString = fc
  .array(fc.oneof(markupPieces, fc.string({ maxLength: 4 })), {
    maxLength: 24,
  })
  .map((parts) => parts.join(""));

test("stripTags matches PHP 8.3 strip_tags on the recorded vectors", () => {
  assert.ok(phpVectors.cases.length >= 800);
  for (const { input, expected } of phpVectors.cases) {
    assert.equal(stripTags(input), expected, JSON.stringify(input));
  }
});

// php on the PATH (CI images and most dev machines with haxcms-php): compare
// thousands of generated strings against the real strip_tags
const php = spawnSync("php", ["-r", "echo PHP_MAJOR_VERSION;"], {
  encoding: "utf8",
});
const hasPhp = php.status === 0 && Number(php.stdout) >= 8;
test(
  "stripTags matches the local php binary's strip_tags",
  { skip: hasPhp ? false : "php 8+ not on PATH" },
  () => {
    const inputs = fc.sample(
      fc.oneof(markupString, fc.string({ unit: "grapheme", maxLength: 40 })),
      {
        numRuns: RUNS,
        seed: Number(process.env.HAX_PARITY_SEED || 1),
      },
    );
    const result = spawnSync(
      "php",
      [
        "-r",
        'echo json_encode(array_map("strip_tags", json_decode(stream_get_contents(STDIN))));',
      ],
      {
        input: JSON.stringify(inputs),
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const expected = JSON.parse(result.stdout);
    inputs.forEach((input, i) => {
      assert.equal(stripTags(input), expected[i], JSON.stringify(input));
    });
  },
);

test("stripTags casts non-string request values as before", () => {
  const cases = [
    [null, ""],
    [undefined, ""],
    [true, "1"],
    [false, ""],
    [0, "0"],
    [1.5, "1.5"],
    [NaN, "NAN"],
    [Infinity, "INF"],
    [-Infinity, "-INF"],
    [[], "Array"],
    [["<b>x</b>"], "Array"],
    [{}, "Object"],
  ];
  for (const [value, expected] of cases) {
    assert.equal(stripTags(value), expected, String(value));
  }
});

test("stripTags: PHP examples, including where locutus differed", () => {
  assert.equal(
    stripTags("<p>Kevin</p> <br /><b>van</b> <i>Zonneveld</i>"),
    "Kevin van Zonneveld",
  );
  assert.equal(stripTags("1 < 5 5 > 1"), "1 < 5 5 > 1");
  assert.equal(stripTags("1 <br/> 1"), "1  1");
  assert.equal(stripTags("a<!-- c -->b<?php echo 1; ?>c"), "abc");
  assert.equal(stripTags("ends with <"), "ends with ");
  // locutus kept these; PHP (and now stripTags) drop them
  assert.equal(stripTags("Title <!-- unclosed"), "Title ");
  assert.equal(stripTags("Title <?php echo 1;"), "Title ");
  assert.equal(stripTags("<!DOCTYPE html>Title"), "Title");
  assert.equal(stripTags('<a title="x > y">link</a>'), "link");
  assert.equal(stripTags("x<b>\0y"), "xy");
});

test("decodeNamedEntity matches locutus html_entity_decode for every entity", () => {
  const table = get_html_translation_table("HTML_ENTITIES");
  const entities = Object.values(table);
  assert.equal(entities.length, 100);
  for (const entity of entities) {
    assert.equal(decodeNamedEntity(entity), html_entity_decode(entity), entity);
  }
  // ones it never knew stay encoded, as before
  for (const entity of [
    "&apos;",
    "&mdash;",
    "&hellip;",
    "&AMP;",
    "&Amp;",
    "&nosuch;",
    "&constructor;",
    "&__proto__;",
    "&hasOwnProperty;",
  ]) {
    assert.equal(decodeNamedEntity(entity), html_entity_decode(entity), entity);
    assert.equal(decodeNamedEntity(entity), entity);
  }
});

// usort: comparators exactly as written at the call sites
const orderValue = fc.oneof(
  fc.integer({ min: -3, max: 6 }),
  fc.constantFrom("0", "1", "2", "10", "", "x", null, undefined, NaN, 1.5),
);
const outlineItems = fc.array(
  fc.record({ id: fc.string({ maxLength: 3 }), order: orderValue }),
  { maxLength: 30 },
);
const comparators = {
  // JSONOutlineSchema orderTree / orderRecurse / orderRecurseIndexed
  numeric: (a, b) => a.order - b.order,
  // HAXCMS treeToNodes (a boolean comparator, kept as it was)
  boolean: (a, b) => a.order > b.order,
};

for (const [name, comparator] of Object.entries(comparators)) {
  test(`Array sort matches locutus usort with the ${name} comparator`, () => {
    fc.assert(
      fc.property(outlineItems, (items) => {
        const viaLocutus = items.slice();
        usort(viaLocutus, comparator);
        const native = items.slice();
        native.sort(comparator);
        assert.equal(native.length, viaLocutus.length);
        native.forEach((item, i) => assert.equal(item, viaLocutus[i]));
      }),
      { numRuns: RUNS },
    );
  });
}

test("Array sort matches locutus usort for HAXCMS sort-by-key comparators", () => {
  const meta = fc.oneof(
    fc.constant(undefined),
    fc.constant(null),
    fc.constant("text"),
    fc.record({
      created: fc.oneof(fc.integer(), fc.constantFrom("12", "x", null)),
    }),
  );
  const items = fc.array(
    fc.record({
      title: fc.oneof(fc.string({ maxLength: 3 }), fc.constant(null)),
      metadata: meta,
    }),
    { maxLength: 30 },
  );
  // the comparators from HAXCMSSite sortItems, both directions
  const byNumber = (key, dir) => (a, b) => {
    const aMeta =
      a.metadata && typeof a.metadata === "object" ? a.metadata : {};
    const bMeta =
      b.metadata && typeof b.metadata === "object" ? b.metadata : {};
    let aValue = Number(aMeta[key]);
    let bValue = Number(bMeta[key]);
    if (isNaN(aValue)) aValue = 0;
    if (isNaN(bValue)) bValue = 0;
    if (aValue === bValue) return 0;
    if (dir == "DESC") return aValue > bValue ? -1 : 1;
    return aValue < bValue ? -1 : 1;
  };
  const byString = (key, dir) => (a, b) => {
    const aValue = a[key] == null ? "" : String(a[key]);
    const bValue = b[key] == null ? "" : String(b[key]);
    if (aValue === bValue) return 0;
    if (dir == "DESC") return aValue > bValue ? -1 : 1;
    return aValue < bValue ? -1 : 1;
  };
  fc.assert(
    fc.property(items, fc.constantFrom("ASC", "DESC"), (list, dir) => {
      for (const comparator of [
        byNumber("created", dir),
        byString("title", dir),
      ]) {
        const viaLocutus = list.slice();
        usort(viaLocutus, comparator);
        const native = list.slice();
        native.sort(comparator);
        native.forEach((item, i) => assert.equal(item, viaLocutus[i]));
      }
    }),
    { numRuns: RUNS },
  );
});

test("loose includes matches !array_search for placed-id lists", () => {
  const id = fc.oneof(
    fc.string({ maxLength: 2 }),
    fc.integer({ min: 0, max: 3 }),
    fc.constantFrom("0", "1", "", null, undefined, true, false),
  );
  fc.assert(
    fc.property(fc.array(id, { maxLength: 8 }), id, (placed, needle) => {
      // eslint-disable-next-line eqeqeq
      const native = placed.some((placedId) => placedId == needle);
      assert.equal(!native, !array_search(needle, placed));
    }),
    { numRuns: RUNS },
  );
});

test("split / join / unshift match explode / implode / array_unshift for slugs", () => {
  fc.assert(
    fc.property(
      fc.array(fc.string({ maxLength: 12 }), { minLength: 1, maxLength: 6 }),
      fc.string({ maxLength: 12 }),
      (ancestorSlugs, slug) => {
        const viaLocutus = [slug];
        const native = [slug];
        for (const ancestor of ancestorSlugs) {
          viaLocutus.unshift(explode("/", ancestor).pop());
          native.unshift(String(ancestor).split("/").pop());
        }
        assert.equal(native.join("/"), implode("/", viaLocutus));
      },
    ),
    { numRuns: RUNS },
  );
  fc.assert(
    fc.property(fc.string({ maxLength: 24 }), (path) => {
      assert.deepEqual(path.split("-"), explode("-", path));
    }),
    { numRuns: RUNS },
  );
});

test("removing + / = - matches strtr for the service worker hash", () => {
  const pairs = { "+": "", "/": "", "=": "", "-": "" };
  fc.assert(
    fc.property(
      fc.oneof(
        fc.base64String({ maxLength: 64 }),
        fc.string({ maxLength: 64 }),
      ),
      (hash) => {
        assert.equal(hash.replace(/[+/=-]/g, ""), strtr(hash, pairs));
      },
    ),
    { numRuns: RUNS },
  );
});
