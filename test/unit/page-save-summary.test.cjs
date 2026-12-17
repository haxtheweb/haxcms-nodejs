"use strict";

// The summary a content save (saveNode) commits with names what changed
// (haxtheweb/issues#3542 B3): "Page content updated", "Page details
// updated" or "Page content and details updated", then ": <title> (<id>)".
// A description saveNode makes from the body follows the content, so it is
// not a details change. Same rule in haxcms-php PageSaveSummaryTest.
//
// Constraints honored: CommonJS (.cjs), require(), node:test +
// node:assert/strict.

const test = require("node:test");
const assert = require("node:assert/strict");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const saveNode = require("../../src/siteRoutes/v1/routes/saveNode.js");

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

// a site with one page, recording what the save does to it
function makeSite(pageOver = {}, write = async () => 1) {
  // the page body on disk, as the save found it
  const stored = { content: "<p>Body</p>" };
  const calls = { writes: 0, updates: 0, commits: [] };
  const page = Object.assign(
    {
      id: "item-a",
      title: "Item A",
      slug: "item-a",
      parent: null,
      order: 0,
      indent: 0,
      location: "pages/item-a/index.html",
      metadata: {},
      writeLocation: async (...args) => {
        calls.writes++;
        return write(...args);
      },
    },
    pageOver,
  );
  const items = [page];
  const site = {
    siteDirectory: "/tmp/does-not-matter",
    loadNode: (id) => items.find((item) => item.id === id) || null,
    getUniqueSlugName: (slug) => slug,
    updateNode: async () => {
      calls.updates++;
      return true;
    },
    writePageAlternateFormats: async () => true,
    updateAlternateFormats: async () => true,
    gitCommit: async (msg) => {
      calls.commits.push(msg);
      return true;
    },
    manifest: { items, metadata: { site: {} }, save: async () => true },
    getPageContent: async () => stored.content,
  };
  return { site, page, calls };
}

function mockSession(t, site, themes) {
  t.mock.method(HAXCMS, "validateRequestToken", () => true);
  t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
  t.mock.method(HAXCMS, "loadSite", async () => site);
  if (themes) t.mock.method(HAXCMS, "getThemes", () => themes);
}

function save(body, schema) {
  const node = { id: "item-a", body };
  if (schema !== undefined) node.schema = schema;
  return {
    headers: { "x-haxcms-site-token": "token" },
    haxcmsSiteApiAuth: {
      authenticated: true,
      securityLevel: "authenticated-site",
      userName: "tester",
      siteName: "demo",
    },
    body: { site: { name: "demo" }, node },
  };
}

const BREAK = (attrs = "") =>
  `<page-break title="Item A" item-id="item-a" ${attrs}></page-break><p>Body</p>`;

const {
  pageDetailsSnapshot,
  pageSaveSummary,
} = require("../../src/lib/pageSaveSummary.js");

// the page-break the editor sends for a published, shown, unlocked page
const PAGE = (attrs = "", body = "<p>Body</p>") =>
  `<page-break title="Item A" item-id="item-a" published ${attrs}></page-break>${body}`;

async function commitFor(t, pageOver, bodyHtml) {
  const { site, calls } = makeSite(
    Object.assign(
      {
        description: "Body",
        metadata: { published: true, hideInMenu: false, locked: false },
      },
      pageOver || {},
    ),
  );
  mockSession(t, site);
  const res = stubRes();
  await saveNode(save(bodyHtml), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(calls.commits.length, 1);
  return calls.commits[0];
}

test("a content-only edit says content", async (t) => {
  const msg = await commitFor(t, {}, PAGE("", "<p>Body, edited</p>"));
  assert.equal(msg, "Page content updated: Item A (item-a)");
});

test("the description made from the body is not a details change", async (t) => {
  // the stored description was made from the old body; the new body makes
  // a new one, and that is still a content edit
  const msg = await commitFor(
    t,
    { description: "Old body" },
    PAGE("", "<p>A whole new body</p>"),
  );
  assert.equal(msg, "Page content updated: Item A (item-a)");
});

test("a details-only change says details", async (t) => {
  const msg = await commitFor(t, {}, PAGE('tags="news"'));
  assert.equal(msg, "Page details updated: Item A (item-a)");
});

test("a changed sent description is a details change", async (t) => {
  const msg = await commitFor(t, {}, PAGE('description="A new summary"'));
  assert.equal(msg, "Page details updated: Item A (item-a)");
});

test("content and details together say both", async (t) => {
  const msg = await commitFor(
    t,
    {},
    PAGE('hide-in-menu="hide-in-menu"', "<p>Body, edited</p>"),
  );
  assert.equal(msg, "Page content and details updated: Item A (item-a)");
});

test("a save that changes nothing reads as a content save", async (t) => {
  const msg = await commitFor(t, {}, PAGE());
  assert.equal(msg, "Page content updated: Item A (item-a)");
});

test("missing and empty flags read as not set; published reads as on", () => {
  const bare = { title: "A", slug: "a", metadata: {} };
  const explicit = {
    title: "A",
    slug: "a",
    metadata: {
      published: true,
      hideInMenu: false,
      locked: false,
      tags: [],
      overridePathauto: false,
    },
  };
  assert.equal(
    pageDetailsSnapshot(bare, false),
    pageDetailsSnapshot(explicit, false),
  );
  assert.notEqual(
    pageDetailsSnapshot(bare, false),
    pageDetailsSnapshot(
      { title: "A", slug: "a", metadata: { published: false } },
      false,
    ),
  );
  // the description counts only when the save sends one
  assert.equal(
    pageDetailsSnapshot({ title: "A", description: "x" }, false),
    pageDetailsSnapshot({ title: "A", description: "y" }, false),
  );
  assert.notEqual(
    pageDetailsSnapshot({ title: "A", description: "x" }, true),
    pageDetailsSnapshot({ title: "A", description: "y" }, true),
  );
  assert.equal(
    pageSaveSummary({ title: "T", id: "i" }, "a", "a", true),
    "Page content updated: T (i)",
  );
});
