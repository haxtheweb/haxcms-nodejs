"use strict";

// createNode: a copy of a page that visitors can't open, or can't find in the
// menu, starts out the same way (haxtheweb/issues#3596 T2).
//
// Parity: haxcms-php carries the same scenarios in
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-copy-"));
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

function makeReq(extra = {}) {
  return {
    headers: { "x-haxcms-site-token": "token" },
    haxcmsSiteApiAuth: {
      authenticated: true,
      securityLevel: "authenticated-site",
      userName: "tester",
      siteName: "mysite",
    },
    body: {
      site: { name: "mysite" },
      node: { title: "Copy", duplicate: "l1" },
      parent: null,
      ...extra,
    },
  };
}

test("createNode: a copy of an unpublished page stays unpublished", async (t) => {
  const { site } = await chainSite(t, 1);
  site.manifest.items[0].metadata = { published: false, hideInMenu: true };
  const res = stubRes();
  await createNode(makeReq(), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const copy = site.manifest.items.find((i) => i.title === "Copy");
  assert.equal(copy.metadata.published, false);
  assert.equal(copy.metadata.hideInMenu, true);
});

test("createNode: the request can still publish the copy", async (t) => {
  const { site } = await chainSite(t, 1);
  site.manifest.items[0].metadata = { published: false, hideInMenu: true };
  await createNode(makeReq({ metadata: { published: true } }), stubRes());
  const copy = site.manifest.items.find((i) => i.title === "Copy");
  assert.equal(copy.metadata.published, true);
  assert.equal(copy.metadata.hideInMenu, true);
});

test("createNode: a copy of a published page is published", async (t) => {
  const { site } = await chainSite(t, 1);
  await createNode(makeReq(), stubRes());
  const copy = site.manifest.items.find((i) => i.title === "Copy");
  assert.equal(copy.metadata.published, true);
  assert.equal(copy.metadata.hideInMenu, false);
});
