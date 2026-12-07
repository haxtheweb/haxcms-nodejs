"use strict";

// Site settings are stored the same way by both backends. The helpers in
// src/lib/sanitizeContent.js and their same-named twins in haxcms-php
// SanitizeContent read the same vectors (test/fixtures/
// settings-value-vectors.json, a copy of which haxcms-php tests). When a php
// binary is on the PATH, generated values are also compared live against
// PHP's own filters.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fc = require("fast-check");

const {
  sanitizeSettingText,
  sanitizeURLChars,
  sanitizeEmailChars,
  settingBoolean,
} = require("../../src/lib/sanitizeContent.js");
const vectors = require("../fixtures/settings-value-vectors.json");

const RUNS = Number(process.env.HAX_PARITY_RUNS || 3000);

test("settings helpers match the shared vectors", () => {
  assert.ok(vectors.cases.length >= 250);
  for (const { input, text, url, email, boolean } of vectors.cases) {
    const label = JSON.stringify(input);
    assert.equal(sanitizeSettingText(input), text, `text ${label}`);
    assert.equal(sanitizeURLChars(input), url, `url ${label}`);
    assert.equal(sanitizeEmailChars(input), email, `email ${label}`);
    assert.equal(settingBoolean(input), boolean, `boolean ${label}`);
  }
});

test("setting text keeps letters, keeps spaces and never encodes twice", () => {
  assert.equal(sanitizeSettingText("José"), "José");
  assert.equal(sanitizeSettingText("Café & crème"), "Café &amp; crème");
  const once = sanitizeSettingText(`Tom & "Jerry's" <b>`);
  assert.equal(once, "Tom &amp; &quot;Jerry&#039;s&quot; &lt;b&gt;");
  assert.equal(sanitizeSettingText(once), once);
  assert.equal(sanitizeSettingText("  spaced  "), "  spaced  ");
  assert.equal(sanitizeSettingText(2), "2");
  assert.equal(sanitizeSettingText(true), "1");
  assert.equal(sanitizeSettingText(null), "");
  assert.equal(sanitizeSettingText(["a"]), "");
});

test("setting URLs keep their query string", () => {
  assert.equal(
    sanitizeURLChars("https://example.com/?a=1&b=2"),
    "https://example.com/?a=1&b=2",
  );
  assert.equal(
    sanitizeEmailChars("user name@example.com/"),
    "username@example.com",
  );
});

// php on the PATH: compare generated values against PHP itself
const php = spawnSync("php", ["-r", "echo PHP_MAJOR_VERSION;"], {
  encoding: "utf8",
});
const hasPhp = php.status === 0 && Number(php.stdout) >= 8;
const PHP_REFERENCE = `
function ss($v){ if(is_string($v))return $v; if(is_int($v)||is_float($v)) return (string)$v; if(is_bool($v)) return $v?"1":""; return ""; }
$out=[];
foreach (json_decode(stream_get_contents(STDIN), true) as $v) {
  $t = htmlspecialchars(ss($v), ENT_QUOTES|ENT_SUBSTITUTE, "UTF-8", true);
  $t = preg_replace('/&amp;(?=[a-zA-Z][a-zA-Z0-9]*;|#[0-9]+;|#[xX][0-9a-fA-F]+;)/', '&', $t);
  $out[] = [$t, filter_var(ss($v), FILTER_SANITIZE_URL), filter_var(ss($v), FILTER_SANITIZE_EMAIL), filter_var($v, FILTER_VALIDATE_BOOLEAN)];
}
echo json_encode($out);`;

test(
  "settings helpers match the local php binary",
  { skip: hasPhp ? false : "php 8+ not on PATH" },
  () => {
    const pieces = fc.constantFrom(
      "&",
      "&amp;",
      "&lt;",
      "&#39;",
      "&#x27;",
      "&#;",
      "&foo;",
      "&1a;",
      "<",
      ">",
      '"',
      "'",
      " ",
      "\t",
      "\n",
      "\v",
      "\f",
      " ",
      "é",
      "😀",
      "true",
      " Yes ",
      "on",
      "0",
      "?a=1&b=2",
      "@",
      "/",
      "[",
      "`",
      "%20",
      "#",
    );
    const value = fc.oneof(
      {
        weight: 6,
        arbitrary: fc
          .array(fc.oneof(pieces, fc.string({ maxLength: 3 })), {
            maxLength: 10,
          })
          .map((p) => p.join("")),
      },
      fc.string({ unit: "grapheme", maxLength: 16 }),
      fc.integer({ min: -1000, max: 1000 }),
      fc.constantFrom(0.5, 1.5, -2.25),
      fc.boolean(),
      fc.constant(null),
      fc.array(fc.string({ maxLength: 2 }), { maxLength: 2 }),
    );
    const inputs = fc.sample(value, {
      numRuns: RUNS,
      seed: Number(process.env.HAX_PARITY_SEED || 1),
    });
    const result = spawnSync("php", ["-r", PHP_REFERENCE], {
      input: JSON.stringify(inputs),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const expected = JSON.parse(result.stdout);
    inputs.forEach((input, i) => {
      const label = JSON.stringify(input);
      assert.equal(sanitizeSettingText(input), expected[i][0], `text ${label}`);
      assert.equal(sanitizeURLChars(input), expected[i][1], `url ${label}`);
      assert.equal(sanitizeEmailChars(input), expected[i][2], `email ${label}`);
      assert.equal(settingBoolean(input), expected[i][3], `boolean ${label}`);
    });
  },
);
