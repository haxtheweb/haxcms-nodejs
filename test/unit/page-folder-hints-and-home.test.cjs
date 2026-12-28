"use strict";

// Two rules the site root and nested pages depend on (found building a
// restaurant site with the CLI for haxtheweb/issues#2599):
// - the home page (/) is the page the front end's router shows there:
//   homePageId when it is set and published, else the first page in outline
//   order; site.json's first entry can be a child page
// - a page below the site root writes its "./" preload hints by script after
//   the script-written <base>: the preload scanner would fetch them against
//   the page's folder, and no fixed relative href works for both the scanner
//   and the parser once the site sits in a folder (/repo/, /sites/<name>/)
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

test("rootPageHints writes a nested page's ./ hints by script after the <base>", () => {
  const head = [
    "<script>document.write(\"<base href='/repo/' />\");</script>",
    '<link rel="preload" href="./build.js" as="script" />',
    '<link rel="modulepreload" href="./build/es6/x.js" crossorigin="anonymous" />',
    "<link rel='preload' href='./wc-registry.json' as='fetch' />",
    '<link rel="preload" href="https://cdn.hax.cloud/cdn/wc-registry.json" as="fetch" />',
    '<link rel="preload" href="../already.js" as="script" />',
    '<link rel="preload" data-haxcms-cdn-href="./build.js" as="script" />',
    '<link rel="stylesheet" href="./styles.css" />',
    '<script src="./build.js"></script>',
    '<a href="./pages/x">x</a>',
  ].join("\n");
  const out = rootPageHints(head, "../../");
  // the scanner sees none of the ./ hints as tags in the markup...
  const markup = out.replace(
    /<script data-haxcms-page-hints>.*?<\/script>/,
    "",
  );
  assert.equal(markup.indexOf(' href="./build.js"'), -1);
  assert.equal(markup.indexOf("href='./wc-registry.json'"), -1);
  // ...one script writes them, unchanged, after the <base> script
  const m = out.match(
    /<script data-haxcms-page-hints>document\.write\((".*?")\);<\/script>/,
  );
  assert.ok(m, out);
  assert.ok(out.indexOf(m[0]) > out.indexOf("<base"));
  assert.equal(m[1].indexOf("<"), -1, "no raw < inside the script");
  assert.equal(
    JSON.parse(m[1]),
    '<link rel="preload" href="./build.js" as="script" />' +
      '<link rel="modulepreload" href="./build/es6/x.js" crossorigin="anonymous" />' +
      "<link rel='preload' href='./wc-registry.json' as='fetch' />",
  );
  // absolute, already relative, deferred CDN, non-hint and non-link markup
  // stay as they were
  for (const kept of head.split("\n").slice(4)) {
    assert.ok(out.indexOf(kept) !== -1, kept);
  }
  // a root page, or a page with no script-written <base>, is unchanged
  assert.equal(rootPageHints(head, ""), head);
  const realBase = head.replace(
    /<script>document[^\n]*/,
    '<base href="/repo/" />',
  );
  assert.equal(rootPageHints(realBase, "../"), realBase);
});

test("a nested page also carries a plain relative <base>, after the scripted one", () => {
  const head =
    "<head><script>document.write(\"<base href='/repo/' />\");</script>\n" +
    '<script src="./build.js"></script></head>';
  const out = rootPageHints(head, "../");
  const plain = '<base href="../" />';
  assert.equal(out.split(plain).length, 2, out);
  // after the script (the first <base> is the one a document uses) and
  // before the first address the preload scanner reads
  assert.ok(out.indexOf(plain) > out.indexOf("</script>"));
  assert.ok(out.indexOf(plain) < out.indexOf("./build.js"));
  assert.equal(rootPageHints(head, "").indexOf(plain), -1);
  // what the scanner asks for, however the site is deployed: a domain root
  // or vanity domain, a sub-folder, a multi-site server, HAXiam and a static
  // project site
  for (const [address, root] of [
    ["https://learn.example/start/cat", "https://learn.example/"],
    [
      "https://example.edu/dept/site/start/cat",
      "https://example.edu/dept/site/",
    ],
    [
      "https://hax.example/sites/pizza/start/cat",
      "https://hax.example/sites/pizza/",
    ],
    [
      "https://hax.example/abc123/sites/pizza/start/cat",
      "https://hax.example/abc123/sites/pizza/",
    ],
    ["https://x.github.io/repo/start/cat.html", "https://x.github.io/repo/"],
  ]) {
    assert.equal(
      new URL("./build.js", new URL("../", address)).href,
      root + "build.js",
    );
  }
  for (const [pathname, root] of [
    ["/a/b/c", "https://x.example/"],
    ["/a/b/", "https://x.example/"],
    ["/a/", "https://x.example/"],
  ]) {
    const up = upToSiteRoot(pathname);
    assert.equal(new URL(up, "https://x.example" + pathname).href, root);
  }
});

test("a written hint resolves against the <base> the page set, at any host prefix", () => {
  // what the parser does with the written tag: read it once <base> exists
  const out = rootPageHints(
    '<script>document.write("<base href=\'/repo/\' />");</script>\n<link rel="preload" href="./build.js" />',
    "../",
  );
  const written = JSON.parse(
    out.match(/document\.write\((".*?")\);<\/script>$/)[1],
  );
  const href = written.match(/href="([^"]+)"/)[1];
  for (const [page, base] of [
    ["https://x.github.io/repo/menu/specials", "https://x.github.io/repo/"],
    ["https://x.github.io/repo/menu/specials/", "https://x.github.io/repo/"],
    ["http://localhost/sites/pizza/menu/", "http://localhost/sites/pizza/"],
    ["https://pizza.example/menu/specials", "https://pizza.example/"],
  ]) {
    assert.equal(new URL(href, base).href, base + "build.js", page);
  }
});
