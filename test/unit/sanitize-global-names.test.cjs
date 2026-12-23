"use strict";

// A browser exposes an element with an id or a name as window.<that value>
// when the page has no property of that name. Page content must never be
// able to stand in for a global the front end reads (the element loader's
// import base path, an "allow" flag), so the storage sanitizer drops an id
// or a name that is one of those globals (POLICY.clobberGlobals, generated
// by scripts/generate-sanitize-policy.cjs from the built front end).
// haxcms-php has the same rule (SanitizeContentGlobalNamesTest).

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { sanitizeHTMLForStorage } = require("../../src/lib/sanitizeContent.js");
const policy = require("../../src/lib/haxcmsSanitizePolicy.json");

test("the list holds the globals the element loader reads", () => {
  for (const name of [
    "WCGlobalBasePath",
    "WCAutoloadBasePath",
    "WCGlobalCDNPath",
    "WCGlobalRegistryFileName",
    "WCAutoloadRegistryFile",
    "WCAutoloadOptions",
    "WCAutoloadTarget",
    "__appCDN",
    "__appCDNBlockFallback",
    "__appCustomEnv",
    "appSettings",
    "HAXCMSContext",
    "MicroFrontendRegistryConfig",
  ]) {
    assert.ok(policy.clobberGlobals.includes(name), name);
  }
});

test("the list leaves ordinary anchor ids alone", () => {
  for (const name of policy.clobberGlobals) {
    assert.match(name, /^[A-Za-z_$][A-Za-z0-9_$]*$/);
    // never an all-lowercase word, the shape of a heading's anchor id
    assert.match(name, /[A-Z_$]/, name);
  }
  for (const name of ["top", "store", "audio", "name", "location", "intro"]) {
    assert.equal(policy.clobberGlobals.includes(name), false, name);
  }
});

test("an id that is a front-end global is dropped, on any element", () => {
  assert.equal(
    sanitizeHTMLForStorage(
      '<p>a</p><a id="WCGlobalBasePath" href="https://example.com/m/"></a>',
    ),
    '<p>a</p><a href="https://example.com/m/"></a>',
  );
  assert.equal(
    sanitizeHTMLForStorage('<h2 id="__appCDNBlockFallback">t</h2>'),
    "<h2>t</h2>",
  );
  assert.equal(
    sanitizeHTMLForStorage(
      '<video-player id="HAXHtmlBlockAllowScript"></video-player>',
    ),
    "<video-player></video-player>",
  );
});

test("a name that is a front-end global is dropped too", () => {
  assert.equal(
    sanitizeHTMLForStorage(
      '<a name="WCAutoloadBasePath" href="https://example.com/m/">x</a>',
    ),
    '<a href="https://example.com/m/">x</a>',
  );
  assert.equal(
    sanitizeHTMLForStorage('<img name="appSettings" src="files/a.png" alt="">'),
    '<img src="files/a.png" alt="">',
  );
});

test("every listed global is dropped as an id and as a name", () => {
  for (const name of policy.clobberGlobals) {
    assert.equal(
      sanitizeHTMLForStorage(`<a id="${name}" name="${name}">x</a>`),
      "<a>x</a>",
      name,
    );
  }
});

test("content inside a template is held to the same rule", () => {
  assert.equal(
    sanitizeHTMLForStorage(
      '<div><template><a id="WCGlobalBasePath">x</a></template></div>',
    ),
    "<div><template><a>x</a></template></div>",
  );
});

test("other ids and names are kept as written", () => {
  for (const html of [
    '<h2 id="top">t</h2>',
    '<h2 id="store">t</h2>',
    '<h2 id="wcglobalbasepath">t</h2>',
    '<h2 id="WCGlobalBasePath-2">t</h2>',
    '<h2 id="_Toc123456">t</h2>',
    '<a id="_ftnref1" href="#_ftn1">1</a>',
    '<a name="section-2">x</a>',
    '<p id="docs-internal-guid-1a2b">t</p>',
  ]) {
    assert.equal(sanitizeHTMLForStorage(html), html);
  }
});
