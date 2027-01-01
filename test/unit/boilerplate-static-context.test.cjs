"use strict";

// index.html serves the live site, where HAXcms asks the backend for its
// connection settings ("php" context: the request a live site answers).
// ghpages.html is the static copy (the HAX CLI swaps it in as index.html
// for surge / netlify / vercel, and it is what GitHub Pages publishing
// uses), where no backend exists: it says "published", so HAXcms neither
// asks for one (a request that can only 404) nor loads the editor.
// haxcms-php keeps the same rule (BoilerplateStaticContextTest.php).
//
// Constraints honored: CommonJS (.cjs), require(), NO optional chaining,
// node:test + node:assert/strict.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const SITE = path.join(__dirname, "..", "..", "src", "boilerplate", "site");

function contexts(file) {
  const html = fs.readFileSync(path.join(SITE, file), "utf8");
  const found = [];
  const re = /globalThis\.HAXCMSContext\s*=\s*"([^"]*)"/g;
  let m = re.exec(html);
  while (m) {
    found.push(m[1]);
    m = re.exec(html);
  }
  return found;
}

test("the live page asks the backend: index.html is php", () => {
  assert.deepEqual(contexts("index.html"), ["php"]);
});

test("the static copy never asks for a backend: ghpages.html is published", () => {
  assert.deepEqual(contexts("ghpages.html"), ["published"]);
});

// index.php is the live page the PHP backend renders (this boilerplate is
// mirrored into haxcms-php by ubiquity). It prints the context
// HAXCMS::getFrontEndContext() gives, "php" unless a deployment marks a
// host that can never edit (a HAXiam open or vanity host) as "published",
// and falls back to "php" when that method is missing.
test("index.php prints the PHP backend's front-end context", () => {
  const php = fs.readFileSync(path.join(SITE, "index.php"), "utf8");
  assert.ok(!php.includes('HAXCMSContext="php"'), "no hard-coded context");
  assert.ok(php.includes("->getFrontEndContext()"), "asks HAXCMS");
  assert.ok(php.includes(": 'php');?>"), "falls back to php");
});

// index.php is only ever rendered by a live PHP backend, so it always says
// the site API is there. A "published" context from a host where nobody
// edits must still read region records from the API, never from
// _config files a live server does not serve.
test("index.php always tells the front end a site API is there", () => {
  const php = fs.readFileSync(path.join(SITE, "index.php"), "utf8");
  assert.equal((php.match(/globalThis\.HAXCMSSiteApi=true;/g) || []).length, 1);
});

// this folder is the master of haxcms-php's copy: a release copies it over, so
// what is only changed there is lost
test("index.php says where people sign in, when that is somewhere else", () => {
  const source = fs.readFileSync(path.join(SITE, "index.php"), "utf8");
  assert.match(source, /getSiteSignInUrl\(basename\(__DIR__\)\)/);
  assert.match(
    source,
    /globalThis\.HAXCMSSignIn=' \. json_encode\(\$haxSignIn, JSON_HEX_TAG/,
  );
});

test("the static copies never claim a site API", () => {
  for (const file of ["index.html", "ghpages.html"]) {
    const html = fs.readFileSync(path.join(SITE, file), "utf8");
    assert.ok(!html.includes("HAXCMSSiteApi"), file);
  }
});
