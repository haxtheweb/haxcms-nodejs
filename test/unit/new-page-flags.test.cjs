"use strict";

// A page made by createNode (Search and commands, the add-page buttons, an
// import) has the published, locked and hideInMenu keys a Kit page has,
// with the values the editor shows when they are missing: published, not
// locked, shown in the menu (haxtheweb/issues#3542 D11). The page an HTML
// file import makes keeps the whole document's body and none of its head
// (A9). Parity: haxcms-php carries the same scenarios in
// OperationsCreateNodeContentTest.php.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const { HAXCMS, HAXCMSSite } = require("../../src/lib/HAXCMS.js");
const createNode = require("../../src/siteRoutes/v1/routes/createNode.js");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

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

// a site whose outline is a chain of `depth` pages, l1 > l2 > ... > l<depth>
async function chainSite(t, depth) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-newpage-"));
  const sitesDir = path.join(root, "sites");
  const siteDir = path.join(sitesDir, "mysite");
  const manifest = fs.readJsonSync(
    path.join(REPO_ROOT, "src", "boilerplate", "site", "site.json"),
  );
  manifest.metadata = { site: { name: "mysite" }, theme: {} };
  manifest.items = [];
  for (let level = 1; level <= depth; level++) {
    const id = "l" + level;
    manifest.items.push({
      id: id,
      title: "Level " + level,
      slug: id,
      location: "pages/" + id + "/index.html",
      parent: level === 1 ? null : "l" + (level - 1),
      indent: level - 1,
      order: 0,
      metadata: {},
    });
    fs.outputFileSync(
      path.join(siteDir, "pages", id, "index.html"),
      "<p>" + id + "</p>",
    );
  }
  fs.writeJsonSync(path.join(siteDir, "site.json"), manifest);
  const site = new HAXCMSSite();
  await site.load(sitesDir, "/", "mysite");
  site.gitCommit = async () => true;
  site.updateAlternateFormats = async () => true;
  t.mock.method(HAXCMS, "validateRequestToken", () => true);
  t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
  t.mock.method(HAXCMS, "loadSite", async () => site);
  t.after(() => fs.removeSync(root));
  return { site, siteDir };
}

const { applyNewPageFlags } = require("../../src/lib/sanitizePageMetadata.js");

function req(body) {
  return {
    headers: { "x-haxcms-site-token": "token" },
    haxcmsSiteApiAuth: {
      authenticated: true,
      securityLevel: "authenticated-site",
      userName: "tester",
      siteName: "mysite",
    },
    body: Object.assign({ site: { name: "mysite" } }, body),
  };
}

function flagsOf(item) {
  return {
    published: item.metadata.published,
    locked: item.metadata.locked,
    hideInMenu: item.metadata.hideInMenu,
  };
}

const DEFAULT_FLAGS = { published: true, locked: false, hideInMenu: false };

test("createNode: a new page has published, locked and hideInMenu", async (t) => {
  const { siteDir } = await chainSite(t, 1);
  const res = stubRes();
  await createNode(req({ node: { title: "Fresh page" }, parent: null }), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const stored = fs
    .readJsonSync(path.join(siteDir, "site.json"))
    .items.find((i) => i.title === "Fresh page");
  assert.deepEqual(flagsOf(stored), DEFAULT_FLAGS);
});

test("createNode: flags the request sets are kept", async (t) => {
  const { siteDir } = await chainSite(t, 1);
  const res = stubRes();
  await createNode(
    req({
      node: { title: "Hidden draft" },
      parent: null,
      metadata: { published: false, hideInMenu: true },
    }),
    res,
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const stored = fs
    .readJsonSync(path.join(siteDir, "site.json"))
    .items.find((i) => i.title === "Hidden draft");
  assert.deepEqual(flagsOf(stored), {
    published: false,
    locked: false,
    hideInMenu: true,
  });
});

test("createNode bulk: every new page has the flags", async (t) => {
  const { siteDir } = await chainSite(t, 1);
  const res = stubRes();
  await createNode(
    req({
      items: [
        { title: "Bulk one", parent: null, order: 1, indent: 0 },
        { title: "Bulk two", parent: null, order: 2, indent: 0 },
      ],
    }),
    res,
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const items = fs.readJsonSync(path.join(siteDir, "site.json")).items;
  ["Bulk one", "Bulk two"].forEach((title) => {
    const stored = items.find((i) => i.title === title);
    assert.ok(stored, title);
    assert.deepEqual(flagsOf(stored), DEFAULT_FLAGS, title);
  });
});

test("applyNewPageFlags fills only what is missing and reads text flags", () => {
  assert.deepEqual(flagsOf(applyNewPageFlags({})), DEFAULT_FLAGS);
  assert.deepEqual(
    flagsOf(
      applyNewPageFlags({
        metadata: { published: "false", locked: "true", hideInMenu: null },
      }),
    ),
    { published: false, locked: true, hideInMenu: false },
  );
  const page = { metadata: { tags: "x", published: false } };
  applyNewPageFlags(page);
  assert.equal(page.metadata.tags, "x");
  assert.equal(page.metadata.published, false);
});

// haxtheweb/issues#3542 A9: an HTML file dropped on Content becomes a page
// through the HTML importer, then createNode with its contents
const DOCUMENT =
  '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
  '<meta name="viewport" content="width=device-width">\n<title>Field Guide Import</title>\n' +
  '<link rel="stylesheet" href="style.css">\n<style>body { color: red; }</style>\n</head>\n<body>\n' +
  "<h1>Field Guide</h1>\n<p>First paragraph.</p>\n<p>Second paragraph with <strong>bold</strong>.</p>\n" +
  "<h2>Section Two</h2>\n<ul>\n<li>Item one</li>\n<li>Item two</li>\n</ul>\n" +
  "<ol><li>Step A</li><li>Step B</li></ol>\n<p>Third paragraph at the end.</p>\n</body>\n</html>\n";

test("createNode: a multi-paragraph import keeps every block and no head", async (t) => {
  const { siteDir } = await chainSite(t, 1);
  const res = stubRes();
  await createNode(
    req({
      node: { title: "field-guide.html", location: "", contents: DOCUMENT },
      parent: null,
    }),
    res,
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const stored = fs
    .readJsonSync(path.join(siteDir, "site.json"))
    .items.find((i) => i.title === "field-guide.html");
  const body = fs.readFileSync(path.join(siteDir, stored.location), "utf8");
  [
    "Field Guide",
    "First paragraph.",
    "Second paragraph",
    "Section Two",
    "Item two",
    "Step B",
    "Third paragraph at the end.",
  ].forEach((text) => assert.ok(body.includes(text), text));
  [
    "<!DOCTYPE",
    "<html",
    "<head",
    "<meta",
    "<title",
    "Field Guide Import",
    "<link",
    "<style",
    "<body",
  ].forEach((leftover) =>
    assert.equal(
      body.toLowerCase().includes(leftover.toLowerCase()),
      false,
      leftover,
    ),
  );
});
