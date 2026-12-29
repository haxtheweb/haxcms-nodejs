"use strict";

// The managed head goes into the site shell with its script blocks exactly as
// they were built (haxtheweb/issues#3593): a title with a double quote must
// leave valid JSON-LD on the served page and on the static page.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  replaceManagedHeadMarkup,
  sanitizeManagedHeadMarkup,
} = require("../../src/lib/indexMarkup.js");

const SHELL =
  '<head><meta charset="utf-8"><title>old</title>\n<style>a{}</style></head>';

function jsonLdOf(html) {
  const found =
    /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(found, "the page has a JSON-LD block");
  return JSON.parse(found[1]);
}

test("JSON-LD with quotes and backslashes survives the managed head", () => {
  const data = {
    "@context": "https://schema.org",
    name: 'Rerun "quoted" & done',
    description: 'The "Old Reliable" roast \\ and a path C:\\beans',
  };
  const metadata =
    '<meta charset="utf-8">\n  <title>x</title>\n  <script type="application/ld+json">' +
    JSON.stringify(data).replace(/</g, "\\u003c") +
    "</script>";
  const html = replaceManagedHeadMarkup(SHELL, metadata, "");
  assert.deepEqual(jsonLdOf(html), data);
});

test("several script blocks each stay as written", () => {
  const first = '<script type="application/ld+json">{"a":"x\\"y"}</script>';
  const second = '<SCRIPT nonce="n">var s = "say \\"hi\\"";</SCRIPT >';
  const out = sanitizeManagedHeadMarkup(
    '<meta name=\\"one\\" content="1">' + first + "<link>" + second,
  );
  assert.equal(
    out,
    '<meta name="one" content="1">' + first + "<link>" + second,
  );
});

test('a stray \\" in the markup around scripts still becomes a plain quote', () => {
  assert.equal(
    sanitizeManagedHeadMarkup('<meta name=\\"robots\\" content=\\"none\\">'),
    '<meta name="robots" content="none">',
  );
  assert.equal(sanitizeManagedHeadMarkup(""), "");
  assert.equal(sanitizeManagedHeadMarkup(null), "");
});

test("the service worker script keeps its escapes too", () => {
  const worker =
    '<script>navigator.serviceWorker.register("sw.js?v=\\"1\\"")</script>';
  const html = replaceManagedHeadMarkup(
    SHELL,
    '<meta charset="utf-8">\n<title>x</title>',
    worker,
  );
  assert.ok(html.indexOf(worker) !== -1);
});
