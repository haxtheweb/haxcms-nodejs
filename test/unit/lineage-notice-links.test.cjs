"use strict";

// The attribution notice is built from the lineage file on disk and stamped
// into every page, so its links are checked again when it is built: an
// http(s) address is a link, anything else is shown as its text. Mirrored in
// haxcms-php tests/Unit/LineageNoticeLinksTest.php; the same cases, the same
// ids.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const lineage = require("../../src/lib/lineage.js");

const entry = (over) => ({
  title: "Biology 2e",
  source: "https://openstax.org/details/books/biology-2e",
  author: { name: "OpenStax", url: "https://openstax.org" },
  license: {
    id: "CC-BY-4.0",
    url: "https://creativecommons.org/licenses/by/4.0/",
  },
  modified: true,
  ...over,
});

test("LNL-01 http(s) addresses are links, as before", () => {
  assert.equal(
    lineage.notice([entry()]),
    '<aside class="haxcms-attribution" data-haxcms-attribution aria-label="Attribution">' +
      "<p>This site is a remix of:</p><ul>" +
      '<li><a href="https://openstax.org/details/books/biology-2e">Biology 2e</a> by ' +
      '<a href="https://openstax.org">OpenStax</a>, ' +
      '<a href="https://creativecommons.org/licenses/by/4.0/" rel="license">CC-BY-4.0</a>, changed</li>' +
      "</ul></aside>",
  );
});

test("LNL-02 a source that is not http(s) is shown as text", () => {
  const html = lineage.notice([entry({ source: "javascript:alert(1)" })]);
  assert.equal(html.includes("javascript:"), false);
  assert.equal(html.includes("<li>Biology 2e by "), true);
});

test("LNL-03 an author address that is not http(s) is shown as text", () => {
  const html = lineage.notice([
    entry({ author: { name: "OpenStax", url: "javascript:alert(1)" } }),
  ]);
  assert.equal(html.includes("javascript:"), false);
  assert.equal(html.includes(" by OpenStax, "), true);
});

test("LNL-04 a license address that is not http(s) is shown as text", () => {
  const html = lineage.notice([
    entry({ license: { id: "CC-BY-4.0", url: "data:text/html,x" } }),
  ]);
  assert.equal(html.includes("data:"), false);
  assert.equal(html.includes(", CC-BY-4.0, changed</li>"), true);
});

test("LNL-05 an entry that is not an object does not break the notice", () => {
  const html = lineage.notice([null, entry()]);
  assert.equal(
    html.includes('<a href="https://openstax.org">OpenStax</a>'),
    true,
  );
});
