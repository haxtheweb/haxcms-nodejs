"use strict";

// Frames in server-rendered page HTML wait for consent (src/lib/consentFrames.js).
// test/fixtures/consent-frames-vectors.json is shared with haxcms-php
// (ConsentFramesTest.php), so both backends write the same HTML.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { holdBackFrames } = require("../../src/lib/consentFrames.js");
const { replaceSiteBuilderContent } = require("../../src/lib/indexMarkup.js");

const VECTORS = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "..", "fixtures", "consent-frames-vectors.json"),
    "utf8",
  ),
);

for (const vector of VECTORS) {
  test("holdBackFrames: " + vector.name, () => {
    assert.equal(holdBackFrames(vector.input), vector.output);
  });
}

test("no <iframe> on the page leaves the HTML exactly as it was", () => {
  const html = "<p>a</p><iframe-loader></iframe-loader>";
  assert.equal(holdBackFrames(html), html);
  assert.equal(holdBackFrames(""), "");
  assert.equal(holdBackFrames(null), "");
});

test("no frame in any vector output loads another site before consent", () => {
  for (const vector of VECTORS) {
    const out = vector.output;
    // outside text elements, every iframe src left is a plain relative path
    const outside = out
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<(template|script|style|textarea)[\s\S]*<\/\1>/gi, "");
    const srcs =
      outside.match(
        /<iframe(?=[\s>])[^>]*\ssrc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi,
      ) || [];
    for (const tag of srcs) {
      const value = /\ssrc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i
        .exec(tag)[1]
        .replace(/^["']|["']$/g, "");
      assert.ok(
        value.indexOf("//") !== 0 && !/[:&\\]/.test(value),
        vector.name + ": " + value,
      );
    }
    assert.equal(/\ssrcdoc\s*=/i.test(outside), false, vector.name);
  }
});

test("page HTML written into the shell holds its frames", () => {
  const shell =
    '<html><body><haxcms-site-builder id="site"></haxcms-site-builder></body></html>';
  const html = replaceSiteBuilderContent(
    shell,
    '<p>Watch</p><iframe src="https://www.youtube.com/embed/x" title="v"></iframe>',
  );
  assert.ok(
    html.indexOf(
      '<iframe data-hax-consent-src="https://www.youtube.com/embed/x" title="v"></iframe>',
    ) !== -1,
  );
  assert.equal(html.indexOf(' src="https://www.youtube.com'), -1);
});
