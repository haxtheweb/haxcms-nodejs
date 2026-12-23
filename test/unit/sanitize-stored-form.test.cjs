"use strict";

// Stored HTML has < and > in attribute values escaped, whichever parse5 is
// installed, and never turns escaped text into markup.
// haxcms-php stores the same bytes (test/fixtures/sanitize-vectors.json).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sanitizeHTMLForStorage } = require("../../src/lib/sanitizeContent.js");

test("attribute values store < and > escaped", () => {
  const html = '<p title="a <b> & c">x</p><p title="&amp;lt;">y</p>';
  assert.equal(
    sanitizeHTMLForStorage(html),
    '<p title="a &lt;b&gt; &amp; c">x</p><p title="&amp;lt;">y</p>',
  );
});

test("escaped text that looks like an attribute stays escaped", () => {
  for (const html of [
    '<p>a="&lt;img src=x onerror=alert(1)&gt;"</p>',
    '<p title="&lt;">a</p>="&lt;b&gt;"',
    '<!-- it\'s "fine --><p>"&lt;b&gt;"</p>',
  ]) {
    assert.equal(sanitizeHTMLForStorage(html), html);
  }
});

test("saving twice changes nothing", () => {
  const once = sanitizeHTMLForStorage(
    '<code-sample><template><a title="<i>">x</a></template></code-sample><p title="1 > 0">&lt;b&gt;</p>',
  );
  assert.equal(sanitizeHTMLForStorage(once), once);
});
