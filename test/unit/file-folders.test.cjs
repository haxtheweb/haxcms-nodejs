"use strict";

// haxtheweb/issues#3525: folders under a site's files/. Listing a folder,
// making, renaming and deleting folders, and moving files, with what names a
// moved file (pages, page and site metadata, regions, theme settings, slide
// decks) changed in the same commit, left alone, or only reported. Runs
// against a REAL site in a temp HAXCMS_ROOT.
//
// Parity: haxcms-php FileFoldersTest.php carries the same scenarios.

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "file-folders-"));
process.env.HAXCMS_ROOT = testRoot + "/";
// the file routes are rate limited per person; these tests make many calls
process.env.HAXCMS_PLUGINS = "off";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const FilesDataStore = require("../../src/lib/FilesDataStore.js");
const EntityRegistry = require("../../src/lib/EntityRegistry.js");
const JosIndexStorage = require("../../src/lib/JosIndexStorage.js");
const themeSettingsForm = require("../../src/lib/themeSettingsForm.js");
const { folderProblem } = require("../../src/lib/fileFolders.js");
const { rewriteValue } = require("../../src/lib/fileReferenceRewrite.js");
const files = require("../../src/siteRoutes/v1/files.js");
const folders = require("../../src/siteRoutes/v1/folders.js");

let count = 0;
let siteName = "";
let siteDir = "";
let ids = {};

function stubRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    send(body) {
      this.body = typeof body === "string" ? JSON.parse(body) : body;
      return this;
    },
    set(key, value) {
      this.headers[key] = value;
      return this;
    },
    setHeader(key, value) {
      this.headers[key] = value;
    },
    type() {
      return this;
    },
  };
}

// a request as app.js hands one on once the token was checked
async function call(
  handler,
  { body = {}, query = {}, params = {}, user = "u" } = {},
) {
  const res = stubRes();
  await handler(
    {
      method: "PATCH",
      headers: {},
      query: { siteName, ...query },
      params,
      body: { site: { name: siteName }, ...body },
      haxcmsSiteApiAuth: {
        authenticated: true,
        securityLevel: "authenticated-site",
        // a new person each time keeps the rate limit out of the way
        userName: `${user}${count++}`,
        siteName,
      },
      get: () => "",
    },
    res,
  );
  return { status: res.statusCode, data: (res.body && res.body.data) || {} };
}

const inSite = (file) => path.join(siteDir, file);
const readSite = () => JSON.parse(fs.readFileSync(inSite("site.json"), "utf8"));
const content = (id) =>
  fs.readFileSync(
    inSite(readSite().items.find((item) => item.id === id).location),
    "utf8",
  );
const uuidOf = async (file) => {
  const store = new FilesDataStore(await HAXCMS.loadSite(siteName));
  await store.reconcileMissingFromDisk();
  const record = store.getByPath(file);
  return record ? record.uuid : "";
};
const lastCommit = () =>
  execFileSync("git", ["log", "-1", "--format=%s"], { cwd: siteDir })
    .toString()
    .trim()
    .replace(/^\[[^\]]*\] /, "");
const move = (uuids, folder, more = {}) =>
  call(folders.updateFolder, {
    body: { operation: "move-files", files: uuids, folder, ...more },
  });
const list = async (folder) =>
  (
    await call(
      files.listFiles,
      folder === undefined ? {} : { query: { folder } },
    )
  ).data;

before(() => {
  HAXCMS.validateRequestToken = () => true;
});
after(() => fs.removeSync(testRoot));

beforeEach(async () => {
  siteName = `folders-${count++}`;
  assert.ok(await HAXCMS.createSite(siteName));
  siteDir = path.join(testRoot, "_sites", siteName);
  const site = await HAXCMS.loadSite(siteName);
  fs.emptyDirSync(inSite("files"));
  fs.outputFileSync(inSite("files/a.txt"), "aaaa");
  fs.outputFileSync(inSite("files/b.txt"), "bb");
  fs.outputFileSync(inSite("files/media/c.txt"), "ccc");
  fs.outputFileSync(inSite("files/media/deep/d.txt"), "d");
  fs.outputFileSync(inSite("files/haxcms-managed/x.txt"), "x");
  const page = (id, title, html, metadata = {}) => {
    fs.outputFileSync(inSite(`pages/${id}/index.html`), html);
    return {
      id,
      title,
      slug: id,
      location: `pages/${id}/index.html`,
      parent: null,
      indent: 0,
      order: 0,
      description: "",
      metadata,
    };
  };
  site.manifest.items = [
    page(
      "item-uses",
      "Uses it",
      '<p><a href="files/a.txt?v=1#x">A</a> <a href="./files/media/c.txt">C</a> files/a.txt in text</p>',
      { image: "files/a.txt" },
    ),
    page("item-not", "Does not", '<p><a href="files/b.txt">B</a></p>'),
  ];
  site.manifest.metadata.site.logo = "files/a.txt";
  await site.manifest.save();
  ids = { uses: "item-uses", not: "item-not" };
});

test("a folder name follows one rule, said in plain words", () => {
  for (const good of [
    "",
    "files",
    "media",
    "files/media/2026",
    "/a/b/",
    "A.b_c-1",
  ]) {
    assert.equal(folderProblem(good), "", good);
  }
  const expected = {
    ".hidden": /starts with a letter or number/,
    "a b": /starts with a letter or number/,
    "a//b": /starts with a letter or number/,
    "../x": /starts with a letter or number/,
    "a/..": /starts with a letter or number/,
    "a\\b": /starts with a letter or number/,
    "haxcms-managed/x": /kept for the files HAXcms makes/,
    ["x".repeat(65)]: /at most 64 characters/,
    "a/b/c/d/e/f/g/h/i": /at most 8 levels/,
  };
  for (const [bad, message] of Object.entries(expected)) {
    assert.match(folderProblem(bad), message, bad);
  }
  assert.match(folderProblem(5), /starts with/);
});

test("listing: the whole site as before, or one folder with the folders in it", async () => {
  const all = await list();
  assert.deepEqual(
    all.files.map((file) => file.path),
    [
      "files/a.txt",
      "files/b.txt",
      "files/media/c.txt",
      "files/media/deep/d.txt",
    ],
  );
  assert.equal("folders" in all, false);
  const top = await list("");
  assert.equal(top.folder, "files");
  assert.deepEqual(
    top.files.map((file) => file.name),
    ["a.txt", "b.txt"],
  );
  assert.deepEqual(top.folders, [
    {
      path: "files/media",
      name: "media",
      parent: "files",
      files: 2,
      folders: 1,
      size: 4,
    },
  ]);
  const media = await list("files/media");
  assert.deepEqual(
    media.files.map((file) => file.name),
    ["c.txt"],
  );
  assert.deepEqual(
    media.folders.map((folder) => folder.name),
    ["deep"],
  );
  const every = await call(folders.listSiteFolders);
  assert.deepEqual(
    every.data.folders.map((folder) => folder.path),
    ["files/media", "files/media/deep"],
  );
  for (const [folder, status] of [
    ["nowhere", 404],
    ["../pages", 404],
    ["haxcms-managed", 400],
    ["a.txt", 404],
  ]) {
    const refused = await call(files.listFiles, { query: { folder } });
    assert.equal(refused.status, status, folder);
  }
});

test("a folder is made, renamed with its files, and deleted only when empty", async () => {
  const made = await call(folders.createFolder, {
    body: { folder: "photos/2026" },
  });
  assert.equal(made.status, 200, JSON.stringify(made));
  assert.deepEqual(made.data.folder, {
    path: "files/photos/2026",
    name: "2026",
    parent: "files/photos",
    files: 0,
    folders: 0,
    size: 0,
  });
  assert.equal(lastCommit(), "Folder added: files/photos/2026");
  // git holds on to it, and it is no file of the site's
  assert.match(
    execFileSync("git", ["ls-files", "files/photos"], {
      cwd: siteDir,
    }).toString(),
    /files\/photos\/2026\/\.gitkeep/,
  );
  assert.equal((await list()).files.length, 4);
  for (const [folder, message] of [
    ["photos/2026", /already exists/],
    ["", /starts with/],
    ["bad name", /starts with/],
    ["a.txt", /file with this name already exists/],
    ["a.txt/in", /file with this name already exists/],
  ]) {
    const refused = await call(folders.createFolder, { body: { folder } });
    assert.equal(refused.status, 400, folder);
    assert.match(refused.data.message, message, folder);
  }
  // rename
  const c = await uuidOf("files/media/c.txt");
  const d = await uuidOf("files/media/deep/d.txt");
  const renamed = await call(folders.updateFolder, {
    body: { operation: "rename", folder: "files/media", newName: "course-a" },
  });
  assert.equal(renamed.status, 200, JSON.stringify(renamed));
  assert.equal(renamed.data.folder.path, "files/course-a");
  assert.equal(renamed.data.files, 2);
  assert.equal(await uuidOf("files/course-a/c.txt"), c);
  assert.equal(await uuidOf("files/course-a/deep/d.txt"), d);
  assert.equal((await list()).orphans.length, 0);
  assert.match(content(ids.uses), /href="\.\/files\/course-a\/c\.txt"/);
  assert.equal(
    lastCommit(),
    "Folder renamed: files/media -> files/course-a (1 page updated)",
  );
  for (const [folder, newName, status, message] of [
    ["course-a", "photos", 400, /already exists/],
    ["course-a", "x/y", 400, /starts with/],
    ["course-a", "haxcms-managed", 400, /kept for/],
    ["course-a", undefined, 400, /starts with/],
    ["", "x", 400, /can't be changed/],
    ["gone", "x", 404, /not found/],
  ]) {
    const refused = await call(folders.updateFolder, {
      body: { operation: "rename", folder, newName },
    });
    assert.equal(refused.status, status, `${folder} ${newName}`);
    assert.match(refused.data.message, message);
  }
  // delete
  const full = await call(folders.deleteFolder, {
    query: { folder: "photos" },
  });
  assert.equal(full.status, 409);
  assert.match(full.data.message, /Only an empty folder/);
  const gone = await call(folders.deleteFolder, {
    query: { folder: "photos/2026" },
  });
  assert.deepEqual(gone.data, { folder: "files/photos/2026", deleted: true });
  assert.equal(fs.existsSync(inSite("files/photos/2026")), false);
  assert.equal(
    (await call(folders.deleteFolder, { query: { folder: "" } })).status,
    400,
  );
});

test("a folder with an older name can be opened and renamed, but nothing new goes in", async () => {
  fs.outputFileSync(inSite("files/My Photos/e.txt"), "e");
  assert.equal((await list("My Photos")).files.length, 1);
  const refused = await move([await uuidOf("files/a.txt")], "My Photos");
  assert.equal(refused.status, 400);
  const fixed = await call(folders.updateFolder, {
    body: { operation: "rename", folder: "My Photos", newName: "my-photos" },
  });
  assert.equal(fixed.status, 200, JSON.stringify(fixed));
  assert.equal((await list("my-photos")).files.length, 1);
});

test("moving files: ids stay, everything that names them changes, in one commit", async () => {
  const site = await HAXCMS.loadSite(siteName);
  const regions = new JosIndexStorage(
    new EntityRegistry(site).getDefinition("region"),
    { site },
  );
  await regions.put(
    {
      id: "region-foot",
      title: "Footer",
      metadata: { region: "footer", visibility: "everywhere" },
      content: '<p><a href="files/a.txt">A</a></p>',
    },
    { scope: "site" },
  );
  const settings = themeSettingsForm.storageFor(site);
  await settings.write("clean-one", { values: { banner: "files/a.txt" } });
  fs.outputJsonSync(inSite("files/decks/talk/deck.json"), {
    title: "talk",
    pptx: "files/a.txt",
    slides: [{ number: 1, html: '<img src="files/a.txt" alt="">' }],
  });
  const a = await uuidOf("files/a.txt");
  const b = await uuidOf("files/b.txt");
  const pagesBefore = content(ids.uses);
  // first only what would change
  const seen = await move([a, b], "new/place", { preview: true });
  assert.equal(seen.status, 200, JSON.stringify(seen));
  assert.deepEqual(seen.data.moves, [
    { from: "files/a.txt", to: "files/new/place/a.txt" },
    { from: "files/b.txt", to: "files/new/place/b.txt" },
  ]);
  assert.deepEqual(seen.data.pages, [
    { id: ids.uses, title: "Uses it", locked: false },
    { id: ids.not, title: "Does not", locked: false },
  ]);
  assert.deepEqual(seen.data.otherPlaces, [
    { type: "site", id: "", title: "" },
    { type: "region", id: "region-foot", title: "Footer" },
    { type: "theme-settings", id: "clean-one", title: "" },
    { type: "deck", id: "files/decks/talk/deck.json", title: "" },
  ]);
  assert.equal(fs.existsSync(inSite("files/new")), false);
  assert.equal(content(ids.uses), pagesBefore);
  // then the move
  const done = await move([a, b], "new/place");
  assert.equal(done.status, 200, JSON.stringify(done));
  assert.equal(done.data.pagesUpdated, 2);
  assert.deepEqual(
    done.data.files.map((file) => [file.uuid, file.path, file.name]),
    [
      [a, "files/new/place/a.txt", "a.txt"],
      [b, "files/new/place/b.txt", "b.txt"],
    ],
  );
  assert.equal(await uuidOf("files/new/place/a.txt"), a);
  const html = content(ids.uses);
  assert.match(html, /href="files\/new\/place\/a\.txt\?v=1#x"/);
  assert.match(html, /files\/a\.txt in text/);
  const manifest = readSite();
  assert.equal(manifest.metadata.site.logo, "files/new/place/a.txt");
  const page = manifest.items.find((item) => item.id === ids.uses);
  assert.equal(page.metadata.image, "files/new/place/a.txt");
  assert.ok(page.metadata.files.includes(a), "used in: still the same file");
  assert.match(
    regions.get("region-foot", { scope: "site" }).content,
    /files\/new\/place\/a\.txt/,
  );
  assert.equal(
    settings.read("clean-one").values.banner,
    "files/new/place/a.txt",
  );
  const deck = fs.readJsonSync(inSite("files/decks/talk/deck.json"));
  assert.equal(deck.pptx, "files/new/place/a.txt");
  assert.match(deck.slides[0].html, /src="files\/new\/place\/a\.txt"/);
  assert.equal(
    lastCommit(),
    "2 files moved to files/new/place (2 pages updated)",
  );
  assert.equal(
    execFileSync("git", ["status", "--porcelain"], { cwd: siteDir }).toString(),
    "",
  );
});

test("moving can leave what names the file alone, and says which pages those are", async () => {
  const a = await uuidOf("files/a.txt");
  const html = content(ids.uses);
  const res = await move([a], "media", { updateReferences: false });
  assert.equal(res.status, 200);
  assert.equal(res.data.referencesUpdated, false);
  assert.equal(res.data.pagesUpdated, 0);
  assert.deepEqual(
    res.data.pages.map((page) => page.id),
    [ids.uses],
  );
  assert.equal(content(ids.uses), html);
  assert.equal(readSite().metadata.site.logo, "files/a.txt");
});

test("a locked page or a taken name refuses the move, and nothing changes", async () => {
  const site = await HAXCMS.loadSite(siteName);
  site.manifest.items[0].metadata.locked = true;
  await site.manifest.save();
  const a = await uuidOf("files/a.txt");
  const seen = await move([a], "media", { preview: true });
  assert.equal(seen.data.pages[0].locked, true);
  const locked = await move([a], "media");
  assert.equal(locked.status, 423);
  assert.deepEqual(locked.data.lockedPages, [
    { id: ids.uses, title: "Uses it" },
  ]);
  assert.ok(fs.existsSync(inSite("files/a.txt")));
  // a move that writes no page is not held up by a lock
  assert.equal(
    (await move([a], "media", { updateReferences: false })).status,
    200,
  );
  fs.outputFileSync(inSite("files/media/b.txt"), "other");
  const taken = await move([await uuidOf("files/b.txt")], "media");
  assert.equal(taken.status, 400);
  assert.match(taken.data.message, /file with this name already exists/);
  assert.deepEqual(taken.data.conflicts, ["files/media/b.txt"]);
  // the same name from two folders
  fs.outputFileSync(inSite("files/two/b.txt"), "bbbbbbb");
  const twice = await move(
    [await uuidOf("files/b.txt"), await uuidOf("files/two/b.txt")],
    "elsewhere",
  );
  assert.equal(twice.status, 400);
  assert.equal(fs.existsSync(inSite("files/elsewhere")), false);
  // odd requests
  for (const uuids of [[], "x", ["nope"], undefined]) {
    assert.ok([400, 404].includes((await move(uuids, "media")).status));
  }
});

test("one file moves through its own address, and staying put changes nothing", async () => {
  const a = await uuidOf("files/a.txt");
  const one = (folder) =>
    call(files.updateFile, {
      params: { fileUuid: a },
      body: { operation: "move", folder },
    });
  const res = await one("media");
  assert.equal(res.status, 200, JSON.stringify(res));
  assert.equal(res.data.path, "files/media/a.txt");
  assert.equal(res.data.file.uuid, a);
  assert.equal(
    lastCommit(),
    "File moved: files/a.txt -> files/media/a.txt (1 page updated)",
  );
  const again = await one("files/media");
  assert.equal(again.status, 200);
  assert.deepEqual(again.data.moves, []);
  assert.equal(again.data.path, "files/media/a.txt");
  // back to the top
  assert.equal((await one("")).data.path, "files/a.txt");
  assert.match(content(ids.uses), /href="files\/a\.txt\?v=1#x"/);
  assert.equal((await one(undefined)).status, 400);
});

test("a new file where a moved one was gets an id of its own", async () => {
  const a = await uuidOf("files/a.txt");
  await move([a], "media");
  fs.outputFileSync(inSite("files/a.txt"), "aaaa");
  const fresh = await uuidOf("files/a.txt");
  assert.notEqual(fresh, a);
  assert.match(fresh, /^[0-9a-f-]{36}$/);
  assert.equal(await uuidOf("files/media/a.txt"), a);
});

test("a link is never followed into or out of files/", async () => {
  fs.outputFileSync(path.join(testRoot, "outside", "secret.txt"), "s");
  fs.symlinkSync(path.join(testRoot, "outside"), inSite("files/link"));
  assert.equal((await list("link")).folder, undefined);
  const into = await move([await uuidOf("files/a.txt")], "link");
  assert.equal(into.status, 400);
  assert.ok(fs.existsSync(inSite("files/a.txt")));
  assert.equal(
    (await call(folders.createFolder, { body: { folder: "link/x" } })).status,
    400,
  );
  assert.equal(
    (await call(folders.deleteFolder, { query: { folder: "link" } })).status,
    404,
  );
});

test("a moved address is changed however it was written", () => {
  const moves = new Map([["files/my folder/a b.png", "files/new/a b.png"]]);
  for (const [was, is] of [
    ["files/my folder/a b.png", "files/new/a%20b.png"],
    ["./files/my%20folder/a%20b.png?x=1", "./files/new/a%20b.png?x=1"],
    [
      "/_sites/s/files/my%20folder/a%20b.png#t",
      "/_sites/s/files/new/a%20b.png#t",
    ],
    ["files%2Fmy%20folder%2Fa%20b.png", "files/new/a%20b.png"],
    ["files/my%20folder/a%20b.png 2x", "files/new/a%20b.png 2x"],
    ["https://example.com/files/my%20folder/a%20b.png", null],
  ]) {
    assert.equal(rewriteValue(was, moves).value, is === null ? was : is);
  }
});
