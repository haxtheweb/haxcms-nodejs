"use strict";

// haxtheweb/issues#3542 A3: renaming a site file rewrites every page that
// uses it (src, source, poster, srcset candidates, with a query string,
// fragment or "./" prefix), its metadata and the site's metadata, through
// the page write path (the page file, its files list, site.json) in the same
// commit as the move. A locked page that uses the file refuses the rename
// before anything moves, naming the page, as block operations do (423).
// Runs against a REAL site in a temp HAXCMS_ROOT.
//
// Parity: haxcms-php OperationsFileRenameReferencesTest.php carries the
// same scenarios. CommonJS, node:test + node:assert/strict.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const sharp = require("sharp");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rename-refs-"));
// HAXCMS reads HAXCMS_ROOT at require time; trailing slash is required
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const FilesDataStore = require("../../src/lib/FilesDataStore.js");
const saveOutline = require("../../src/siteRoutes/v1/routes/saveOutline.js");
const { updateFile } = require("../../src/siteRoutes/v1/files.js");
const {
  rewriteHtml,
  rewriteValue,
} = require("../../src/lib/fileReferenceRewrite.js");

test.after(() => {
  fs.removeSync(testRoot);
});

function stubRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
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
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    setHeader(name, value) {
      this.headers[name] = value;
      return this;
    },
  };
}

function makeReq(siteName, extra) {
  return Object.assign(
    {
      headers: { "x-haxcms-site-token": "site-token-under-test" },
      haxcmsSiteApiAuth: {
        authenticated: true,
        securityLevel: "authenticated-site",
        userName: "tester",
        siteName: siteName,
      },
      params: {},
      query: {},
      body: {},
    },
    extra || {},
  );
}

const USING =
  '<p><img src="files/rerun-drop-1.png" alt="one"></p>' +
  '<media-image source="./files/rerun-drop-1.png?v=2#frame" alt="two"></media-image>' +
  '<video-player source="files/clip.mp4" poster="files/rerun-drop-1.png"></video-player>' +
  '<img srcset="files/rerun-drop-1.png 1x, files/other.png 2x" src="files/other.png" alt="three">' +
  "<p>The old name files/rerun-drop-1.png in text stays as written.</p>";

async function build(t, siteName, lockUsingPage) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "rename-refs-cfg-"));
  const originalConfigDirectory = HAXCMS.configDirectory;
  HAXCMS.configDirectory = configDir;
  t.after(() => {
    HAXCMS.configDirectory = originalConfigDirectory;
    fs.removeSync(configDir);
  });
  assert.ok(await HAXCMS.createSite(siteName), "site is created");
  const site = await HAXCMS.loadSite(siteName);
  site.manifest.items = [];
  site.manifest.metadata.site.logo = "files/rerun-drop-1.png";
  await site.manifest.save();
  t.mock.method(HAXCMS, "validateRequestToken", () => true);
  t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
  const siteDir = path.join(testRoot, "_sites", siteName);
  fs.ensureDirSync(path.join(siteDir, "files"));
  for (const name of ["rerun-drop-1.png", "other.png"]) {
    await sharp({
      create: { width: 4, height: 4, channels: 3, background: "red" },
    })
      .png()
      .toFile(path.join(siteDir, "files", name));
  }
  fs.writeFileSync(path.join(siteDir, "files", "clip.mp4"), "mp4-bytes");
  const store = new FilesDataStore(site);
  const record = await store.buildFileRecordFromDisk("files/rerun-drop-1.png");
  store.upsertRecord(record);
  const res = stubRes();
  await saveOutline(
    makeReq(siteName, {
      body: {
        site: { name: siteName },
        items: [
          {
            id: "a",
            title: "Uses it",
            parent: null,
            indent: 0,
            order: 0,
            metadata: lockUsingPage ? { locked: true } : {},
            contents: USING,
            new: true,
          },
          {
            id: "b",
            title: "Does not",
            parent: null,
            indent: 0,
            order: 1,
            metadata: {},
            contents: '<p><img src="files/other.png" alt="x"></p>',
            new: true,
          },
        ],
      },
    }),
    res,
  );
  assert.equal(res.statusCode, 200);
  const ids = res.body.data.idMap;
  const readSite = () =>
    JSON.parse(fs.readFileSync(path.join(siteDir, "site.json"), "utf8"));
  const content = (id) => {
    const item = readSite().items.find((i) => i.id === id);
    return fs.readFileSync(path.join(siteDir, item.location), "utf8");
  };
  const rename = async () => {
    const out = stubRes();
    await updateFile(
      makeReq(siteName, {
        params: { fileUuid: record.uuid },
        body: { operation: "rename", newName: "rerun-renamed-1" },
      }),
      out,
    );
    return out;
  };
  return { ids, siteDir, readSite, content, rename, record };
}

test("rewrite: each attribute shape is renamed and its prefix, query and fragment kept", () => {
  const out = rewriteHtml(
    USING,
    "files/rerun-drop-1.png",
    "files/rerun-renamed-1.png",
  );
  assert.equal(out.count, 4);
  assert.match(out.content, /src="files\/rerun-renamed-1\.png"/);
  assert.match(
    out.content,
    /source="\.\/files\/rerun-renamed-1\.png\?v=2#frame"/,
  );
  assert.match(out.content, /poster="files\/rerun-renamed-1\.png"/);
  assert.match(
    out.content,
    /srcset="files\/rerun-renamed-1\.png 1x, files\/other\.png 2x"/,
  );
  assert.match(out.content, /in text stays/);
  assert.match(out.content, /The old name files\/rerun-drop-1\.png in text/);
  // a site-folder prefix and percent-encoding still match
  assert.equal(
    rewriteValue(
      "/_sites/demo/files/rerun%2Ddrop%2D1.png",
      "files/rerun-drop-1.png",
      "files/b.png",
    ).value,
    "/_sites/demo/files/b.png",
  );
  // another file with the same ending is not touched
  assert.equal(
    rewriteValue(
      "files/xrerun-drop-1.png",
      "files/rerun-drop-1.png",
      "files/b.png",
    ).count,
    0,
  );
  // a lone srcset candidate with a descriptor
  assert.equal(
    rewriteValue(
      "files/rerun-drop-1.png 2x",
      "files/rerun-drop-1.png",
      "files/b.png",
    ).value,
    "files/b.png 2x",
  );
});

test("rename: every page that uses the file is rewritten and committed with the move", async (t) => {
  const s = await build(t, "rename-refs-pages", false);
  const otherBefore = s.content(s.ids.b);
  const res = await s.rename();
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.path, "files/rerun-renamed-1.png");
  assert.equal(res.body.data.pagesUpdated, 1);
  assert.deepEqual(res.body.data.updatedPages, [
    { id: s.ids.a, title: "Uses it" },
  ]);
  const html = s.content(s.ids.a);
  assert.doesNotMatch(html, /src="files\/rerun-drop-1\.png"/);
  assert.match(html, /src="files\/rerun-renamed-1\.png"/);
  assert.match(html, /\.\/files\/rerun-renamed-1\.png\?v=2#frame/);
  assert.equal(s.content(s.ids.b), otherBefore);
  const manifest = s.readSite();
  assert.equal(manifest.metadata.site.logo, "files/rerun-renamed-1.png");
  // "used in": the page still lists the file's (unchanged) uuid
  const page = manifest.items.find((i) => i.id === s.ids.a);
  assert.ok(page.metadata.files.indexOf(s.record.uuid) !== -1);
  // one commit holds the move and the page
  const show = execFileSync(
    "git",
    ["show", "--name-only", "--format=%s", "HEAD"],
    { cwd: s.siteDir },
  )
    .toString()
    .split("\n");
  assert.match(
    show[0],
    /File renamed: files\/rerun-drop-1\.png -> files\/rerun-renamed-1\.png \(1 page updated\)/,
  );
  assert.ok(show.indexOf(page.location) !== -1, show.join("\n"));
  assert.ok(show.indexOf("files/rerun-renamed-1.png") !== -1);
  assert.ok(show.indexOf("site.json") !== -1);
});

test("rename: a locked page that uses the file refuses the rename and nothing changes", async (t) => {
  const s = await build(t, "rename-refs-locked", true);
  const before = s.content(s.ids.a);
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: s.siteDir })
    .toString()
    .trim();
  const res = await s.rename();
  assert.equal(res.statusCode, 423);
  assert.equal(res.body.data.reason, "locked");
  assert.deepEqual(res.body.data.lockedPages, [
    { id: s.ids.a, title: "Uses it" },
  ]);
  assert.match(res.body.data.message, /"Uses it"/);
  assert.ok(fs.existsSync(path.join(s.siteDir, "files", "rerun-drop-1.png")));
  assert.ok(
    !fs.existsSync(path.join(s.siteDir, "files", "rerun-renamed-1.png")),
  );
  assert.equal(s.content(s.ids.a), before);
  assert.equal(s.readSite().metadata.site.logo, "files/rerun-drop-1.png");
  assert.equal(
    execFileSync("git", ["rev-parse", "HEAD"], { cwd: s.siteDir })
      .toString()
      .trim(),
    head,
  );
});
