"use strict";

// Page structure history (haxtheweb/issues#3191): outline saves only change
// site.json, so listItemRevisions now also reports the commits where the
// page's outline entry changed (move, rename, publish toggle) as
// kind "structure", with before/after values in `changes`.
//
// Builds a real git repo whose site.json and page file evolve, then runs
// listItemRevisions against it (HAXCMS.loadSite mocked, as in
// revisions-routes.test.cjs).
//
// Constraints honored: CommonJS (.cjs), require(), globalThis (not window), NO
// optional chaining (explicit && guards), node:test + node:assert/strict.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const { listItemRevisions } = require("../../src/siteRoutes/v1/revisions.js");
const {
  itemSnapshot,
  diffSnapshots,
  findStructureChanges,
  readBlobs,
  forEachBlob,
} = require("../../src/lib/structureHistory.js");

function git(cwd, ...args) {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Test Author",
      "-c",
      "user.email=author@example.com",
    ].concat(args),
    { cwd: cwd, encoding: "utf8" },
  ).trim();
}

function stubRes() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      return this;
    },
    send(value) {
      this.body = value;
      return this;
    },
  };
}

function makeReq(query) {
  return {
    headers: {},
    query: query || {},
    params: { idOrSlug: "photosynthesis" },
    body: {},
    originalUrl: "/_sites/demo/x/api/v1/items/photosynthesis/revisions",
  };
}

function unit(id, title, order) {
  return {
    id: id,
    title: title,
    slug: title.toLowerCase().replace(/ /g, "-"),
    parent: null,
    order: order,
    location: "pages/" + id + "/index.html",
    metadata: {},
  };
}

// site history, newest last:
//  1 site created: Unit 1, Unit 2, Photosynthesis (under Unit 1, unpublished)
//  2 content edit of Photosynthesis (page file)
//  3 outline: Photosynthesis moved to Unit 2 and to the top
//  4 outline: Unit 2 renamed (parent renamed, page not moved)
//  5 outline: another page renamed (nothing about Photosynthesis)
//  6 outline: Photosynthesis renamed + published
//  7 content edit + slug change in the same commit
async function makeSite(t) {
  const tmpRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "revisions-structure-"),
  );
  const dir = path.join(tmpRoot, "demo");
  fs.ensureDirSync(path.join(dir, "pages", "item-p"));
  git(dir, "init", "--quiet");
  const items = {
    u1: unit("item-u1", "Unit 1 Cells", 0),
    u2: unit("item-u2", "Unit 2 Energy", 1),
    p: {
      id: "item-p",
      title: "Photosynthesis",
      slug: "photosynthesis",
      parent: "item-u1",
      order: 2,
      location: "pages/item-p/index.html",
      metadata: { published: false },
    },
  };
  const hashes = {};
  function commit(name, message) {
    fs.writeFileSync(
      path.join(dir, "site.json"),
      JSON.stringify(
        { title: "Demo", items: [items.u1, items.u2, items.p] },
        null,
        2,
      ),
    );
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "--allow-empty", "-m", message);
    hashes[name] = git(dir, "rev-parse", "HEAD");
  }
  const pageFile = path.join(dir, "pages", "item-p", "index.html");
  fs.writeFileSync(pageFile, "<p>one</p>\n");
  commit("created", "[S:siteCreate] A new journey begins: Demo (x)");
  fs.writeFileSync(pageFile, "<p>two</p>\n");
  commit(
    "edit1",
    "[H:updateItem:aaaa] Page details updated: Photosynthesis (item-p)",
  );
  items.p.parent = "item-u2";
  items.p.order = 0;
  commit("moved", "[H:updateSiteOutline:bbbb] Outline updated in bulk");
  items.u2.title = "Unit 2 Energy and Light";
  commit("parentRenamed", "[H:updateSiteOutline:cccc] Outline updated in bulk");
  items.u1.title = "Unit 1 Cells and Structure";
  commit("otherRenamed", "[H:updateSiteOutline:dddd] Outline updated in bulk");
  items.p.title = "Photosynthesis basics";
  items.p.metadata.published = true;
  commit(
    "renamedPublished",
    "[A:updateSiteOutline:eeee] Outline updated in bulk",
  );
  fs.writeFileSync(pageFile, "<p>three</p>\n");
  items.p.slug = "photosynthesis-basics";
  commit(
    "edit2",
    "[H:updateItem:ffff] Page details updated: Photosynthesis basics (item-p)",
  );

  const page = Object.assign({}, items.p, { slug: "photosynthesis" });
  const site = {
    siteDirectory: dir,
    name: "demo",
    hashes: hashes,
    manifest: {
      items: [page],
      metadata: { site: { name: "demo" } },
      async save() {},
    },
    loadNode(id) {
      return id === "item-p" ? page : null;
    },
    getPageAlternateLocation(location, extension) {
      return String(location).replace(/\.html?$/i, "." + extension);
    },
  };
  t.mock.method(HAXCMS, "loadSite", async () => site);
  t.after(() => fs.removeSync(tmpRoot));
  return site;
}

describe("listItemRevisions structure history", () => {
  test("lists content and structure commits for the page, newest first", async (t) => {
    const site = await makeSite(t);
    const res = stubRes();
    await listItemRevisions(makeReq(), res);
    assert.equal(res.statusCode, 200);
    const rows = res.body.data.revisions;
    assert.deepEqual(
      rows.map((r) => r.hash),
      [
        site.hashes.edit2,
        site.hashes.renamedPublished,
        site.hashes.moved,
        site.hashes.edit1,
        site.hashes.created,
      ],
    );
    assert.deepEqual(
      rows.map((r) => r.kind),
      ["content", "structure", "structure", "content", "content"],
    );
    assert.equal(res.body.data.total, 5);
    assert.equal(res.body.data.structureScanLimit, 300);
  });

  test("a move reports the parent by title (ids alongside) and the new position", async (t) => {
    const site = await makeSite(t);
    const res = stubRes();
    await listItemRevisions(makeReq(), res);
    const moved = res.body.data.revisions.find(
      (r) => r.hash === site.hashes.moved,
    );
    assert.deepEqual(moved.changes, [
      {
        field: "parent",
        from: "Unit 1 Cells",
        to: "Unit 2 Energy",
        fromId: "item-u1",
        toId: "item-u2",
      },
      { field: "order", from: "2", to: "0" },
    ]);
    assert.equal(moved.op, "updateSiteOutline");
    assert.equal(moved.actor, "H");
  });

  test("rename + publish in one outline save", async (t) => {
    const site = await makeSite(t);
    const res = stubRes();
    await listItemRevisions(makeReq(), res);
    const row = res.body.data.revisions.find(
      (r) => r.hash === site.hashes.renamedPublished,
    );
    assert.deepEqual(row.changes, [
      { field: "title", from: "Photosynthesis", to: "Photosynthesis basics" },
      { field: "published", from: "false", to: "true" },
    ]);
    assert.equal(row.actor, "A");
  });

  test("a renamed parent or another page changing is not this page changing", async (t) => {
    const site = await makeSite(t);
    const res = stubRes();
    await listItemRevisions(makeReq(), res);
    const hashes = res.body.data.revisions.map((r) => r.hash);
    assert.equal(hashes.indexOf(site.hashes.parentRenamed), -1);
    assert.equal(hashes.indexOf(site.hashes.otherRenamed), -1);
  });

  test("a content commit that also changed the outline entry stays content, with changes", async (t) => {
    const site = await makeSite(t);
    const res = stubRes();
    await listItemRevisions(makeReq(), res);
    const row = res.body.data.revisions[0];
    assert.equal(row.hash, site.hashes.edit2);
    assert.equal(row.kind, "content");
    assert.deepEqual(row.changes, [
      { field: "slug", from: "photosynthesis", to: "photosynthesis-basics" },
    ]);
    // content commits with no outline change carry an empty list
    const edit1 = res.body.data.revisions.find(
      (r) => r.hash === site.hashes.edit1,
    );
    assert.deepEqual(edit1.changes, []);
  });

  test("paging counts structure rows too", async (t) => {
    await makeSite(t);
    const res = stubRes();
    await listItemRevisions(
      makeReq({ "page.limit": "2", "page.offset": "1" }),
      res,
    );
    assert.equal(res.body.data.total, 5);
    assert.equal(res.body.data.count, 2);
    assert.deepEqual(
      res.body.data.revisions.map((r) => r.revisionNumber),
      [2, 3],
    );
    assert.deepEqual(
      res.body.data.revisions.map((r) => r.kind),
      ["structure", "structure"],
    );
  });
});

describe("structureHistory helpers", () => {
  test("itemSnapshot resolves the parent title and normalizes flags", () => {
    const manifest = {
      items: [
        unit("a", "Alpha", 0),
        {
          id: "b",
          title: "Beta",
          parent: "a",
          order: 1,
          metadata: { hideInMenu: true },
        },
      ],
    };
    assert.deepEqual(itemSnapshot(manifest, "b"), {
      title: "Beta",
      description: "",
      slug: "",
      parent: "Alpha",
      parentId: "a",
      order: "1",
      // a page with no published flag is published (the menu shows it)
      published: "true",
      hideInMenu: "true",
      locked: "false",
      tags: "",
      id: "b",
      siblings: ["b"],
    });
    assert.equal(itemSnapshot(manifest, "missing"), null);
    assert.equal(itemSnapshot(null, "b"), null);
  });

  // haxtheweb/issues#3542 B6: saving page tags (or the description) in
  // place only changes site.json; it is a row in the page's history too
  test("a tags or description change is reported; a list of tags reads as text", () => {
    const before = {
      items: [
        {
          id: "n",
          title: "Page",
          description: "Old",
          parent: null,
          order: 0,
          metadata: { tags: "a" },
        },
      ],
    };
    const after = {
      items: [
        {
          id: "n",
          title: "Page",
          description: "New summary",
          parent: null,
          order: 0,
          metadata: { tags: ["a", "b", 3, { x: 1 }] },
        },
      ],
    };
    assert.deepEqual(
      diffSnapshots(itemSnapshot(before, "n"), itemSnapshot(after, "n")),
      [
        { field: "description", from: "Old", to: "New summary" },
        { field: "tags", from: "a", to: "a, b, 3" },
      ],
    );
    // unset and an empty list read the same
    const none = { items: [{ id: "n", title: "P", parent: null, order: 0 }] };
    const empty = {
      items: [
        { id: "n", title: "P", parent: null, order: 0, metadata: { tags: [] } },
      ],
    };
    assert.deepEqual(
      diffSnapshots(itemSnapshot(none, "n"), itemSnapshot(empty, "n")),
      [],
    );
  });

  test("a new page with no published flag is not reported as being published", () => {
    // haxtheweb/issues#3508: pages are created without metadata.published,
    // which means published; a later explicit true is not a change
    const before = {
      items: [{ id: "n", title: "New", parent: null, order: 0 }],
    };
    const after = {
      items: [
        {
          id: "n",
          title: "New",
          parent: null,
          order: 0,
          metadata: { published: true },
        },
      ],
    };
    assert.deepEqual(
      diffSnapshots(itemSnapshot(before, "n"), itemSnapshot(after, "n")),
      [],
    );
    after.items[0].metadata.published = "false";
    assert.deepEqual(
      diffSnapshots(itemSnapshot(before, "n"), itemSnapshot(after, "n")),
      [{ field: "published", from: "true", to: "false" }],
    );
  });

  test("itemSnapshot finds a page in a revision that stored its id as a number", () => {
    // site.json written before ids were normalized to strings (haxcms-php
    // StructureHistory::itemSnapshot compares the same way)
    const manifest = {
      items: [
        { title: "No id" },
        { id: 1, title: "One", parent: null, order: 0 },
        { id: 2, title: "Two", parent: 1, order: 1 },
      ],
    };
    const snap = itemSnapshot(manifest, "2");
    assert.ok(snap, "found by its string id");
    assert.equal(snap.title, "Two");
    assert.equal(snap.parent, "One");
    assert.equal(snap.parentId, "1");
    assert.equal(itemSnapshot(manifest, "undefined"), null);
  });

  test("diffSnapshots ignores a missing side (page created or deleted)", () => {
    const snap = itemSnapshot({ items: [unit("a", "Alpha", 0)] }, "a");
    assert.deepEqual(diffSnapshots(null, snap), []);
    assert.deepEqual(diffSnapshots(snap, null), []);
    assert.deepEqual(diffSnapshots(snap, snap), []);
  });

  test("unreadable or invalid site.json versions are skipped, not fatal", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "structure-bad-"));
    t.after(() => fs.removeSync(dir));
    git(dir, "init", "--quiet");
    fs.writeFileSync(path.join(dir, "site.json"), "{ not json");
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "broken");
    const bad = git(dir, "rev-parse", "HEAD");
    fs.writeFileSync(
      path.join(dir, "site.json"),
      JSON.stringify({ items: [unit("a", "Alpha", 0)] }),
    );
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "fixed");
    const good = git(dir, "rev-parse", "HEAD");
    assert.deepEqual(await findStructureChanges(dir, "a", [good, bad]), {});
    // a hash that does not exist reads as missing
    const blobs = await readBlobs(dir, [
      good + ":site.json",
      "0000000000000000000000000000000000000000:site.json",
    ]);
    assert.ok(blobs[0] && blobs[0].length > 0);
    assert.equal(blobs[1], null);
  });
});

describe("structureHistory streaming", () => {
  // the pre-change findStructureChanges: every blob read up front
  async function referenceFindStructureChanges(dir, itemId, hashes) {
    const result = {};
    if (hashes.length < 2) {
      return result;
    }
    const blobs = await readBlobs(
      dir,
      hashes.map((hash) => hash + ":site.json"),
    );
    const parse = (blob) => {
      if (!blob) {
        return null;
      }
      try {
        const manifest = JSON.parse(blob.toString("utf8"));
        return manifest && Array.isArray(manifest.items) ? manifest : null;
      } catch {
        return null;
      }
    };
    let newer = itemSnapshot(parse(blobs[0]), itemId);
    for (let i = 1; i < hashes.length; i++) {
      const older = itemSnapshot(parse(blobs[i]), itemId);
      const changes = diffSnapshots(older, newer);
      if (changes.length) {
        result[hashes[i - 1]] = changes;
      }
      newer = older;
    }
    return result;
  }

  // a repo whose site.json versions are large enough to span many pipe
  // chunks, with titles, parents, order and flags changing over time, plus
  // a broken version
  function buildHistory(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "structure-stream-"));
    t.after(() => fs.removeSync(dir));
    git(dir, "init", "--quiet");
    const hashes = [];
    for (let c = 0; c < 40; c++) {
      let body;
      if (c === 17) {
        body = "{ broken json " + "x".repeat(70000);
      } else {
        const items = [];
        for (let i = 0; i < 600; i++) {
          items.push({
            id: "item-" + i,
            title: "Page " + i + (i === 5 ? " v" + Math.floor(c / 3) : ""),
            slug: "page-" + i,
            parent: i === 5 && c % 4 === 0 ? "item-1" : null,
            order: i === 5 ? c % 5 : i,
            location: "pages/item-" + i + "/index.html",
            description: "Description for page " + i,
            metadata: {
              published: !(i === 5 && c % 7 === 0),
              hideInMenu: i === 5 && c % 6 === 0,
            },
          });
        }
        body = JSON.stringify({ title: "Site", items: items }, null, 2);
      }
      fs.writeFileSync(path.join(dir, "site.json"), body);
      git(dir, "add", ".");
      git(dir, "commit", "--quiet", "-m", "commit " + c);
      hashes.unshift(git(dir, "rev-parse", "HEAD"));
    }
    return { dir, hashes };
  }

  test("forEachBlob yields exactly what readBlobs returns, in order", async (t) => {
    const { dir, hashes } = buildHistory(t);
    const specs = hashes.map((hash) => hash + ":site.json");
    // a missing object in the middle and at the end
    specs.splice(10, 0, "0000000000000000000000000000000000000000:site.json");
    specs.push(hashes[0] + ":does-not-exist.json");
    const expected = await readBlobs(dir, specs);
    const seen = [];
    await forEachBlob(dir, specs, (index, blob) => {
      seen.push(index);
      if (expected[index] === null) {
        assert.equal(blob, null, "spec " + index);
      } else {
        assert.ok(Buffer.isBuffer(blob), "spec " + index);
        assert.ok(blob.equals(expected[index]), "spec " + index);
      }
    });
    assert.deepEqual(
      seen,
      specs.map((_, i) => i),
    );
    assert.ok(expected[0].length > 64 * 1024, "blobs should span chunks");
  });

  test("findStructureChanges matches the read-everything version", async (t) => {
    const { dir, hashes } = buildHistory(t);
    for (const itemId of ["item-5", "item-1", "item-599", "missing"]) {
      assert.deepEqual(
        await findStructureChanges(dir, itemId, hashes),
        await referenceFindStructureChanges(dir, itemId, hashes),
        itemId,
      );
    }
    const changes = await findStructureChanges(dir, "item-5", hashes);
    assert.ok(Object.keys(changes).length > 5);
  });

  test("forEachBlob reads every spec as null when git cannot run there", async () => {
    const seen = [];
    await forEachBlob(
      path.join(os.tmpdir(), "no-such-dir-" + Date.now()),
      ["a:site.json", "b:site.json"],
      (index, blob) => seen.push([index, blob]),
    );
    assert.deepEqual(seen, [
      [0, null],
      [1, null],
    ]);
  });
});

test("a page whose order number only shifted because a sibling was added is not moved (haxtheweb/issues#3540)", () => {
  const before = {
    items: [
      { id: "a", title: "A", order: 0 },
      { id: "b", title: "B", order: 1 },
    ],
  };
  const inserted = {
    items: [
      { id: "new", title: "New", order: 0 },
      { id: "a", title: "A", order: 1 },
      { id: "b", title: "B", order: 2 },
    ],
  };
  assert.deepEqual(
    diffSnapshots(itemSnapshot(before, "b"), itemSnapshot(inserted, "b")),
    [],
  );
  // swapping A and B is still a move
  const swapped = {
    items: [
      { id: "a", title: "A", order: 1 },
      { id: "b", title: "B", order: 0 },
    ],
  };
  assert.deepEqual(
    diffSnapshots(itemSnapshot(before, "b"), itemSnapshot(swapped, "b")),
    [{ field: "order", from: "1", to: "0" }],
  );
});
