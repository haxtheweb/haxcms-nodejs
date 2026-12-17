"use strict";

// haxtheweb/issues#3466: the site trash, slugs kept through outline saves,
// and the menu depth cap. Each test runs against a REAL site in a temp
// HAXCMS_ROOT through the routes and reads the result back from site.json,
// the page files and the trash folder on disk.
//
// Parity: haxcms-php carries the same scenarios, under the same names, in
// OperationsSiteTrashTest.php. CommonJS, node:test + node:assert/strict.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "site-trash-"));
// HAXCMS reads HAXCMS_ROOT at require time; trailing slash is required
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const saveOutline = require("../../src/siteRoutes/v1/routes/saveOutline.js");
const deleteNode = require("../../src/siteRoutes/v1/routes/deleteNode.js");
const trashRoutes = require("../../src/siteRoutes/v1/trash.js");
const {
  applyNodeDetailOperation,
} = require("../../src/lib/nodeDetailOperations.js");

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

function makeReq(siteName, body, params) {
  return {
    headers: { "x-haxcms-site-token": "site-token-under-test" },
    haxcmsSiteApiAuth: {
      authenticated: true,
      securityLevel: "authenticated-site",
      userName: "tester",
      siteName: siteName,
    },
    params: params || {},
    body: Object.assign({ site: { name: siteName } }, body || {}),
  };
}

// one site per test, with its own config folder (and so its own trash)
function context(t, siteName) {
  const ids = {};
  const real = (id) =>
    typeof id === "string" && ids[id] !== undefined ? ids[id] : id;
  const siteDir = () => path.join(testRoot, "_sites", siteName);
  const readItems = () =>
    JSON.parse(fs.readFileSync(path.join(siteDir(), "site.json"), "utf8"))
      .items;
  const byId = (id) => readItems().find((i) => i.id === real(id));
  const sent = (item, extra) =>
    Object.assign(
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
  const ctx = {
    real,
    siteDir,
    readItems,
    byId,
    trashDir: null,
    async build(settings) {
      const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "trash-cfg-"));
      const originalConfigDirectory = HAXCMS.configDirectory;
      HAXCMS.configDirectory = configDir;
      t.after(() => {
        HAXCMS.configDirectory = originalConfigDirectory;
        fs.removeSync(configDir);
      });
      assert.ok(await HAXCMS.createSite(siteName), "site is created");
      const site = await HAXCMS.loadSite(siteName);
      site.manifest.items = [];
      site.manifest.metadata.site.settings = Object.assign(
        {},
        site.manifest.metadata.site.settings || {},
        settings || {},
      );
      await site.manifest.save();
      ctx.trashDir = path.join(configDir, "trash", String(site.manifest.id));
      t.mock.method(HAXCMS, "validateRequestToken", () => true);
      t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
    },
    newPage(id, title, extra) {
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
    },
    sentAll(changes) {
      const byReal = {};
      Object.keys(changes || {}).forEach((id) => {
        byReal[real(id)] = changes[id];
      });
      return readItems().map((item) => sent(item, byReal[item.id]));
    },
    async save(items) {
      const body = items.map((item) => {
        const out = Object.assign({}, item);
        if (!item.new) {
          out.id = real(item.id);
        }
        out.parent = real(item.parent === undefined ? null : item.parent);
        return out;
      });
      const res = stubRes();
      await saveOutline(makeReq(siteName, { items: body }), res);
      if (res.body && res.body.data && res.body.data.idMap) {
        Object.assign(ids, res.body.data.idMap);
      }
      return res;
    },
    async del(id) {
      const res = stubRes();
      await deleteNode(makeReq(siteName, { node: { id: real(id) } }), res);
      return res;
    },
    async trash(route, trashId) {
      const res = stubRes();
      await trashRoutes[route](
        makeReq(siteName, {}, trashId === undefined ? {} : { trashId }),
        res,
      );
      return res;
    },
    async chain(depth) {
      const pages = [];
      for (let i = 1; i <= depth; i++) {
        pages.push(
          ctx.newPage("p" + i, "Level " + i, {
            parent: i === 1 ? null : "p" + (i - 1),
            indent: i - 1,
          }),
        );
      }
      const res = await ctx.save(pages);
      assert.equal(res.statusCode, 200);
    },
  };
  return ctx;
}

// ===========================================================================
// slugs
// ===========================================================================

test("slugs: an outline save keeps the slug of a page whose title and parent did not change", async (t) => {
  const c = context(t, "trash-slug-kept");
  await c.build({ pathauto: true });
  await c.save([
    c.newPage("a", "Lesson 1: Finding your way around HAX"),
    c.newPage("b", "Other page", { order: 1 }),
  ]);
  // a hand-set slug that does not match the title, as kits ship them
  const file = path.join(c.siteDir(), "site.json");
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.items.find((i) => i.id === c.real("a")).slug = "lesson-1";
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  // nest the other page under it: page a itself is sent unchanged
  const res = await c.save(
    c.sentAll({ b: { parent: c.real("a"), indent: 1, order: 0 } }),
  );
  assert.equal(res.statusCode, 200);
  assert.equal(c.byId("a").slug, "lesson-1");
  assert.equal(c.byId("b").slug, "lesson-1/other-page");
});

test("slugs: a changed title still regenerates the slug with pathauto on", async (t) => {
  const c = context(t, "trash-slug-renamed");
  await c.build({ pathauto: true });
  await c.save([c.newPage("a", "First title")]);
  assert.equal(c.byId("a").slug, "first-title");
  await c.save(c.sentAll({ a: { title: "Second title" } }));
  assert.equal(c.byId("a").slug, "second-title");
});

test("slugs: a page that moves under a new parent gets that parent in its slug", async (t) => {
  const c = context(t, "trash-slug-moved");
  await c.build({ pathauto: true });
  await c.save([
    c.newPage("a", "Parent"),
    c.newPage("b", "Child", { order: 1 }),
  ]);
  await c.save(c.sentAll({ b: { parent: c.real("a"), indent: 1, order: 0 } }));
  assert.equal(c.byId("b").slug, "parent/child");
});

// ===========================================================================
// depth cap
// ===========================================================================

test("depth: an outline save may nest pages 10 levels deep", async (t) => {
  const c = context(t, "trash-depth-ten");
  await c.build({ pathauto: false });
  await c.chain(10);
  assert.equal(c.readItems().length, 10);
});

test("depth: an outline save that nests a page 11 levels deep is refused and writes nothing", async (t) => {
  const c = context(t, "trash-depth-eleven");
  await c.build({ pathauto: false });
  await c.chain(10);
  const file = path.join(c.siteDir(), "site.json");
  const before = fs.readFileSync(file, "utf8");
  const res = await c.save(
    c
      .sentAll()
      .concat([
        c.newPage("p11", "Level 11", { parent: c.real("p10"), indent: 10 }),
      ]),
  );
  assert.equal(res.statusCode, 400);
  assert.equal(
    res.body.data.message,
    "Pages can be nested at most 10 levels deep",
  );
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("depth: an outline already deeper than the cap can still be saved unchanged", async (t) => {
  const c = context(t, "trash-depth-existing");
  await c.build({ pathauto: false });
  await c.chain(10);
  // made before the cap: two more levels written straight to site.json
  const file = path.join(c.siteDir(), "site.json");
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  [11, 12].forEach((level) => {
    const item = Object.assign({}, raw.items[0], {
      id: "p" + level,
      title: "Level " + level,
      parent: level === 11 ? c.real("p10") : "p11",
      indent: level - 1,
      slug: "level-" + level,
      location: "pages/p" + level + "/index.html",
    });
    fs.ensureDirSync(path.join(c.siteDir(), "pages", "p" + level));
    fs.writeFileSync(
      path.join(c.siteDir(), "pages", "p" + level, "index.html"),
      "<p></p>",
    );
    raw.items.push(item);
  });
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  const res = await c.save(c.sentAll({ p12: { title: "Renamed" } }));
  assert.equal(res.statusCode, 200);
  assert.equal(c.byId("p12").title, "Renamed");
});

test("depth: indenting a page past 10 levels with page details is refused", async (t) => {
  const c = context(t, "trash-depth-indent");
  await c.build({ pathauto: false });
  await c.chain(10);
  await c.save(
    c.sentAll().concat([
      c.newPage("s", "Sibling", {
        parent: c.real("p9"),
        indent: 9,
        order: 1,
      }),
    ]),
  );
  const site = await HAXCMS.loadSite("trash-depth-indent");
  await assert.rejects(
    applyNodeDetailOperation(site, c.real("s"), { operation: "indent" }),
    (e) => e.status === 400 || e.statusCode === 400,
  );
  assert.equal(c.byId("s").parent, c.real("p9"));
});

// ===========================================================================
// trash
// ===========================================================================

test("trash: a page deleted by an outline save moves to the trash, outside the site", async (t) => {
  const c = context(t, "trash-outline-delete");
  await c.build({ pathauto: false });
  await c.save([
    c.newPage("a", "Keep"),
    c.newPage("b", "Gone", { order: 1, contents: "<p>Deleted words</p>" }),
  ]);
  const location = c.byId("b").location;
  const res = await c.save(c.sentAll({ b: { delete: true } }));
  assert.equal(res.statusCode, 200);
  assert.equal(c.byId("b"), undefined);
  assert.equal(fs.existsSync(path.join(c.siteDir(), location)), false);
  const trashed = res.body.data.trashed;
  assert.ok(trashed[c.real("b")]);
  const entry = path.join(c.trashDir, trashed[c.real("b")]);
  assert.match(
    fs.readFileSync(path.join(entry, "page", "index.html"), "utf8"),
    /Deleted words/,
  );
  const record = JSON.parse(
    fs.readFileSync(path.join(entry, "entry.json"), "utf8"),
  );
  assert.equal(record.via, "saveOutline");
  assert.equal(record.item.id, c.real("b"));
});

test("trash: deleting a parent in an outline save moves its children up and trashes only the parent", async (t) => {
  const c = context(t, "trash-outline-parent");
  await c.build({ pathauto: false });
  await c.save([
    c.newPage("a", "Parent"),
    c.newPage("c", "Child", { parent: "a", indent: 1 }),
  ]);
  const res = await c.save(c.sentAll({ a: { delete: true } }));
  assert.equal(c.byId("a"), undefined);
  assert.equal(c.byId("c").parent, null);
  assert.deepEqual(Object.keys(res.body.data.trashed), [c.real("a")]);
});

test("trash: deleteNode moves the page to the trash and answers with the entry id", async (t) => {
  const c = context(t, "trash-delete-node");
  await c.build({ pathauto: false });
  await c.save([c.newPage("a", "Alone")]);
  const location = c.byId("a").location;
  const res = await c.del("a");
  assert.equal(res.body.status, 200);
  assert.equal(typeof res.body.trashId, "string");
  assert.equal(fs.existsSync(path.join(c.siteDir(), location)), false);
  assert.ok(fs.existsSync(path.join(c.trashDir, res.body.trashId, "page")));
});

test("trash: listTrash shows deleted pages, newest first", async (t) => {
  const c = context(t, "trash-list");
  await c.build({ pathauto: false });
  await c.save([c.newPage("a", "Alone")]);
  const deleted = await c.del("a");
  const res = await c.trash("listTrash");
  assert.equal(res.body.status, 200);
  assert.equal(res.body.data.items.length, 1);
  const entry = res.body.data.items[0];
  assert.equal(entry.id, deleted.body.trashId);
  assert.equal(entry.itemId, c.real("a"));
  assert.equal(entry.title, "Alone");
  assert.equal(entry.via, "deleteNode");
});

test("trash: restoring puts the page back under its parent with its content and removes the entry", async (t) => {
  const c = context(t, "trash-restore");
  await c.build({ pathauto: false });
  await c.save([
    c.newPage("a", "Parent"),
    c.newPage("b", "Child", {
      parent: "a",
      indent: 1,
      contents: "<p>Child words</p>",
    }),
    c.newPage("c", "Sibling", { parent: "a", indent: 1, order: 1 }),
  ]);
  const deleted = await c.del("b");
  const res = await c.trash("restoreTrashItem", deleted.body.trashId);
  assert.equal(res.body.status, 200);
  const restored = c.byId("b");
  assert.equal(restored.parent, c.real("a"));
  // back in its previous place: first, with its sibling after it
  assert.equal(parseInt(restored.order), 0);
  assert.equal(parseInt(c.byId("c").order), 1);
  assert.match(
    fs.readFileSync(path.join(c.siteDir(), restored.location), "utf8"),
    /Child words/,
  );
  assert.equal(
    fs.existsSync(path.join(c.trashDir, deleted.body.trashId)),
    false,
  );
});

// haxtheweb/issues#3546: a restored page came back as the last sibling
test("trash: a restored page takes its previous place among its siblings", async (t) => {
  const c = context(t, "trash-restore-place");
  await c.build({ pathauto: false });
  await c.save([
    c.newPage("a", "One", { order: 0 }),
    c.newPage("b", "Two", { order: 1 }),
    c.newPage("c", "Three", { order: 2 }),
    c.newPage("d", "Four", { order: 3 }),
  ]);
  const deleted = await c.del("b");
  const res = await c.trash("restoreTrashItem", deleted.body.trashId);
  assert.equal(res.body.status, 200);
  const sequence = ["a", "b", "c", "d"]
    .map((id) => c.byId(id))
    .sort((x, y) => parseInt(x.order) - parseInt(y.order))
    .map((item) => item.title);
  assert.deepEqual(sequence, ["One", "Two", "Three", "Four"]);
  // no two siblings share an order
  const orders = ["a", "b", "c", "d"].map((id) => parseInt(c.byId(id).order));
  assert.equal(new Set(orders).size, 4);
});

test("trash: a restored page whose old place is past the end goes last", async (t) => {
  const c = context(t, "trash-restore-end");
  await c.build({ pathauto: false });
  await c.save([
    c.newPage("a", "One", { order: 0 }),
    c.newPage("b", "Two", { order: 1 }),
    c.newPage("c", "Three", { order: 2 }),
  ]);
  const deleted = await c.del("c");
  await c.del("b");
  const res = await c.trash("restoreTrashItem", deleted.body.trashId);
  assert.equal(res.body.status, 200);
  assert.ok(parseInt(c.byId("c").order) > parseInt(c.byId("a").order));
});

test("trash: a page whose parent is gone is restored at the top level", async (t) => {
  const c = context(t, "trash-restore-orphan");
  await c.build({ pathauto: false });
  await c.save([
    c.newPage("a", "Parent"),
    c.newPage("b", "Child", { parent: "a", indent: 1 }),
  ]);
  const deleted = await c.del("b");
  await c.del("a");
  const res = await c.trash("restoreTrashItem", deleted.body.trashId);
  assert.equal(res.body.status, 200);
  assert.equal(c.byId("b").parent, null);
});

test("trash: a restored page whose slug was taken gets a unique one", async (t) => {
  const c = context(t, "trash-restore-slug");
  await c.build({ pathauto: false });
  await c.save([c.newPage("a", "Same", { slug: "same" })]);
  const deleted = await c.del("a");
  await c.save([c.newPage("n", "Same", { slug: "same" })]);
  await c.trash("restoreTrashItem", deleted.body.trashId);
  assert.equal(c.byId("n").slug, "same");
  assert.notEqual(c.byId("a").slug, "same");
});

test("trash: an unknown or malformed entry id is a 404 and touches nothing", async (t) => {
  const c = context(t, "trash-unknown");
  await c.build({ pathauto: false });
  for (const id of ["nope", "../site-uuid", ""]) {
    let res = await c.trash("restoreTrashItem", id);
    assert.equal(res.statusCode, 404);
    res = await c.trash("purgeTrashItem", id);
    assert.equal(res.statusCode, 404);
  }
});

test("trash: purging deletes one entry for good, emptying deletes them all", async (t) => {
  const c = context(t, "trash-purge");
  await c.build({ pathauto: false });
  await c.save([
    c.newPage("a", "One"),
    c.newPage("b", "Two", { order: 1 }),
    c.newPage("c", "Three", { order: 2 }),
  ]);
  const first = await c.del("a");
  await c.del("b");
  await c.del("c");
  let res = await c.trash("purgeTrashItem", first.body.trashId);
  assert.equal(res.body.status, 200);
  assert.equal((await c.trash("listTrash")).body.data.items.length, 2);
  res = await c.trash("emptyTrash");
  assert.equal(res.body.data.purged, 2);
  assert.equal((await c.trash("listTrash")).body.data.items.length, 0);
});

test("trash: entries older than 30 days are purged", async (t) => {
  const c = context(t, "trash-expired");
  await c.build({ pathauto: false });
  await c.save([c.newPage("a", "Old")]);
  const deleted = await c.del("a");
  const file = path.join(c.trashDir, deleted.body.trashId, "entry.json");
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  record.deletedAt = Math.floor(Date.now() / 1000) - 31 * 86400;
  fs.writeFileSync(file, JSON.stringify(record));
  assert.equal((await c.trash("listTrash")).body.data.items.length, 0);
  assert.equal(
    fs.existsSync(path.join(c.trashDir, deleted.body.trashId)),
    false,
  );
});
