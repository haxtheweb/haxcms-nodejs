"use strict";

// haxtheweb/issues#3542 A4: a <page-break> with no item-id in saved content
// never writes over the page being saved. The page keeps the content after
// its own page-break, its title and its tags; each other id-less page-break
// is a new page right after it ("content with several page breaks saves as
// separate pages; title kept on a title-less page break"). Runs against a
// REAL site in a temp HAXCMS_ROOT and reads site.json and the page files back.
//
// Parity: haxcms-php OperationsSaveNodePageBreakSplitTest.php carries the
// same scenarios. CommonJS, node:test + node:assert/strict.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pb-split-"));
// HAXCMS reads HAXCMS_ROOT at require time; trailing slash is required
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const saveOutline = require("../../src/siteRoutes/v1/routes/saveOutline.js");
const saveNode = require("../../src/siteRoutes/v1/routes/saveNode.js");

test.after(() => {
  fs.removeSync(testRoot);
});

function stubRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      return this;
    },
    send(obj) {
      this.body = obj;
      return this;
    },
  };
}

function makeReq(siteName, body) {
  return {
    headers: { "x-haxcms-site-token": "site-token-under-test" },
    haxcmsSiteApiAuth: {
      authenticated: true,
      securityLevel: "authenticated-site",
      userName: "tester",
      siteName: siteName,
    },
    params: {},
    query: {},
    body: Object.assign({ site: { name: siteName } }, body || {}),
  };
}

// a site with a parent page and, under it, "Rerun page" (tagged "kept")
// followed by a sibling; settings merge into the site's settings
async function build(t, siteName, settings) {
  assert.ok(await HAXCMS.createSite(siteName), "site is created");
  const site = await HAXCMS.loadSite(siteName);
  site.manifest.items = [];
  site.manifest.metadata.site.settings = Object.assign(
    {},
    site.manifest.metadata.site.settings || {},
    settings || {},
  );
  await site.manifest.save();
  t.mock.method(HAXCMS, "validateRequestToken", () => true);
  t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
  const res = stubRes();
  await saveOutline(
    makeReq(siteName, {
      items: [
        { id: "p", title: "Parent", parent: null, indent: 0, order: 0 },
        {
          id: "a",
          title: "Rerun page",
          parent: "p",
          indent: 1,
          order: 0,
          metadata: { tags: "kept" },
          contents: "<p>Original words</p>",
        },
        { id: "b", title: "Sibling", parent: "p", indent: 1, order: 1 },
      ].map((item) => Object.assign({ new: true, metadata: {} }, item)),
    }),
    res,
  );
  assert.equal(res.statusCode, 200);
  const ids = res.body.data.idMap;
  const siteDir = path.join(testRoot, "_sites", siteName);
  const items = () =>
    JSON.parse(fs.readFileSync(path.join(siteDir, "site.json"), "utf8")).items;
  const content = (item) =>
    fs.readFileSync(path.join(siteDir, item.location), "utf8");
  const save = async (body) => {
    const out = stubRes();
    await saveNode(makeReq(siteName, { node: { id: ids.a, body } }), out);
    return out;
  };
  return { ids, items, content, save };
}

test("page-break: an appended id-less page-break makes a new page and leaves the page as it was", async (t) => {
  const s = await build(t, "pb-split-new");
  const before = s.items().find((i) => i.id === s.ids.a);
  const res = await s.save(
    `<page-break item-id="${s.ids.a}" title="Rerun page" tags="kept" published="published"></page-break>` +
      "<p>Edited words</p>" +
      '<page-break title="Split off" tags="other" published="published"></page-break>' +
      "<p>Second part</p>",
  );
  assert.equal(res.statusCode, 200);
  // the answer is the POSTed page
  assert.equal(res.body.data.id, s.ids.a);
  const items = s.items();
  const page = items.find((i) => i.id === s.ids.a);
  assert.equal(page.title, "Rerun page");
  assert.equal(page.slug, before.slug);
  assert.deepEqual(page.metadata.tags, ["kept"]);
  const pageHtml = s.content(page);
  assert.match(pageHtml, /Edited words/);
  assert.doesNotMatch(pageHtml, /Second part/);
  // the split page: new, right after it under the same parent
  const added = items.filter((i) => !Object.values(s.ids).includes(i.id));
  assert.equal(added.length, 1);
  assert.equal(added[0].title, "Split off");
  assert.equal(added[0].parent, s.ids.p);
  assert.deepEqual(added[0].metadata.tags, ["other"]);
  assert.ok(parseInt(added[0].order) > parseInt(page.order));
  assert.match(s.content(added[0]), /Second part/);
  assert.doesNotMatch(s.content(added[0]), /Edited words/);
});

test("page-break: a split page goes before the pages that followed, and no order is shared", async (t) => {
  // haxtheweb/issues#3559 S31
  const s = await build(t, "pb-split-order");
  await s.save(
    `<page-break item-id="${s.ids.a}" title="Rerun page" published="published"></page-break><p>1</p>` +
      '<page-break title="Split off" published="published"></page-break><p>2</p>',
  );
  const under = s
    .items()
    .filter((i) => i.parent === s.ids.p)
    .sort((a, b) => a.order - b.order)
    .map((i) => [i.title, i.order]);
  assert.deepEqual(under, [
    ["Rerun page", 0],
    ["Split off", 1],
    ["Sibling", 2],
  ]);
});

test("tags: a tag with an ampersand is stored as typed, save after save", async (t) => {
  // haxtheweb/issues#3559 S55
  const s = await build(t, "pb-tag-amp");
  let tags = "Quality & taste";
  for (let i = 0; i < 3; i++) {
    await s.save(
      `<page-break item-id="${s.ids.a}" title="Rerun page" tags="${tags.replace(/&/g, "&amp;")}" published="published"></page-break><p>1</p>`,
    );
    const page = s.items().find((item) => item.id === s.ids.a);
    assert.deepEqual(page.metadata.tags, ["Quality & taste"]);
    tags = page.metadata.tags.join(",");
  }
});

test("page-break: a title-less split page gets the default title, the page keeps its own", async (t) => {
  const s = await build(t, "pb-split-untitled");
  // the page's own page-break has no id either: the first id-less one is it
  const res = await s.save(
    "<page-break></page-break><p>First part</p>" +
      "<page-break></page-break><p>Second part</p>" +
      "<page-break></page-break><p>Third part</p>",
  );
  assert.equal(res.statusCode, 200);
  const items = s.items();
  const page = items.find((i) => i.id === s.ids.a);
  assert.equal(page.title, "Rerun page");
  assert.match(s.content(page), /First part/);
  assert.doesNotMatch(s.content(page), /Second part|Third part/);
  const added = items.filter((i) => !Object.values(s.ids).includes(i.id));
  assert.equal(added.length, 2);
  added.forEach((item) => assert.equal(item.title, "New page"));
  const texts = added.map((item) => s.content(item)).join(" ");
  assert.match(texts, /Second part/);
  assert.match(texts, /Third part/);
});

test("page-break: with adding pages turned off, a split is refused and nothing is written", async (t) => {
  const s = await build(t, "pb-split-no-add");
  const site = await HAXCMS.loadSite("pb-split-no-add");
  site.manifest.metadata.platform = Object.assign(
    {},
    site.manifest.metadata.platform || {},
    { features: { addPage: false } },
  );
  await site.manifest.save();
  const before = s.items();
  const res = await s.save(
    `<page-break item-id="${s.ids.a}"></page-break><p>Edited words</p>` +
      "<page-break></page-break><p>Second part</p>",
  );
  assert.equal(res.statusCode, 403);
  assert.deepEqual(
    s.items().map((i) => i.id),
    before.map((i) => i.id),
  );
  const page = s.items().find((i) => i.id === s.ids.a);
  assert.match(s.content(page), /Original words/);
});
