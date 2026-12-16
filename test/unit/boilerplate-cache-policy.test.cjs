"use strict";

// The site boilerplate is the source of truth for both backends: the ubiquity
// build copies it over haxcms-php's system/boilerplate. A PHP-served site reads
// its browser cache policy from the boilerplate .htaccess and index.php, so
// they must state the same policy haxcms-nodejs serves in code:
//  - build modules (build/...) are reused for 30 days, set outright on files
//    that exist (the magic script's build ID makes a browser refetch them
//    after a deploy, haxtheweb/issues#2961),
//  - the magic script (build.js, build-haxcms.js) is revalidated on every
//    use, also set outright so a server-wide Expires rule can't cache it,
//  - everything else is revalidated on every use,
//  - nothing gets a blanket lifetime (no mod_expires default),
//  - responses PHP answers keep their own Cache-Control (setifempty).
//
// Constraints honored: CommonJS (.cjs), require(), NO optional chaining,
// node:test + node:assert/strict.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const SITE = path.join(__dirname, "..", "..", "src", "boilerplate", "site");
const htaccess = fs.readFileSync(path.join(SITE, ".htaccess"), "utf8");
const indexPhp = fs.readFileSync(path.join(SITE, "index.php"), "utf8");

const RULE =
  /<If "([^"]*)">\s*Header set Cache-Control "public, max-age=2592000"\s*Header unset Expires\s*<\/If>\s*<ElseIf "([^"]*)">\s*Header set Cache-Control "public, max-age=0"\s*Header unset Expires\s*<\/ElseIf>\s*<Else>\s*Header setifempty Cache-Control "public, max-age=0"\s*<\/Else>/;
const FILE_EXISTS = "-f %{REQUEST_FILENAME}";

// an <If>/<ElseIf> expression as a JS matcher for request paths; the
// file-exists clause is checked separately (it needs a filesystem)
function matcher(expression) {
  const parts = expression.split("&&").map(function (part) {
    return part.trim();
  });
  assert.equal(parts[parts.length - 1], FILE_EXISTS, expression);
  const uriParts = parts.slice(0, -1).map(function (part) {
    const m = part.trim().match(/^%\{REQUEST_URI\} (=~|!~) m#(.*)#$/);
    assert.ok(m, "condition is a REQUEST_URI match: " + part);
    return { negate: m[1] === "!~", regex: new RegExp(m[2]) };
  });
  return function (uri) {
    return uriParts.every(function (part) {
      return part.regex.test(uri) !== part.negate;
    });
  };
}

describe("site boilerplate browser cache policy", () => {
  test(".htaccess sets no blanket lifetime", () => {
    assert.equal(htaccess.includes("ExpiresDefault"), false);
    assert.equal(htaccess.includes("ExpiresActive On"), false);
  });

  test("only build modules are reused for 30 days", () => {
    const rule = htaccess.match(RULE);
    assert.ok(rule, "the 30-day / magic script / revalidate rules are present");
    const longLived = matcher(rule[1]);
    const reused = [
      "/build/es6/node_modules/@haxtheweb/haxcms-elements/lib/core/haxcms-site-builder.js",
      "/sites/demo/build/es6/node_modules/lit/index.js",
    ];
    const revalidated = [
      "/site.json",
      "/sites/demo/site.json",
      "/sites/demo/pages/abc/index.html",
      "/sites/demo/files/build/photo.jpg",
      "/sites/demo/custom/build/custom.es6.js",
      "/sites/demo/build.js",
      "/wc-registry.json",
      "/build/es6/wc-registry.json",
      "/build/es6/wc-registry-graph.json",
    ];
    for (let i = 0; i < reused.length; i++) {
      assert.equal(longLived(reused[i]), true, reused[i]);
    }
    for (let i = 0; i < revalidated.length; i++) {
      assert.equal(longLived(revalidated[i]), false, revalidated[i]);
    }
  });

  test("the magic script is revalidated, set outright", () => {
    const magic = matcher(htaccess.match(RULE)[2]);
    [
      "/build.js",
      "/sites/demo/build.js",
      "/sites/demo/build-haxcms.js",
    ].forEach(function (uri) {
      assert.equal(magic(uri), true, uri);
    });
    [
      "/build/es6/node_modules/@haxtheweb/x/x.js",
      "/sites/demo/rebuild.js",
      "/sites/demo/custom/build.json",
    ].forEach(function (uri) {
      assert.equal(magic(uri), false, uri);
    });
  });

  test("index.php sends the uncached page headers when HAXCMS is loaded", () => {
    assert.match(
      indexPhp,
      /HAXCMS::sendUncachedResponseHeaders\(HAXCMS::requestCarriesCredentials\(\)\)/,
    );
  });
});
