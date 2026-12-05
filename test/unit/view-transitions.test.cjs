"use strict";

// haxtheweb/issues#3468: cross-document view transitions between HAX
// documents. One snippet (src/lib/viewTransitions.html) goes into every site
// shell through getSiteMetadata; the dashboard shell and the single-site
// config.php carry the same bytes, and haxcms-php keeps a byte-identical
// copy. These tests keep the copies in this repo from drifting.
//
// Constraints honored: CommonJS (.cjs), require(), NO optional chaining,
// node:test + node:assert/strict.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { viewTransitionsMarkup } = require("../../src/lib/viewTransitions.js");

const root = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

describe("view transitions markup", () => {
  const markup = viewTransitionsMarkup();

  test("is the snippet file, without its trailing newline", () => {
    assert.equal(
      markup,
      read("src/lib/viewTransitions.html").replace(/\n+$/, ""),
    );
  });

  test("opts in only without reduced motion, and has the inline script", () => {
    assert.match(
      markup,
      /@media \(prefers-reduced-motion: no-preference\) \{\s*@view-transition \{ navigation: auto; \}/,
    );
    assert.match(markup, /<script id="haxcms-view-transitions-script">/);
    // classic, not a module: pagereveal fires before modules run
    assert.doesNotMatch(markup, /type="module"/);
  });

  test("the dashboard shell carries the same bytes", () => {
    const shell = read("src/public/index.html");
    assert.equal(shell.split(markup).length - 1, 1);
    assert.ok(shell.indexOf(markup) < shell.indexOf("</head>"));
  });

  test("the single-site config.php carries the same bytes", () => {
    const config = read("src/boilerplate/site/config.php");
    const m = config.match(
      /<<<'HAXCMS_VIEW_TRANSITIONS'\n([\s\S]*?)\nHAXCMS_VIEW_TRANSITIONS;/,
    );
    assert.ok(m, "nowdoc present");
    assert.equal(m[1], markup);
    assert.match(config, /' \. self::viewTransitionsMarkup\(\) \. '/);
  });

  test("the script runs as a classic script and adds its three listeners", () => {
    const js = markup.match(
      /<script id="haxcms-view-transitions-script">([\s\S]*?)<\/script>/,
    )[1];
    const added = [];
    const sandbox = {
      addEventListener: (name) => added.push(name),
      document: { baseURI: "https://unit.example/" },
      URL,
    };
    vm.runInNewContext(js, sandbox);
    assert.deepEqual(added.sort(), ["pagereveal", "pageshow", "pageswap"]);
  });
});
