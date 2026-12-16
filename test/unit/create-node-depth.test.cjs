"use strict";

// createNode: a single new page obeys the same depth cap as an outline save
// (MAX_MENU_DEPTH, haxtheweb/issues#3466). A page under a parent at level 10
// is refused with a 400 and nothing is written; level 10 itself is accepted.
//
// Parity: haxcms-php carries the same scenarios in CreateNodeDepthTest.php.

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-depth-"));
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

function makeReq(parent) {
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
      node: { title: "New Child" },
      parent: parent,
    },
  };
}

test("createNode: a page at the tenth level is created", async (t) => {
  const { site } = await chainSite(t, 9);
  const res = stubRes();
  await createNode(makeReq("l9"), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const created = site.manifest.items.find((i) => i.title === "New Child");
  assert.ok(created);
  assert.equal(created.parent, "l9");
});

test("createNode: an eleventh level is refused and nothing is written", async (t) => {
  const { site, siteDir } = await chainSite(t, 10);
  const before = fs.readFileSync(path.join(siteDir, "site.json"), "utf8");
  const pagesBefore = fs.readdirSync(path.join(siteDir, "pages")).sort();
  const res = stubRes();
  await createNode(makeReq("l10"), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.data.reason, "tooDeep");
  assert.equal(
    fs.readFileSync(path.join(siteDir, "site.json"), "utf8"),
    before,
  );
  assert.deepEqual(
    fs.readdirSync(path.join(siteDir, "pages")).sort(),
    pagesBefore,
  );
  assert.equal(
    site.manifest.items.some((i) => i.title === "New Child"),
    false,
  );
});

// a bulk create (items: [...]) obeys the cap too: before, it went straight to
// addPage and could put a page at level 11 (haxtheweb/issues#3520)
function makeBulkReq(items) {
  const req = makeReq(null);
  delete req.body.node;
  delete req.body.parent;
  req.body.items = items;
  return req;
}

test("createNode bulk: a page at the tenth level is created", async (t) => {
  const { site } = await chainSite(t, 9);
  const res = stubRes();
  await createNode(
    makeBulkReq([{ id: "b10", title: "Bulk ten", parent: "l9", indent: 9 }]),
    res,
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.ok(site.manifest.items.some((i) => i.id === "b10"));
});

test("createNode bulk: an eleventh level is refused and nothing is written", async (t) => {
  const { site, siteDir } = await chainSite(t, 9);
  const before = fs.readFileSync(path.join(siteDir, "site.json"), "utf8");
  const pagesBefore = fs.readdirSync(path.join(siteDir, "pages")).sort();
  const res = stubRes();
  // the tenth level is fine on its own; the page under it, in the same
  // request, is not, so the whole request is refused
  await createNode(
    makeBulkReq([
      { id: "b10", title: "Bulk ten", parent: "l9", indent: 9 },
      { id: "b11", title: "Bulk eleven", parent: "b10", indent: 10 },
    ]),
    res,
  );
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.data.reason, "tooDeep");
  assert.equal(
    fs.readFileSync(path.join(siteDir, "site.json"), "utf8"),
    before,
  );
  assert.deepEqual(
    fs.readdirSync(path.join(siteDir, "pages")).sort(),
    pagesBefore,
  );
  assert.equal(
    site.manifest.items.some((i) => i.id === "b10" || i.id === "b11"),
    false,
  );
});
