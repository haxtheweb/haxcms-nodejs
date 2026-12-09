"use strict";

// saveOutline failures (haxtheweb/issues#3114). Saving per item used to
// write site.json after every page, so whatever failed part-way through a
// request, the outline as far as it got was already saved. Batching the
// writes must not change that:
//   - a crash or rejection in the content or delete phase leaves the whole
//     new structure saved (it is written once, as a checkpoint, after the
//     structure pass)
//   - a crash during the structure pass leaves the pages before it saved
// and siblings that share an order keep the order the request sent them in,
// so where a page lands never depends on how the save ran.
//
// Runs the REAL saveOutline route against a REAL site, as
// save-outline-batching.test.cjs does. CommonJS, globalThis, no optional
// chaining, node:test + node:assert/strict.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "saveoutline-fail-"));
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS, HAXCMSSite } = require("../../src/lib/HAXCMS.js");
const JSONOutlineSchemaItem = require("../../src/lib/JSONOutlineSchemaItem.js");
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
    path.join(os.tmpdir(), "saveoutline-fail-config-"),
  );
  const originalConfigDirectory = HAXCMS.configDirectory;
  HAXCMS.configDirectory = tmpDir;
  t.after(() => {
    HAXCMS.configDirectory = originalConfigDirectory;
    fs.removeSync(tmpDir);
  });
}

function mockAuth(t) {
  t.mock.method(HAXCMS, "validateRequestToken", () => true);
  t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
}

function makeReq(siteName, items) {
  return {
    headers: { "x-haxcms-site-token": "token" },
    haxcmsSiteApiAuth: {
      authenticated: true,
      securityLevel: "authenticated-site",
      userName: "tester",
      siteName: siteName,
    },
    body: { site: { name: siteName }, items: items },
  };
}

// a site with pages A, B, C at the top level and A1, A2 under A
async function buildSite(t, siteName) {
  useTempConfigDirectory(t);
  mockAuth(t);
  assert.ok(await HAXCMS.createSite(siteName), "site is created");
  const res = stubRes();
  const page = (id, title, parent, order, indent) => ({
    id: id,
    title: title,
    parent: parent,
    indent: indent,
    order: order,
    metadata: {},
    contents: "<p>" + title + "</p>",
    new: true,
  });
  await saveOutline(
    makeReq(siteName, [
      page("a", "A", null, 0, 0),
      page("a1", "A1", "a", 0, 1),
      page("a2", "A2", "a", 1, 1),
      page("b", "B", null, 1, 0),
      page("c", "C", null, 2, 0),
    ]),
    res,
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  // drop the boilerplate page createSite adds, so only A..C remain
  const site = await HAXCMS.loadSite(siteName);
  const keep = ["A", "A1", "A2", "B", "C"];
  site.manifest.items = site.manifest.items.filter(
    (i) => keep.indexOf(i.title) !== -1,
  );
  await site.manifest.save();
  return site;
}

const byTitle = (site, title) =>
  site.manifest.items.find((i) => i.title === title);

// an edit: every page renamed, C moved first, a new page D after B and a
// new page E under it, A2 gets new contents
function editRequest(site) {
  const sent = (title, extra) =>
    Object.assign(
      {
        id: byTitle(site, title).id,
        title: title + " edited",
        parent: byTitle(site, title).parent,
        indent: byTitle(site, title).indent,
        order: byTitle(site, title).order,
        metadata: {},
      },
      extra || {},
    );
  return [
    sent("C", { order: 0 }),
    sent("A", { order: 1 }),
    sent("A1"),
    sent("A2", { contents: "<p>A2 new contents</p>" }),
    sent("B", { order: 2 }),
    {
      id: "client-d",
      title: "D",
      parent: null,
      indent: 0,
      order: 3,
      metadata: {},
      contents: "<p>D</p>",
      new: true,
    },
    {
      id: "client-e",
      title: "E",
      parent: "client-d",
      indent: 1,
      order: 0,
      metadata: {},
      contents: "<p>E</p>",
      new: true,
    },
  ];
}

// the outline in site.json on disk, as "title<parent" in tree order
function savedTree(siteName) {
  const file = path.join(testRoot, "_sites", siteName, "site.json");
  const items = JSON.parse(fs.readFileSync(file, "utf8")).items;
  const title = (id) => {
    const found = items.find((i) => i.id === id);
    return found ? found.title : "root";
  };
  const out = [];
  const walk = (parent) =>
    items
      .map((item, position) => ({ item, position }))
      .filter((x) => (x.item.parent || null) === parent)
      .sort((x, y) => x.item.order - y.item.order || x.position - y.position)
      .forEach((x) => {
        out.push(x.item.title + "<" + title(x.item.parent));
        walk(x.item.id);
      });
  walk(null);
  return out;
}

const EDITED = [
  "C edited<root",
  "A edited<root",
  "A1 edited<A edited",
  "A2 edited<A edited",
  "B edited<root",
  "D<root",
  "E<D",
];

async function run(t, site, items) {
  t.mock.method(HAXCMS, "loadSite", async () => site);
  const res = stubRes();
  let thrown = null;
  try {
    await saveOutline(makeReq(site.manifest.metadata.site.name, items), res);
  } catch (e) {
    thrown = e;
  }
  return { res, thrown };
}

test("a saved edit lands as sent", async (t) => {
  const site = await buildSite(t, "fail-ok");
  const { res, thrown } = await run(t, site, editRequest(site));
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(savedTree("fail-ok"), EDITED);
});

test("a crash writing page contents still leaves the new structure saved", async (t) => {
  const site = await buildSite(t, "fail-content-crash");
  let writes = 0;
  const write = JSONOutlineSchemaItem.prototype.writeLocation;
  t.mock.method(
    JSONOutlineSchemaItem.prototype,
    "writeLocation",
    async function (...args) {
      writes++;
      if (writes === 2) {
        throw new Error("disk failure");
      }
      return write.apply(this, args);
    },
  );
  const { thrown } = await run(t, site, editRequest(site));
  assert.ok(thrown, "the failure is reported");
  assert.deepEqual(savedTree("fail-content-crash"), EDITED);
});

test("a rejected page in the content phase still leaves the new structure saved", async (t) => {
  const site = await buildSite(t, "fail-content-400");
  const items = editRequest(site);
  items[4].contents = "just text, no markup";
  const { res, thrown } = await run(t, site, items);
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 400);
  assert.deepEqual(savedTree("fail-content-400"), EDITED);
});

test("a crash while deleting still leaves the new structure saved", async (t) => {
  const site = await buildSite(t, "fail-delete-crash");
  const items = editRequest(site);
  items[4].delete = true;
  t.mock.method(HAXCMSSite.prototype, "deleteNode", async () => {
    throw new Error("disk failure");
  });
  const { thrown } = await run(t, site, items);
  assert.ok(thrown, "the failure is reported");
  assert.deepEqual(savedTree("fail-delete-crash"), EDITED);
});

test("a crash in the structure pass leaves the pages before it saved", async (t) => {
  const site = await buildSite(t, "fail-structure-crash");
  // E is the second new page: creating its folder fails
  let copies = 0;
  const copy = HAXCMS.recurseCopy.bind(HAXCMS);
  t.mock.method(HAXCMS, "recurseCopy", async (...args) => {
    copies++;
    if (copies === 2) {
      throw new Error("disk failure");
    }
    return copy(...args);
  });
  const { thrown } = await run(t, site, editRequest(site));
  assert.ok(thrown, "the failure is reported");
  const tree = savedTree("fail-structure-crash");
  // every page before E was saved as sent; E was not
  assert.ok(tree.indexOf("D<root") !== -1, JSON.stringify(tree));
  assert.ok(tree.indexOf("B edited<root") !== -1, JSON.stringify(tree));
  assert.ok(tree.indexOf("A2 edited<A edited") !== -1, JSON.stringify(tree));
  assert.equal(
    tree.some((x) => x.indexOf("E<") === 0),
    false,
  );
});

test("siblings that share an order keep the order they were sent in", async (t) => {
  const site = await buildSite(t, "fail-ties");
  // B and C both at order 1, sent C first, then B; A1 and A2 both at 0,
  // sent A2 first
  const items = [
    {
      id: byTitle(site, "A").id,
      title: "A",
      parent: null,
      indent: 0,
      order: 0,
      metadata: {},
    },
    {
      id: byTitle(site, "A2").id,
      title: "A2",
      parent: byTitle(site, "A").id,
      indent: 1,
      order: 0,
      metadata: {},
    },
    {
      id: byTitle(site, "A1").id,
      title: "A1",
      parent: byTitle(site, "A").id,
      indent: 1,
      order: 0,
      metadata: {},
    },
    {
      id: byTitle(site, "C").id,
      title: "C",
      parent: null,
      indent: 0,
      order: 1,
      metadata: {},
    },
    {
      id: byTitle(site, "B").id,
      title: "B",
      parent: null,
      indent: 0,
      order: 1,
      metadata: {},
    },
  ];
  const { res } = await run(t, site, items);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(savedTree("fail-ties"), [
    "A<root",
    "A2<A",
    "A1<A",
    "C<root",
    "B<root",
  ]);
});

// the remaining early returns in the content phase: each one stops the
// request with an error and, like per-item saving, leaves the whole new
// structure saved (the duplicate request is the last item, so every
// earlier page and its contents are already in place)
function withDuplicate(site, duplicate) {
  const items = editRequest(site);
  items.push({
    id: "client-copy",
    title: "Copy",
    parent: null,
    indent: 0,
    order: 4,
    metadata: {},
    duplicate: duplicate,
    new: true,
  });
  return items;
}

const EDITED_WITH_COPY = EDITED.concat(["Copy<root"]);

test("a duplicate of a page that does not exist is a 400 that keeps the new structure", async (t) => {
  const site = await buildSite(t, "fail-dup-source");
  const { res, thrown } = await run(t, site, withDuplicate(site, "missing"));
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.data.message, "invalid duplicate source");
  assert.deepEqual(savedTree("fail-dup-source"), EDITED_WITH_COPY);
});

test("a duplicate of a page without HTML contents is a 400 that keeps the new structure", async (t) => {
  const site = await buildSite(t, "fail-dup-content");
  const source = byTitle(site, "B");
  fs.writeFileSync(
    path.join(site.siteDirectory, source.location),
    "plain text, no markup",
  );
  const { res, thrown } = await run(t, site, withDuplicate(site, source.id));
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.data.message, "invalid duplicate content");
  assert.deepEqual(savedTree("fail-dup-content"), EDITED_WITH_COPY);
});

test("contents that cannot be written are a 500 that keeps the new structure", async (t) => {
  const site = await buildSite(t, "fail-write-contents");
  // A2's new contents are the first write
  t.mock.method(
    JSONOutlineSchemaItem.prototype,
    "writeLocation",
    async () => false,
  );
  const { res, thrown } = await run(t, site, editRequest(site));
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.data.message, "failed to write");
  assert.deepEqual(savedTree("fail-write-contents"), EDITED);
});

test("a duplicate that cannot be written is a 500 that keeps the new structure", async (t) => {
  const site = await buildSite(t, "fail-write-dup");
  // writes in request order: A2, D and E contents, then the duplicate
  let writes = 0;
  const write = JSONOutlineSchemaItem.prototype.writeLocation;
  t.mock.method(
    JSONOutlineSchemaItem.prototype,
    "writeLocation",
    async function (...args) {
      writes++;
      if (writes === 4) {
        return false;
      }
      return write.apply(this, args);
    },
  );
  const { res, thrown } = await run(
    t,
    site,
    withDuplicate(site, byTitle(site, "B").id),
  );
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.data.message, "failed to write");
  assert.equal(writes, 4);
  assert.deepEqual(savedTree("fail-write-dup"), EDITED_WITH_COPY);
});

test("a site.json write that fails is not retried and leaves the feeds alone", async (t) => {
  const site = await buildSite(t, "fail-manifest-write");
  const dir = path.join(testRoot, "_sites", "fail-manifest-write");
  const siteJsonBefore = fs.readFileSync(path.join(dir, "site.json"), "utf8");
  const rssBefore = fs.readFileSync(path.join(dir, "rss.xml"), "utf8");
  let saves = 0;
  t.mock.method(site.manifest, "save", async () => {
    saves++;
    throw new Error("disk failure");
  });
  const { thrown } = await run(t, site, editRequest(site));
  assert.ok(thrown, "the failure is reported");
  // per-item saving failed on its first write and wrote nothing else
  assert.equal(saves, 1, "the failed write is not retried");
  assert.equal(
    fs.readFileSync(path.join(dir, "site.json"), "utf8"),
    siteJsonBefore,
  );
  assert.equal(fs.readFileSync(path.join(dir, "rss.xml"), "utf8"), rssBefore);
});

// haxtheweb/issues#3186: managed files are written only when they change,
// keep owner content outside their managed blocks, and can never fail an
// outline save.
const MANAGED_FILES = [
  ".htaccess",
  "build.js",
  "build-haxcms.js",
  "assets/upgrade-browser.html",
  "index.html",
  "ghpages.html",
  "404.html",
  "push-manifest.json",
  "robots.txt",
  ".well-known/security.txt",
  ".well-known/api-catalog",
  "browserconfig.xml",
  "manifest.json",
  "offline.html",
  "web-dev-server.haxcms.config.cjs",
  "package.json",
  "imsmanifest.xml",
  "files/.htaccess",
  "AGENTS.md",
  "index.php",
];

test("an outline save rewrites only content-driven managed files", async (t) => {
  const site = await buildSite(t, "managed-unchanged");
  const dir = path.join(testRoot, "_sites", "managed-unchanged");
  const written = [];
  const seen = [];
  const writeFileSync = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", function (file, ...rest) {
    const relative = path.relative(dir, String(file)).split(path.sep).join("/");
    seen.push(relative);
    if (MANAGED_FILES.indexOf(relative) !== -1) {
      written.push(relative);
    }
    return writeFileSync.call(this, file, ...rest);
  });
  const { res, thrown } = await run(t, site, editRequest(site));
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(savedTree("managed-unchanged"), EDITED);
  // settings did not change, so no settings-driven or static file is
  // rewritten (service-worker.js tracks content and is not listed here)
  assert.deepEqual(written, []);
  // the spy is live: the outline itself was written through it (to the
  // temp file JSONOutlineSchema.writeFileAtomic renames over site.json)
  assert.ok(
    seen.some((name) => /^\.site\.json\.[0-9a-f]+\.tmp$/.test(name)),
    "site.json write observed",
  );
});

test("an outline save keeps owner content outside managed blocks", async (t) => {
  const site = await buildSite(t, "managed-owner");
  const dir = path.join(testRoot, "_sites", "managed-owner");
  const ownerRule = "\n# owner: custom redirect\nRedirect 301 /old /new\n";
  const ownerNote = "\nNever edit pages under legal/.\n";
  fs.appendFileSync(path.join(dir, ".htaccess"), ownerRule);
  fs.appendFileSync(path.join(dir, "AGENTS.md"), ownerNote);
  const { res, thrown } = await run(t, site, editRequest(site));
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const htaccess = fs.readFileSync(path.join(dir, ".htaccess"), "utf8");
  const agents = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
  assert.ok(htaccess.endsWith(ownerRule), "owner .htaccess rules kept");
  assert.ok(agents.endsWith(ownerNote), "owner AGENTS.md notes kept");
  assert.equal(htaccess.split("# BEGIN HAXcms managed").length - 1, 1);
  assert.equal(agents.split("<!-- haxcms:managed:start -->").length - 1, 1);
});

test("a managed file that fails to render never fails the outline save", async (t) => {
  const site = await buildSite(t, "managed-render-fail");
  const dir = path.join(testRoot, "_sites", "managed-render-fail");
  const robotsBefore = fs.readFileSync(path.join(dir, "robots.txt"), "utf8");
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", function (file, ...rest) {
    const name = String(file);
    if (name.indexOf("boilerplate") !== -1 && name.endsWith("robots.txt")) {
      throw new Error("template read failure");
    }
    return readFileSync.call(this, file, ...rest);
  });
  const { res, thrown } = await run(t, site, editRequest(site));
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(savedTree("managed-render-fail"), EDITED);
  assert.equal(
    readFileSync.call(fs, path.join(dir, "robots.txt"), "utf8"),
    robotsBefore,
    "the site's copy is left alone",
  );
});

// a page file that is not a plain file inside the site: both backends give
// the same answer for the same site on disk (haxcms-php
// OperationsSaveOutlineFailureTest mirrors these). A page file may not be
// a symlink, and its real path must be inside the site
function pageFile(site, title) {
  return path.join(site.siteDirectory, byTitle(site, title).location);
}

test("a page file that is a symlink is a 400 invalid write target, and what it points at is untouched", async (t) => {
  const site = await buildSite(t, "fail-link-file");
  const a2 = pageFile(site, "A2");
  const b = pageFile(site, "B");
  const before = fs.readFileSync(b, "utf8");
  fs.removeSync(a2);
  fs.symlinkSync(b, a2);
  const { res, thrown } = await run(t, site, editRequest(site));
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.data.message, "invalid write target");
  assert.equal(fs.readFileSync(b, "utf8"), before);
  assert.deepEqual(savedTree("fail-link-file"), EDITED);
});

test("a page folder linked out of the site is a 400 invalid write target, and the outside file is untouched", async (t) => {
  const site = await buildSite(t, "fail-link-out");
  const a2 = pageFile(site, "A2");
  const outside = fs.mkdtempSync(
    path.join(os.tmpdir(), "saveoutline-outside-"),
  );
  t.after(() => fs.removeSync(outside));
  fs.writeFileSync(path.join(outside, path.basename(a2)), "<p>outside</p>");
  fs.removeSync(path.dirname(a2));
  fs.symlinkSync(outside, path.dirname(a2));
  const { res, thrown } = await run(t, site, editRequest(site));
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.data.message, "invalid write target");
  assert.equal(
    fs.readFileSync(path.join(outside, path.basename(a2)), "utf8"),
    "<p>outside</p>",
  );
  assert.deepEqual(savedTree("fail-link-out"), EDITED);
});

test("a page folder linked to another page's folder inside the site still saves", async (t) => {
  const site = await buildSite(t, "link-in");
  const a2 = pageFile(site, "A2");
  fs.removeSync(path.dirname(a2));
  fs.symlinkSync(path.dirname(pageFile(site, "B")), path.dirname(a2));
  const { res, thrown } = await run(t, site, editRequest(site));
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(savedTree("link-in"), EDITED);
});

test("a duplicate of a page whose file is a folder is a 400 invalid duplicate content", async (t) => {
  const site = await buildSite(t, "fail-dup-folder");
  const b = pageFile(site, "B");
  const items = withDuplicate(site, byTitle(site, "B").id);
  // the copy goes first, so the duplicate is read before B is checked
  items.unshift(items.pop());
  fs.removeSync(b);
  fs.mkdirSync(b);
  const { res, thrown } = await run(t, site, items);
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.data.message, "invalid duplicate content");
  assert.deepEqual(savedTree("fail-dup-folder"), EDITED_WITH_COPY);
});

test("getPageContent reads a page file that is a folder as no content", async (t) => {
  const site = await buildSite(t, "content-folder");
  const b = pageFile(site, "B");
  fs.removeSync(b);
  fs.mkdirSync(b);
  assert.equal(await site.getPageContent(byTitle(site, "B")), "");
});

// a save never changes where an existing page's file is. A page the save
// sends whose stored location the outline cannot write (not a path under
// pages/ or content/) is a 400 before anything is written: carrying on gave
// the page a new location with no file, so site.json stopped pointing at
// its content (haxcms-php OperationsSaveOutlineFailureTest mirrors these)
async function moveStoredLocation(site, title, location) {
  const page = byTitle(site, title);
  const from = path.join(site.siteDirectory, page.location);
  const to = path.join(site.siteDirectory, location);
  fs.ensureDirSync(path.dirname(to));
  fs.moveSync(from, to);
  page.location = location;
  await site.manifest.save();
  return to;
}

const siteJson = (siteName) =>
  fs.readFileSync(path.join(testRoot, "_sites", siteName, "site.json"), "utf8");

const pageFolders = (site) =>
  fs.readdirSync(path.join(site.siteDirectory, "pages")).sort();

for (const stored of ["docs/a2/index.html", "a2.html", "pages/../a2.html"]) {
  test(`a sent page stored at ${stored} is a 400 invalid page location, and nothing changes`, async (t) => {
    const name = "fail-stored-" + stored.replace(/[^a-z0-9]/g, "");
    const site = await buildSite(t, name);
    const file = await moveStoredLocation(site, "A2", stored);
    const before = siteJson(name);
    const folders = pageFolders(site);
    const { res, thrown } = await run(t, site, editRequest(site));
    assert.equal(thrown, null);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, "invalid page location");
    assert.equal(siteJson(name), before);
    assert.deepEqual(pageFolders(site), folders);
    assert.equal(fs.readFileSync(file, "utf8").includes("A2"), true);
    assert.equal(byTitle(site, "A2").location, stored);
  });
}

test("deleting a page with a stored location the outline cannot write is the same 400", async (t) => {
  const site = await buildSite(t, "fail-stored-delete");
  const file = await moveStoredLocation(site, "A2", "docs/a2/index.html");
  const before = siteJson("fail-stored-delete");
  const { res } = await run(t, site, [
    { id: byTitle(site, "A2").id, delete: true },
  ]);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.data.message, "invalid page location");
  assert.equal(siteJson("fail-stored-delete"), before);
  assert.equal(fs.existsSync(file), true);
});

test("a page the save does not send keeps its stored location, whatever it is", async (t) => {
  const site = await buildSite(t, "fail-stored-unsent");
  const file = await moveStoredLocation(site, "A2", "docs/a2/index.html");
  const b = byTitle(site, "B");
  const { res, thrown } = await run(t, site, [
    {
      id: b.id,
      title: "B edited",
      parent: null,
      indent: 0,
      order: b.order,
      metadata: {},
    },
  ]);
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const saved = JSON.parse(siteJson("fail-stored-unsent")).items;
  assert.equal(
    saved.find((i) => i.title === "A2").location,
    "docs/a2/index.html",
  );
  assert.equal(
    saved.some((i) => i.title === "B edited"),
    true,
  );
  assert.equal(fs.existsSync(file), true);
});

test("a page stored flat under pages/ still saves and keeps its location", async (t) => {
  const site = await buildSite(t, "fail-stored-flat");
  const file = await moveStoredLocation(site, "A2", "pages/a2.html");
  const { res, thrown } = await run(t, site, editRequest(site));
  assert.equal(thrown, null);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(savedTree("fail-stored-flat"), EDITED);
  const saved = JSON.parse(siteJson("fail-stored-flat")).items;
  assert.equal(
    saved.find((i) => i.title === "A2 edited").location,
    "pages/a2.html",
  );
  assert.equal(fs.readFileSync(file, "utf8"), "<p>A2 new contents</p>");
});

test("an order that is not a number is saved as 0, never null", async (t) => {
  const site = await buildSite(t, "fail-order-text");
  const c = byTitle(site, "C");
  for (const order of ["abc", {}, "9".repeat(400)]) {
    const { res } = await run(t, site, [
      { id: c.id, title: "C", parent: null, indent: 0, order, metadata: {} },
    ]);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const saved = JSON.parse(siteJson("fail-order-text")).items;
    assert.equal(saved.find((i) => i.title === "C").order, 0);
  }
});
