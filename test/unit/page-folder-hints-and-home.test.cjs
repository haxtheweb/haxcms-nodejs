"use strict";

// Two rules the site root and nested pages depend on (found building a
// restaurant site with the CLI for haxtheweb/issues#2599):
// - the home page (/) is the page the front end's router shows there:
//   homePageId when it is set and published, else the first page in outline
//   order; site.json's first entry can be a child page
// - a page below the site root points its "./" preload hints at the root:
//   the preload scanner fetches them before the script-written <base> exists
// haxcms-php tests the same home page cases (OutlineUpkeepHomePageTest.php);
// it writes a real <base> into the page on the server, so its hints already
// resolve from the site root.

const test = require("node:test");
const assert = require("node:assert/strict");
const { homePageItem } = require("../../src/lib/outlineUpkeep.js");
const {
  upToSiteRoot,
  rootPageHints,
} = require("../../src/lib/pageFolderHints.js");

function page(id, order, parent = null, metadata = {}) {
  return { id, title: id, slug: id, order, parent, metadata };
}

test("home is the first top-level page in outline order, not site.json's first entry", () => {
  const manifest = {
    metadata: { site: {} },
    items: [
      page("specials", 0, "menu"),
      page("menu", 1),
      page("home", 0),
      page("visit", 2),
    ],
  };
  assert.equal(homePageItem(manifest).id, "home");
});

test("a published homePageId wins; an unpublished or missing one falls back", () => {
  const items = [
    page("home", 0),
    page("menu", 1),
    page("draft", 2, null, { published: false }),
  ];
  assert.equal(
    homePageItem({ metadata: { site: { homePageId: "menu" } }, items }).id,
    "menu",
  );
  assert.equal(
    homePageItem({ metadata: { site: { homePageId: "draft" } }, items }).id,
    "home",
  );
  assert.equal(
    homePageItem({ metadata: { site: { homePageId: "gone" } }, items }).id,
    "home",
  );
});

test("sibling ties keep array order; no top-level page keeps the first entry; empty is null", () => {
  assert.equal(
    homePageItem({ metadata: {}, items: [page("b", 0), page("a", 0)] }).id,
    "b",
  );
  assert.equal(
    homePageItem({ metadata: {}, items: [page("orphan", 0, "missing")] }).id,
    "orphan",
  );
  assert.equal(homePageItem({ metadata: {}, items: [] }), null);
  assert.equal(homePageItem(null), null);
});

test("upToSiteRoot counts the folders between a page's address and the root", () => {
  assert.equal(upToSiteRoot(""), "");
  assert.equal(upToSiteRoot("/"), "");
  assert.equal(upToSiteRoot("/visit"), "");
  assert.equal(upToSiteRoot("/menu/specials"), "../");
  assert.equal(upToSiteRoot("/menu/specials/"), "../../");
  assert.equal(upToSiteRoot("/menu/specials?x=1"), "../");
  // static output files
  assert.equal(upToSiteRoot("index.html"), "");
  assert.equal(upToSiteRoot("menu/specials.html"), "../");
  assert.equal(upToSiteRoot("menu/specials/index.html"), "../../");
});

test("rootPageHints moves only ./ preload and modulepreload hints", () => {
  const head = [
    '<link rel="preload" href="./build.js" as="script" />',
    '<link rel="modulepreload" href="./build/es6/x.js" crossorigin="anonymous" />',
    "<link rel='preload' href='./wc-registry.json' as='fetch' />",
    '<link rel="preload" href="https://cdn.hax.cloud/cdn/wc-registry.json" as="fetch" />',
    '<link rel="preload" href="../already.js" as="script" />',
    '<link rel="stylesheet" href="./styles.css" />',
    '<link rel="llms" href="llms.txt" />',
    '<script src="./build.js"></script>',
    '<a href="./pages/x">x</a>',
  ].join("\n");
  const out = rootPageHints(head, "../../").split("\n");
  assert.equal(
    out[0],
    '<link rel="preload" href="../../build.js" as="script" />',
  );
  assert.equal(
    out[1],
    '<link rel="modulepreload" href="../../build/es6/x.js" crossorigin="anonymous" />',
  );
  assert.equal(
    out[2],
    "<link rel='preload' href='../../wc-registry.json' as='fetch' />",
  );
  // absolute, already relative, non-hint and non-link markup are left alone
  for (let i = 3; i < out.length; i++) {
    assert.equal(out[i], head.split("\n")[i]);
  }
  assert.equal(rootPageHints(head, ""), head);
});
