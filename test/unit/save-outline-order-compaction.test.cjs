"use strict";

// saveOutline: page order is contiguous after every save
// (haxtheweb/issues#3542 D12)
//
// An indent, outdent or delete used to leave gaps in a sibling group's
// order values (seen: 0..8 then 10). After saveOutline the pages under each
// parent are numbered 0..n-1 in the sequence a reader sees them, and nothing
// else in site.json changes because of it. Each scenario runs against a
// REAL site in a temp HAXCMS_ROOT through the route and reads site.json
// back.
//
// Parity: haxcms-php carries the same scenarios, under the same names, in
// OperationsSaveOutlineBehaviorsTest.php (the "order:" TestDox names).
// CommonJS, node:test + node:assert/strict.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "saveoutline-order-"));
// HAXCMS reads HAXCMS_ROOT at require time; trailing slash is required
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const saveOutline = require("../../src/siteRoutes/v1/routes/saveOutline.js");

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
  };
}

function useTempConfigDirectory(t) {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "saveoutline-order-config-"),
  );
  const originalConfigDirectory = HAXCMS.configDirectory;
  HAXCMS.configDirectory = tmpDir;
  t.after(() => {
    HAXCMS.configDirectory = originalConfigDirectory;
    fs.removeSync(tmpDir);
  });
}

function makeReq(siteName, items) {
  return {
    headers: { "x-haxcms-site-token": "site-token-under-test" },
    haxcmsSiteApiAuth: {
      authenticated: true,
      securityLevel: "authenticated-site",
      userName: "tester",
      siteName: siteName,
    },
    body: { site: { name: siteName }, items: items },
  };
}

function siteDir(siteName) {
  return path.join(testRoot, "_sites", siteName);
}

function readItems(siteName) {
  return JSON.parse(
    fs.readFileSync(path.join(siteDir(siteName), "site.json"), "utf8"),
  ).items;
}

function byTitle(siteName, title) {
  return readItems(siteName).find((i) => i.title === title);
}

async function save(siteName, items) {
  const res = stubRes();
  await saveOutline(makeReq(siteName, items), res);
  return res;
}

function newPage(id, title, extra) {
  return Object.assign(
    {
      id: id,
      title: title,
      parent: null,
      indent: 0,
      order: 0,
      metadata: {},
      new: true,
    },
    extra || {},
  );
}

// the request an outline designer sends for an unchanged page
function sent(item, extra) {
  return Object.assign(
    {
      id: item.id,
      title: item.title,
      parent: item.parent,
      indent: item.indent,
      order: item.order,
      slug: item.slug,
      metadata: {},
    },
    extra || {},
  );
}

// a real, empty site (the boilerplate page createSite adds is removed) with
// the given site settings and the request auth stubbed to pass
async function buildSite(t, siteName, settings) {
  useTempConfigDirectory(t);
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
}

// Home, About, Contact, Parent (with First child, Second child), saved the
// way outline-designer saves a new outline: every page in one request
async function buildOutlineSite(t, siteName) {
  await buildSite(t, siteName);
  const res = await save(siteName, [
    newPage("home", "Home", { contents: "<p>Home body</p>" }),
    newPage("about", "About", { order: 1, contents: "<p>About body</p>" }),
    newPage("contact", "Contact", { order: 2, contents: "<p>Contact</p>" }),
    newPage("parent", "Parent", { order: 3, contents: "<p>Parent</p>" }),
    newPage("first", "First child", {
      parent: "parent",
      indent: 1,
      order: 0,
      contents: "<p>First</p>",
    }),
    newPage("second", "Second child", {
      parent: "parent",
      indent: 1,
      order: 1,
      contents: "<p>Second</p>",
    }),
  ]);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return readItems(siteName);
}

// title -> order for the pages under one parent, in order
function groupOrders(siteName, parentTitle) {
  const items = readItems(siteName);
  const parent = parentTitle
    ? items.find((i) => i.title === parentTitle)
    : null;
  return items
    .filter((i) => (i.parent || null) === (parent ? parent.id : null))
    .sort((a, b) => a.order - b.order)
    .map((i) => [i.title, i.order]);
}

// every sibling group is numbered 0..n-1
function assertContiguous(siteName) {
  const items = readItems(siteName);
  const groups = {};
  items.forEach((i) => {
    const key = i.parent || "";
    groups[key] = groups[key] || [];
    groups[key].push(i.order);
  });
  Object.keys(groups).forEach((key) => {
    const orders = groups[key].slice().sort((a, b) => a - b);
    assert.deepEqual(
      orders,
      orders.map((_, n) => n),
      "orders under " + (key || "the top level") + " are 0..n-1",
    );
  });
}

// a page as stored, less what a save always rewrites (order, which this
// change renumbers, and metadata.updated, which every outline save stamps)
function stable(item) {
  const copy = JSON.parse(JSON.stringify(item));
  delete copy.order;
  if (copy.metadata) {
    delete copy.metadata.updated;
  }
  return copy;
}

// the pages a save did not move are stored exactly as before, order aside
function assertOnlyOrderChanged(before, siteName, movedTitles) {
  const after = readItems(siteName);
  before
    .filter((item) => movedTitles.indexOf(item.title) === -1)
    .forEach((item) => {
      const now = after.find((i) => i.id === item.id);
      if (now) {
        assert.deepEqual(stable(now), stable(item), item.title + " unchanged");
      }
    });
  // the order values themselves are whole numbers
  after.forEach((i) => assert.equal(Number.isInteger(i.order), true));
}

test("order: an indent leaves no gap in the group it left", async (t) => {
  const siteName = "order-indent";
  const before = await buildOutlineSite(t, siteName);
  const by = (title) => before.find((i) => i.title === title);
  // About moves in under Home; the others are sent as they were
  const res = await save(siteName, [
    sent(by("Home")),
    sent(by("About"), { parent: by("Home").id, indent: 1, order: 0 }),
    sent(by("Contact")),
    sent(by("Parent")),
    sent(by("First child")),
    sent(by("Second child")),
  ]);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(groupOrders(siteName, null), [
    ["Home", 0],
    ["Contact", 1],
    ["Parent", 2],
  ]);
  assert.deepEqual(groupOrders(siteName, "Home"), [["About", 0]]);
  assertContiguous(siteName);
  assertOnlyOrderChanged(before, siteName, ["About"]);
});

test("order: an outdent leaves no gap among the children it left", async (t) => {
  const siteName = "order-outdent";
  const before = await buildOutlineSite(t, siteName);
  const by = (title) => before.find((i) => i.title === title);
  // First child moves out to the top level, after Parent
  const res = await save(siteName, [
    sent(by("Home")),
    sent(by("About")),
    sent(by("Contact")),
    sent(by("Parent")),
    sent(by("First child"), { parent: null, indent: 0, order: 4 }),
    sent(by("Second child")),
  ]);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(groupOrders(siteName, null), [
    ["Home", 0],
    ["About", 1],
    ["Contact", 2],
    ["Parent", 3],
    ["First child", 4],
  ]);
  assert.deepEqual(groupOrders(siteName, "Parent"), [["Second child", 0]]);
  assertContiguous(siteName);
  assertOnlyOrderChanged(before, siteName, ["First child"]);
});

test("order: deleting a parent moves its children up, numbered in its place", async (t) => {
  const siteName = "order-delete-parent";
  const before = await buildOutlineSite(t, siteName);
  const by = (title) => before.find((i) => i.title === title);
  // Parent is deleted; its children are sent as they were
  const res = await save(siteName, [
    sent(by("Home")),
    sent(by("About")),
    sent(by("Contact")),
    sent(by("Parent"), { delete: true }),
    sent(by("First child")),
    sent(by("Second child")),
  ]);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(groupOrders(siteName, null), [
    ["Home", 0],
    ["About", 1],
    ["Contact", 2],
    ["First child", 3],
    ["Second child", 4],
  ]);
  assertContiguous(siteName);
  // the children moved up (parent, indent and address follow); everything
  // else is as it was
  assertOnlyOrderChanged(before, siteName, [
    "Parent",
    "First child",
    "Second child",
  ]);
  const first = byTitle(siteName, "First child");
  assert.equal(first.parent, null);
  assert.equal(first.indent, 0);
});

test("order: deleting a page leaves no gap after it", async (t) => {
  const siteName = "order-delete-leaf";
  const before = await buildOutlineSite(t, siteName);
  const by = (title) => before.find((i) => i.title === title);
  const res = await save(siteName, [
    sent(by("Home")),
    sent(by("About"), { delete: true }),
    sent(by("Contact")),
    sent(by("Parent")),
    sent(by("First child")),
    sent(by("Second child")),
  ]);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(groupOrders(siteName, null), [
    ["Home", 0],
    ["Contact", 1],
    ["Parent", 2],
  ]);
  assert.deepEqual(groupOrders(siteName, "Parent"), [
    ["First child", 0],
    ["Second child", 1],
  ]);
  assertContiguous(siteName);
  assertOnlyOrderChanged(before, siteName, ["About"]);
});

test("order: a new page at the top takes 0 and the others follow", async (t) => {
  const siteName = "order-new-top";
  const before = await buildOutlineSite(t, siteName);
  const by = (title) => before.find((i) => i.title === title);
  // the new page is sent first with order 0, the others keep their numbers
  const res = await save(siteName, [
    newPage("brand-new", "Brand new", { order: 0 }),
    sent(by("Home")),
    sent(by("About")),
    sent(by("Contact")),
    sent(by("Parent")),
    sent(by("First child")),
    sent(by("Second child")),
  ]);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(groupOrders(siteName, null), [
    ["Brand new", 0],
    ["Home", 1],
    ["About", 2],
    ["Contact", 3],
    ["Parent", 4],
  ]);
  assertContiguous(siteName);
  assertOnlyOrderChanged(before, siteName, []);
  // the new page carries the flags the editor shows (D11)
  const made = byTitle(siteName, "Brand new");
  assert.equal(made.metadata.published, true);
  assert.equal(made.metadata.locked, false);
  assert.equal(made.metadata.hideInMenu, false);
});

test("order: a save that changes nothing leaves a contiguous outline as it was", async (t) => {
  const siteName = "order-no-change";
  const before = await buildOutlineSite(t, siteName);
  const res = await save(
    siteName,
    before.map((item) => sent(item)),
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const after = readItems(siteName);
  before.forEach((item) => {
    const now = after.find((i) => i.id === item.id);
    assert.equal(now.order, item.order, item.title + " keeps its order");
  });
  assertOnlyOrderChanged(before, siteName, []);
});

test("order: a gap left by an older save is closed by the next one", async (t) => {
  const siteName = "order-old-gap";
  await buildOutlineSite(t, siteName);
  // an outline written before this rule, with a gap and a repeat
  const file = path.join(siteDir(siteName), "site.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  const set = { Home: 0, About: 1, Contact: 10, Parent: 8 };
  manifest.items.forEach((i) => {
    if (Object.prototype.hasOwnProperty.call(set, i.title)) {
      i.order = set[i.title];
    }
  });
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  const before = readItems(siteName);
  const res = await save(
    siteName,
    before.map((item) => sent(item)),
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  // the sequence a reader saw (by order) is kept, the numbers closed up
  assert.deepEqual(groupOrders(siteName, null), [
    ["Home", 0],
    ["About", 1],
    ["Parent", 2],
    ["Contact", 3],
  ]);
  assertContiguous(siteName);
});
