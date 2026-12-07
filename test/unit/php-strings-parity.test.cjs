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
// Everything else is held to the exact output locutus gave, recorded once in
// test/fixtures/locutus-reference-vectors.json, so nothing stored or
// rendered changes.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fc = require("fast-check");

const { stripTags, decodeNamedEntity } = require("../../src/lib/phpStrings.js");
const phpVectors = require("../fixtures/php-strip-tags-vectors.json");
const locutus = require("../fixtures/locutus-reference-vectors.json");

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
  const entries = Object.entries(locutus.entities);
  assert.ok(entries.length > 100);
  for (const [entity, decoded] of entries) {
    assert.equal(decodeNamedEntity(entity), decoded, entity);
  }
  // ones it never knew stay encoded, as before
  assert.equal(decodeNamedEntity("&mdash;"), "&mdash;");
  assert.equal(decodeNamedEntity("&__proto__;"), "&__proto__;");
});

// usort: comparators exactly as written at the call sites
test("Array sort matches locutus usort for the outline order comparator", () => {
  // An order that is not a number (missing, "x") makes the comparator answer
  // NaN, and where such items land depends on the JavaScript engine (Node 26
  // sorts them differently from Node 22/24, with locutus or without), so the
  // recorded order is only compared where every order is a number.
  const numeric = locutus.orderSorts.filter(({ items }) =>
    items.every((item) => !Number.isNaN(Number(item.order))),
  );
  assert.ok(numeric.length >= 40);
  for (const { items, sortedIds } of numeric) {
    // JSONOutlineSchema orderTree / orderRecurse / orderRecurseIndexed
    const sorted = items.slice().sort((a, b) => a.order - b.order);
    assert.deepEqual(
      sorted.map((item) => item.id),
      sortedIds,
      JSON.stringify(items),
    );
  }
});

test("Array sort matches locutus usort for HAXCMS sort-by-key comparators", () => {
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
  assert.ok(locutus.keySorts.length >= 60);
  for (const { items, dir, byCreated, byTitle } of locutus.keySorts) {
    const ids = (comparator) =>
      items
        .slice()
        .sort(comparator)
        .map((item) => item.id);
    assert.deepEqual(ids(byNumber("created", dir)), byCreated);
    assert.deepEqual(ids(byString("title", dir)), byTitle);
  }
});

test("loose includes matches !array_search for placed-id lists", () => {
  assert.ok(locutus.searches.some((search) => search.found));
  assert.ok(locutus.searches.some((search) => !search.found));
  for (const { placed, needle, found } of locutus.searches) {
    // eslint-disable-next-line eqeqeq
    const native = placed.some((placedId) => placedId == needle);
    assert.equal(native, found, JSON.stringify({ placed, needle }));
  }
});

test("split / join / unshift match explode / implode / array_unshift for slugs", () => {
  for (const { ancestors, slug, joined } of locutus.slugs) {
    const pieces = [slug];
    for (const ancestor of ancestors) {
      pieces.unshift(String(ancestor).split("/").pop());
    }
    assert.equal(pieces.join("/"), joined);
  }
});

test("removing + / = - matches strtr for the service worker hash", () => {
  for (const { input, output } of locutus.hashes) {
    assert.equal(input.replace(/[+/=-]/g, ""), output);
  }
});
