"use strict";

// Templates carry the files they use (haxtheweb/issues#3499,
// json-outline-schema ENTITIES.md "Templates carry the files they use"):
// carryTemplateFiles copies the site files a template names, useTemplate
// puts them into another site. Mirrors haxcms-php's TemplateFilesTest.
//
// Constraints honored: CommonJS (.cjs), require(), node:test + node:assert/strict.

const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const EntityRegistry = require("../../src/lib/EntityRegistry.js");
const JosIndexStorage = require("../../src/lib/JosIndexStorage.js");
const templateFiles = require("../../src/lib/templateFiles.js");
const siteRouteUtils = require("../../src/siteRoutes/v1/siteRouteUtils.js");

let base;
let savedConfigDirectory;
before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "hax-template-files-"));
  savedConfigDirectory = HAXCMS.configDirectory;
  HAXCMS.configDirectory = path.join(base, "_config");
  fs.mkdirSync(HAXCMS.configDirectory, { recursive: true });
});
after(() => {
  HAXCMS.configDirectory = savedConfigDirectory;
  fs.rmSync(base, { recursive: true, force: true });
});

function site(files = {}) {
  const dir = path.join(base, "sites", randomUUID());
  for (const [name, bytes] of Object.entries(files)) {
    const file = path.join(dir, "files", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  fs.mkdirSync(path.join(dir, "files"), { recursive: true });
  return { siteDirectory: dir, manifest: { id: randomUUID(), items: [] } };
}

function storageOf(s) {
  return new JosIndexStorage(new EntityRegistry(s).getDefinition("template"), {
    site: s,
    systemDirectory: HAXCMS.configDirectory,
  });
}

const CONTENT =
  '<p><img src="files/photos/cat.png" alt="Cat"></p>' +
  '<p><a href="./files/notes%20one.pdf">Notes</a></p>' +
  '<p><img srcset="files/photos/cat.png 1x, files/photos/cat@2x.png 2x" src="files/photos/cat.png" alt="Cat"></p>' +
  '<p><a href="files/../site.json">nope</a> <a href="files/missing.png">gone</a>' +
  ' <a href="https://example.com/files/x.png">away</a></p>';

describe("which files a template uses", () => {
  test("files/ names in attribute values and srcset candidates, once each, in order", () => {
    assert.deepEqual(
      templateFiles.referencedFiles(CONTENT).map((f) => f.rel),
      ["photos/cat.png", "notes one.pdf", "photos/cat@2x.png", "missing.png"],
    );
  });
});

describe("carryTemplateFiles", () => {
  test("copies the files that exist, records them, and a save keeps the list", async () => {
    const s = site({
      "photos/cat.png": "cat",
      "photos/cat@2x.png": "cat2x",
      "notes one.pdf": "pdf",
    });
    const storage = storageOf(s);
    const saved = await storage.put(
      {
        title: "Cats",
        metadata: { files: [{ path: "files/forged.png", size: 1 }] },
        content: CONTENT,
      },
      { scope: "site", create: true },
    );
    // a create never takes metadata.files from the body
    assert.equal(saved.metadata.files, undefined);
    const files = await templateFiles.carry(s, storage, "site", saved.id);
    assert.deepEqual(files, [
      { path: "files/photos/cat.png", size: 3 },
      { path: "files/notes one.pdf", size: 3 },
      { path: "files/photos/cat@2x.png", size: 5 },
    ]);
    const folder = storage.filesPath("site", saved.id);
    assert.equal(
      fs.readFileSync(path.join(folder, "photos", "cat@2x.png"), "utf8"),
      "cat2x",
    );
    assert.equal(fs.existsSync(path.join(folder, "missing.png")), false);
    // a rename sends the metadata it read, or none: the stored list stays
    await storage.put(
      { id: saved.id, title: "Renamed", metadata: {}, content: CONTENT },
      { scope: "site" },
    );
    assert.deepEqual(
      storage.get(saved.id, { scope: "site" }).metadata.files,
      files,
    );
    // deleting the template removes what it carried
    await storage.remove(saved.id, { scope: "site" });
    assert.equal(fs.existsSync(folder), false);
  });

  test("a link in files/ is never read", async () => {
    const s = site({ "real.png": "x" });
    const outside = path.join(base, "secret.txt");
    fs.writeFileSync(outside, "secret");
    fs.symlinkSync(outside, path.join(s.siteDirectory, "files", "link.png"));
    const storage = storageOf(s);
    const saved = await storage.put(
      {
        title: "Links",
        content: '<img src="files/link.png"><img src="files/real.png">',
      },
      { scope: "site", create: true },
    );
    const files = await templateFiles.carry(s, storage, "site", saved.id);
    assert.deepEqual(
      files.map((f) => f.path),
      ["files/real.png"],
    );
  });

  test("more than 50 files is refused and what it carried stays", async () => {
    const many = {};
    let content = "";
    for (let i = 0; i < 51; i++) {
      many[`f${i}.png`] = "x";
      content += `<img src="files/f${i}.png">`;
    }
    const s = site(many);
    const storage = storageOf(s);
    const saved = await storage.put(
      { title: "Few", content: '<img src="files/f0.png">' },
      { scope: "site", create: true },
    );
    await templateFiles.carry(s, storage, "site", saved.id);
    await storage.put(
      { id: saved.id, title: "Many", content },
      { scope: "site" },
    );
    await assert.rejects(
      templateFiles.carry(s, storage, "site", saved.id),
      (e) => e.code === "too-many-files" && e.status === 400,
    );
    assert.deepEqual(
      storage
        .get(saved.id, { scope: "site" })
        .metadata.files.map((f) => f.path),
      ["files/f0.png"],
    );
  });

  test("a template that doesn't exist is 404", async () => {
    const s = site();
    await assert.rejects(
      templateFiles.carry(s, storageOf(s), "site", "template-nope"),
      (e) => e.status === 404,
    );
  });
});

describe("useTemplate", () => {
  async function carried(files, content) {
    const from = site(files);
    const storage = storageOf(from);
    const saved = await storage.put(
      { title: "Carried", content },
      { scope: "site", create: true },
    );
    await templateFiles.carry(from, storage, "site", saved.id);
    return { storage, id: saved.id };
  }

  test("copies the files into a site, reuses an identical one, and moves a clash with its references", async () => {
    const { storage, id } = await carried(
      {
        "photos/cat.png": "cat",
        "notes one.pdf": "pdf",
        "photos/cat@2x.png": "cat2x",
      },
      CONTENT,
    );
    const into = site({
      "photos/cat.png": "another cat",
      "notes one.pdf": "pdf",
    });
    const used = await templateFiles.use(into, storage, "site", id);
    assert.deepEqual(used.files, [
      {
        from: "files/photos/cat.png",
        to: "files/photos/cat-2.png",
        copied: true,
      },
      { from: "files/notes one.pdf", to: "files/notes one.pdf", copied: false },
      {
        from: "files/photos/cat@2x.png",
        to: "files/photos/cat@2x.png",
        copied: true,
      },
    ]);
    const filesOf = (name) =>
      fs.readFileSync(path.join(into.siteDirectory, "files", name), "utf8");
    assert.equal(filesOf("photos/cat.png"), "another cat");
    assert.equal(filesOf("photos/cat-2.png"), "cat");
    assert.equal(filesOf("photos/cat@2x.png"), "cat2x");
    // every reference to the file that moved, srcset included; others stay
    assert.equal(used.content.includes('src="files/photos/cat.png"'), false);
    assert.equal(
      (used.content.match(/files\/photos\/cat-2\.png/g) || []).length,
      3,
    );
    assert.ok(used.content.includes("files/photos/cat@2x.png 2x"));
    assert.ok(used.content.includes('href="./files/notes%20one.pdf"'));
    // used again: everything is already there
    const again = await templateFiles.use(into, storage, "site", id);
    assert.deepEqual(
      again.files.map((f) => f.copied),
      [false, false, false],
    );
  });

  test("a template that carries no files answers its content and writes nothing", async () => {
    const s = site();
    const storage = storageOf(s);
    const saved = await storage.put(
      { title: "Plain", content: '<p><img src="files/a.png"></p>' },
      { scope: "site", create: true },
    );
    const into = site();
    const used = await templateFiles.use(into, storage, "site", saved.id);
    assert.deepEqual(used.files, []);
    assert.equal(used.content, saved.content);
    assert.deepEqual(
      fs.readdirSync(path.join(into.siteDirectory, "files")),
      [],
    );
  });
});

describe("the routes", () => {
  let saved;
  let routes;
  let current;
  before(() => {
    saved = siteRouteUtils.resolveSiteForRequest;
    siteRouteUtils.resolveSiteForRequest = async () => current;
    delete require.cache[
      require.resolve("../../src/siteRoutes/v1/templateFiles.js")
    ];
    routes = require("../../src/siteRoutes/v1/templateFiles.js");
  });
  after(() => {
    siteRouteUtils.resolveSiteForRequest = saved;
  });
  function res() {
    return {
      statusCode: 0,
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
      set(name, value) {
        this.headers[name] = value;
        return this;
      },
    };
  }

  test("carry and use answer through the site API; a bad key or scope is refused", async () => {
    current = site({ "a.png": "a" });
    const storage = storageOf(current);
    const record = await storage.put(
      { title: "A", content: '<img src="files/a.png">' },
      { scope: "site", create: true },
    );
    let r = res();
    await routes.carryTemplateFiles(
      { params: { key: record.id }, query: {} },
      r,
    );
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body.data, {
      type: "template",
      scope: "site",
      id: record.id,
      files: [{ path: "files/a.png", size: 1 }],
    });
    r = res();
    await routes.useTemplate({ params: { key: record.id }, query: {} }, r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body.data.files, [
      { from: "files/a.png", to: "files/a.png", copied: false },
    ]);
    r = res();
    await routes.useTemplate({ params: { key: "../x" }, query: {} }, r);
    assert.equal(r.statusCode, 404);
    r = res();
    await routes.carryTemplateFiles(
      { params: { key: record.id }, query: { scope: "system" } },
      r,
    );
    assert.equal(r.statusCode, 400);
    assert.equal(r.body.data.reason, "scope-not-allowed");
  });
});
