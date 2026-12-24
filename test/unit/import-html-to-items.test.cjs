"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { importHtmlToItems } = require("../../src/siteRoutes/v1/importUtils.js");

// Default options mirror the common call-site shape: site-level import,
// no type hint, no parent. titleValue defaults to 'import' in the module.
const SITE_OPTS = {
  method: "site",
  titleValue: "import",
  type: "",
  parentId: null,
};

test("single h1 with body content produces exactly one item", async () => {
  const items = await importHtmlToItems("<h1>Title</h1><p>Body</p>", SITE_OPTS);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "Title");
  assert.equal(items[0].order, 0);
  assert.equal(items[0].parent, null);
  assert.equal(items[0].contents, "<p>Body</p>");
});

test("two h1 headings split into two separate items preserving order", async () => {
  const items = await importHtmlToItems(
    "<h1>First</h1><p>1</p><h1>Second</h1><p>2</p>",
    SITE_OPTS,
  );
  assert.equal(items.length, 2);
  assert.equal(items[0].title, "First");
  assert.equal(items[1].title, "Second");
  assert.equal(items[0].order, 0);
  assert.equal(items[1].order, 1);
  assert.equal(items[0].contents, "<p>1</p>");
  assert.equal(items[1].contents, "<p>2</p>");
  // both root-level items share the supplied parentId
  assert.equal(items[0].parent, null);
  assert.equal(items[1].parent, null);
});

test("h1 followed by h2 creates a parent/child relationship via item.parent", async () => {
  const items = await importHtmlToItems(
    "<h1>Parent</h1><p>intro</p><h2>Child</h2><p>child body</p>",
    SITE_OPTS,
  );
  assert.equal(items.length, 2);
  assert.equal(items[0].title, "Parent");
  assert.equal(items[1].title, "Child");
  // the root item gets the supplied parentId (null here)
  assert.equal(items[0].parent, null);
  // the child's parent points at the generated id of the root item
  assert.equal(items[1].parent, items[0].id);
  // child is indented one level deeper
  assert.equal(items[1].indent, 1);
  // child slug is nested under the parent slug
  assert.equal(items[1].slug, "parent/child");
  // root contents is the content before the first h2
  assert.equal(items[0].contents, "<p>intro</p>");
  // child contents is the content after the h2
  assert.equal(items[1].contents, "<p>child body</p>");
});

test("empty HTML string produces a single fallback item with the titleValue", async () => {
  const items = await importHtmlToItems("", SITE_OPTS);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "import");
  assert.equal(items[0].contents, "");
  assert.equal(items[0].parent, null);
});

test("whitespace-only HTML produces a single item", async () => {
  const items = await importHtmlToItems("   ", SITE_OPTS);
  assert.equal(items.length, 1);
  // whitespace has no headings so it falls through to single-page mode
  assert.equal(items[0].title, "import");
  assert.equal(items[0].parent, null);
});

test("parentId is passed through to generated root items", async () => {
  const items = await importHtmlToItems("<h1>Title</h1><p>Body</p>", {
    method: "site",
    titleValue: "import",
    type: "",
    parentId: "parent-xyz",
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].parent, "parent-xyz");
});

test("parentId seeds root items while children still link to their generated parent id", async () => {
  const items = await importHtmlToItems(
    "<h1>Parent</h1><p>intro</p><h2>Child</h2><p>cb</p>",
    { method: "site", titleValue: "import", type: "", parentId: "parent-xyz" },
  );
  assert.equal(items.length, 2);
  // root item gets the supplied parentId
  assert.equal(items[0].parent, "parent-xyz");
  // child links to the root item's generated id, not the supplied parentId
  assert.equal(items[1].parent, items[0].id);
});

test("default method falls back to site when method is omitted", async () => {
  const items = await importHtmlToItems("<h1>Title</h1><p>Body</p>", {
    titleValue: "import",
    parentId: null,
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "Title");
});

test("multiple h2 children under one h1 each link to the same parent id", async () => {
  const items = await importHtmlToItems(
    "<h1>Parent</h1><p>intro</p><h2>Child A</h2><p>a</p><h2>Child B</h2><p>b</p>",
    SITE_OPTS,
  );
  assert.equal(items.length, 3);
  assert.equal(items[0].title, "Parent");
  assert.equal(items[1].title, "Child A");
  assert.equal(items[2].title, "Child B");
  // both children parent back to the single root item
  assert.equal(items[1].parent, items[0].id);
  assert.equal(items[2].parent, items[0].id);
  // children are ordered sequentially within the parent
  assert.equal(items[1].order, 0);
  assert.equal(items[2].order, 1);
});

test("item ids are unique UUIDs prefixed with item-", async () => {
  const items = await importHtmlToItems(
    "<h1>First</h1><p>1</p><h1>Second</h1><p>2</p>",
    SITE_OPTS,
  );
  assert.equal(items.length, 2);
  assert.ok(
    items[0].id && items[0].id.indexOf("item-") === 0,
    "id should be prefixed with item-",
  );
  assert.ok(items[1].id && items[1].id.indexOf("item-") === 0);
  assert.notEqual(items[0].id, items[1].id);
});

// Parity with haxcms-php ImportUtilsTest: the same three cases there.
test("each root keeps only its own child pages", async () => {
  const items = await importHtmlToItems(
    "<h1>Root A</h1><p>A</p><h2>A1</h2><p>a1</p><h1>Root B</h1><p>B</p><h2>B1</h2><p>b1</p><h2>B2</h2><p>b2</p>",
    SITE_OPTS,
  );
  assert.deepEqual(
    items.map((i) => i.title),
    ["Root A", "A1", "Root B", "B1", "B2"],
  );
  assert.equal(items[1].parent, items[0].id);
  assert.equal(items[3].parent, items[2].id);
  assert.equal(items[4].parent, items[2].id);
  assert.deepEqual([items[3].order, items[4].order], [0, 1]);
});

test("a wrapped site export reads its headings as pages", async () => {
  // one wrapper around the page headings, each page's content in a div after
  // its heading (the shape of praw hax-imports/import-example.html)
  const html =
    "<!DOCTYPE html><html><head><title>x</title></head><body><haxcms-print-theme>" +
    '<h1>Start</h1><div data-jos-item-id="a"><p>Start body</p><h3>Inside</h3></div>' +
    '<h2>Child</h2><div data-jos-item-id="b"><p>Child body</p></div>' +
    '<h1>Next</h1><div data-jos-item-id="c"><p>Next body</p></div>' +
    "</haxcms-print-theme></body></html>";
  const items = await importHtmlToItems(html, SITE_OPTS);
  assert.deepEqual(
    items.map((i) => i.title),
    ["Start", "Child", "Next"],
  );
  assert.equal(items[1].parent, items[0].id);
  assert.ok(items[0].contents.includes("Start body"));
  assert.ok(items[0].contents.includes("<h3>Inside</h3>"));
  assert.ok(items[1].contents.includes("Child body"));
});

test("a lone list without headings stays one whole page", async () => {
  const items = await importHtmlToItems("<ul><li>One</li><li>Two</li></ul>", {
    ...SITE_OPTS,
    titleValue: "List",
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "List");
  assert.ok(items[0].contents.startsWith("<ul>"));
});

// Site exports (parity with haxcms-php ImportUtilsTest and ExportConvertersFsTest)
test("a document export rebuilds its outline even when a child comes first", async () => {
  const items = await importHtmlToItems(
    '<main data-haxcms-export="site" data-title="S" data-item-parents="{&quot;c&quot;:&quot;p&quot;}"><h1>S</h1>' +
      '<article data-item-id="c" data-item-slug="p/c"><h2>Child</h2><p>c</p></article>' +
      '<article data-item-id="p" data-item-slug="p"><h2>Parent</h2><p>p</p></article>' +
      "</main>",
    SITE_OPTS,
  );
  assert.deepEqual(
    items.map((i) => i.title),
    ["Child", "Parent"],
  );
  assert.equal(items[0].parent, items[1].id);
  assert.equal(items[0].slug, "parent/child");
  assert.equal(items[0].indent, 1);
  assert.equal(items[1].parent, null);
  assert.equal(items[0].contents, "<p>c</p>");
});

test("an older document export imports flat, in order", async () => {
  const items = await importHtmlToItems(
    '<main data-haxcms-export="site" data-title="S"><h1>S</h1>' +
      '<article data-item-id="a" data-item-slug="a"><h2>A</h2><p>a</p></article>' +
      '<article data-item-id="b" data-item-slug="a/b"><h2>B</h2><p>b</p></article>' +
      "</main>",
    { ...SITE_OPTS, parentId: "under" },
  );
  assert.deepEqual(
    items.map((i) => i.title),
    ["A", "B"],
  );
  assert.deepEqual(
    items.map((i) => i.parent),
    ["under", "under"],
  );
  assert.deepEqual(
    items.map((i) => i.order),
    [0, 1],
  );
});

test("a parent loop in an export is broken at the first page found", async () => {
  const items = await importHtmlToItems(
    '<main data-haxcms-export="site" data-item-parents="{&quot;a&quot;:&quot;b&quot;,&quot;b&quot;:&quot;a&quot;}"><h1>S</h1>' +
      '<article data-item-id="a"><h2>A</h2></article>' +
      '<article data-item-id="b"><h2>B</h2></article>' +
      "</main>",
    SITE_OPTS,
  );
  assert.equal(items.length, 2);
  assert.equal(items[0].parent, null);
  assert.equal(items[0].indent, 0);
  assert.equal(items[1].parent, items[0].id);
  assert.equal(items[1].indent, 1);
});

test("a wrapped export rebuilds its outline from the container", async () => {
  const items = await importHtmlToItems(
    '<haxcms-print-theme data-item-parents="{&quot;b&quot;:&quot;a&quot;}"><h1>S</h1>' +
      '<h2>A</h2><div data-jos-item-id="a"><p>a</p></div>' +
      '<h2>B</h2><div data-jos-item-id="b"><p>b</p><h2>Inside B</h2></div>' +
      "</haxcms-print-theme>",
    SITE_OPTS,
  );
  assert.deepEqual(
    items.map((i) => i.title),
    ["A", "B"],
  );
  assert.equal(items[1].parent, items[0].id);
  assert.ok(items[1].contents.includes("<h2>Inside B</h2>"));
});

test("a broken parent map imports the export flat", async () => {
  const items = await importHtmlToItems(
    '<main data-haxcms-export="site" data-item-parents="not json"><h1>S</h1>' +
      '<article data-item-id="a"><h2>A</h2></article><article data-item-id="b"><h2>B</h2></article></main>',
    SITE_OPTS,
  );
  assert.deepEqual(
    items.map((i) => i.parent),
    [null, null],
  );
});

// haxtheweb/issues#3542 A9: text written straight into the body is page
// content; it was dropped, so a file whose first paragraph was the only
// element kept only that paragraph. Same cases in haxcms-php
// ConvertHtmlToSiteTest.
const LOOSE =
  "<p>First paragraph.</p>\nSecond line as bare text.<br>\nThird line as bare text.\n" +
  "<div>A div block</div>\n<span>inline span</span> and trailing text\n";

test("a page import keeps text that sits outside any block, in paragraphs", async () => {
  const items = await importHtmlToItems(LOOSE, {
    method: "page",
    titleValue: "loose",
  });
  assert.equal(items.length, 1);
  assert.equal(
    items[0].contents,
    "<p>First paragraph.</p><p>Second line as bare text.<br>\nThird line as bare text.</p>" +
      "<div>A div block</div><p><span>inline span</span> and trailing text</p>",
  );
});

test("loose text between headings stays with its heading", async () => {
  const items = await importHtmlToItems(
    "<h1>One</h1>Text of one.<h1>Two</h1><p>Text of two.</p>",
    SITE_OPTS,
  );
  assert.equal(items.length, 2);
  assert.equal(items[0].contents, "<p>Text of one.</p>");
  assert.equal(items[1].contents, "<p>Text of two.</p>");
});

test("an import with no loose text is unchanged", async () => {
  const html = '<p>One</p>\n<img src="a.png" alt="">\n<ul><li>x</li></ul>';
  const items = await importHtmlToItems(html, {
    method: "page",
    titleValue: "same",
  });
  assert.equal(
    items[0].contents,
    '<p>One</p><img src="a.png" alt=""><ul><li>x</li></ul>',
  );
});

// an import splits at headings; nothing in the source may go missing
const LOSSLESS = {
  "text before the first heading":
    "<p>WORDA</p><ul><li>WORDB</li></ul><h1>One</h1><p>WORDC</p><h1>Two</h1><p>WORDD</p>",
  "smaller headings before the first top one":
    "<h3>WORDA</h3><p>WORDB</p><h1>One</h1><h2>WORDC</h2><p>WORDD</p>",
  "loose text first": "WORDA<br>WORDB<h2>One</h2>WORDC<p>WORDD</p>",
  "a heading inside a header":
    "<p>WORDA</p><header><p>WORDB</p><h1>One</h1></header><p>WORDC</p><div>WORDD</div>",
  "sections around headings":
    "<section><h1>One</h1><p>WORDA</p></section><p>WORDB</p><section><p>WORDC</p><h1>Two</h1><h2>Sub</h2></section><p>WORDD</p>",
};
for (const [name, html] of Object.entries(LOSSLESS)) {
  for (const method of ["site", "branch", "page"]) {
    test(`${method} import keeps every word once: ${name}`, async () => {
      const items = await importHtmlToItems(html, { ...SITE_OPTS, method });
      const all = items.map((i) => `${i.title}\n${i.contents}`).join("\n");
      for (const word of ["WORDA", "WORDB", "WORDC", "WORDD"]) {
        assert.equal(all.split(word).length - 1, 1, `${word} in ${all}`);
      }
    });
  }
}

test("text before the first heading opens the first page", async () => {
  const html = "<p></p><p>Lead</p><h1>One</h1><p>Body</p><h1>Two</h1>";
  for (const method of ["site", "branch"]) {
    const items = await importHtmlToItems(html, { ...SITE_OPTS, method });
    assert.deepEqual(
      items.map((i) => [i.title, i.contents]),
      [
        ["One", "<p>Lead</p><p>Body</p>"],
        ["Two", "<p></p>"],
      ],
    );
  }
});

test("blank paragraphs before the first heading keep the starter content", async () => {
  const items = await importHtmlToItems("<p> </p><h1>One</h1>", {
    ...SITE_OPTS,
    type: "course",
  });
  assert.match(items[0].contents, /^<p>Welcome to the lesson\.<\/p>/);
});
