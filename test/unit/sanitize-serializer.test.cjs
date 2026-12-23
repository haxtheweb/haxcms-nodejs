"use strict";

// The storage sanitizer writes its own HTML (sanitizeContent.js
// serializeNode), so what is stored does not depend on the parse5 version an
// install resolves: < and > in an attribute value are always stored escaped.
// haxcms-php has the same rules (SanitizeContentPolicyTest).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");

const { sanitizeHTMLForStorage } = require("../../src/lib/sanitizeContent.js");

// what a browser's getAttribute gives back
function attributeOf(html, selector, name) {
  const dom = new JSDOM(html);
  const value = dom.window.document.querySelector(selector).getAttribute(name);
  dom.window.close();
  return value;
}

test("< and > in an attribute are stored escaped", () => {
  assert.equal(
    sanitizeHTMLForStorage('<p title="a & b &quot;q&quot; <x> &nbsp;">1</p>'),
    '<p title="a &amp; b &quot;q&quot; &lt;x&gt; &nbsp;">1</p>',
  );
});

test("content saved before this rule keeps its values, and settles in one save", () => {
  const before =
    '<stop-note message="<b>Stop</b> if a > b"></stop-note><p title="x<y">t</p>';
  const once = sanitizeHTMLForStorage(before);
  assert.equal(sanitizeHTMLForStorage(once), once);
  assert.equal(
    attributeOf(once, "stop-note", "message"),
    attributeOf(before, "stop-note", "message"),
  );
  assert.equal(attributeOf(once, "p", "title"), "x<y");
});

test("markup in a code sample's template is stored as text, attributes too", () => {
  assert.equal(
    sanitizeHTMLForStorage(
      '<code-sample><template><p title="a<b">x</p></template></code-sample>',
    ),
    '<code-sample><template>&lt;p title="a&amp;lt;b"&gt;x&lt;/p&gt;</template></code-sample>',
  );
});

test("void elements, comments and nested templates serialize as HTML", () => {
  const html =
    '<!-- note --><p>a<br>b<img src="files/a.png" alt=""></p><template><p title="1&lt;2">t</p></template>';
  assert.equal(sanitizeHTMLForStorage(html), html);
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
