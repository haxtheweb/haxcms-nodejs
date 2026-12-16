"use strict";

// haxtheweb/issues#3542 A11: a page restored from the trash opens every row
// of its history. The commit that trashed it has no page file, and a restore
// that had to use a new folder leaves older commits with the page at its old
// location; detail, compare and restore read the page from the location that
// commit's site.json gives it, or as it was just before the commit.
//
// Parity: haxcms-php OperationsNodeRevisionsTrashRestoreTest.php carries the
// same scenarios. CommonJS, node:test + node:assert/strict.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rev-trash-"));
// HAXCMS reads HAXCMS_ROOT at require time; trailing slash is required
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const saveOutline = require("../../src/siteRoutes/v1/routes/saveOutline.js");
const trashRoutes = require("../../src/siteRoutes/v1/trash.js");
const revisions = require("../../src/siteRoutes/v1/revisions.js");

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
    set() {
      return this;
    },
    setHeader() {},
    type() {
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
    query: {},
    body: Object.assign({ site: { name: siteName } }, body || {}),
  };
}

async function call(handler, siteName, body, params) {
  const res = stubRes();
  await handler(makeReq(siteName, body, params), res);
  return res;
}

// a site with one page whose content is "words", trashed by an outline save
// (Structure) and restored; blockFolder makes the restore use a new folder
async function trashAndRestore(t, siteName, blockFolder) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "rev-trash-cfg-"));
  const originalConfigDirectory = HAXCMS.configDirectory;
  HAXCMS.configDirectory = configDir;
  t.after(() => {
    HAXCMS.configDirectory = originalConfigDirectory;
    fs.removeSync(configDir);
  });
  assert.ok(await HAXCMS.createSite(siteName), "site is created");
  const site = await HAXCMS.loadSite(siteName);
  site.manifest.items = [];
  await site.manifest.save();
  t.mock.method(HAXCMS, "validateRequestToken", () => true);
  t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
  const siteDir = path.join(testRoot, "_sites", siteName);
  const readItems = () =>
    JSON.parse(fs.readFileSync(path.join(siteDir, "site.json"), "utf8")).items;
  let res = await call(saveOutline, siteName, {
    items: [
      {
        id: "a",
        title: "Alone",
        parent: null,
        indent: 0,
        order: 0,
        metadata: {},
        new: true,
        contents: "<p>Alone words</p>",
      },
    ],
  });
  assert.equal(res.statusCode, 200);
  const id = res.body.data.idMap.a;
  const before = readItems().find((i) => i.id === id);
  res = await call(saveOutline, siteName, {
    items: readItems().map((i) =>
      Object.assign({}, i, { delete: i.id === id }),
    ),
  });
  assert.equal(res.statusCode, 200);
  if (blockFolder) {
    // something else now sits in the page's old folder
    const folder = path.dirname(path.join(siteDir, before.location));
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "other.txt"), "other");
  }
  const trash = await call(trashRoutes.listTrash, siteName);
  res = await call(trashRoutes.restoreTrashItem, siteName, undefined, {
    trashId: trash.body.data.items[0].id,
  });
  assert.equal(res.body.status, 200);
  const after = readItems().find((i) => i.id === id);
  const hashes = execFileSync("git", ["log", "--format=%H"], { cwd: siteDir })
    .toString()
    .trim()
    .split("\n");
  // newest first: restore, delete, add
  return { id, before, after, hashes, siteName };
}

test("revisions: the trash restore commit and the delete commit open, with the page's content", async (t) => {
  const s = await trashAndRestore(t, "rev-trash-same", false);
  assert.equal(s.after.location, s.before.location);
  const list = await call(revisions.listItemRevisions, s.siteName, undefined, {
    idOrSlug: s.id,
  });
  assert.equal(list.statusCode, 200);
  const rows = list.body.data.revisions;
  assert.ok(rows.length >= 3, "add, delete and restore rows are listed");
  for (const row of rows) {
    const detail = await call(
      revisions.itemRevisionDetail,
      s.siteName,
      undefined,
      { idOrSlug: s.id, revisionId: row.hash },
    );
    assert.equal(detail.statusCode, 200, row.message);
    assert.match(detail.body.data.content, /Alone words/, row.message);
    const compare = await call(
      revisions.compareItemRevisions,
      s.siteName,
      undefined,
      {
        idOrSlug: s.id,
        revisionId: row.hash,
        compareRevisionId: rows[0].hash,
      },
    );
    assert.equal(compare.statusCode, 200, row.message);
  }
});

test("revisions: a page restored into a new folder still opens the rows from before", async (t) => {
  const s = await trashAndRestore(t, "rev-trash-moved", true);
  assert.notEqual(s.after.location, s.before.location);
  assert.match(s.after.location, /-restored-/);
  // the commit that added the page, when it lived in its old folder
  const added = s.hashes[2];
  const detail = await call(
    revisions.itemRevisionDetail,
    s.siteName,
    undefined,
    { idOrSlug: s.id, revisionId: added },
  );
  assert.equal(detail.statusCode, 200);
  assert.match(detail.body.data.content, /Alone words/);
  const compare = await call(
    revisions.compareItemRevisions,
    s.siteName,
    undefined,
    { idOrSlug: s.id, revisionId: added, compareRevisionId: s.hashes[0] },
  );
  assert.equal(compare.statusCode, 200);
  assert.equal(compare.body.data.contentChanged, false);
  // restoring that row writes it back to the page's current file
  const restored = await call(
    revisions.restoreItemRevision,
    s.siteName,
    {},
    { idOrSlug: s.id, revisionId: added },
  );
  assert.equal(restored.statusCode, 200);
});

test("revisions: a commit that never had the page is still a 404", async (t) => {
  const s = await trashAndRestore(t, "rev-trash-missing", false);
  // the site's first commit, from before the page existed
  const first = s.hashes[s.hashes.length - 1];
  const detail = await call(
    revisions.itemRevisionDetail,
    s.siteName,
    undefined,
    { idOrSlug: s.id, revisionId: first },
  );
  assert.equal(detail.statusCode, 404);
});
