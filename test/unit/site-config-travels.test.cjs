"use strict";

// Site _config travels with the site; the private scopes never do
// (haxtheweb/issues#3447, ENTITIES.md "The rule").
//
// A site's _config is public: clone, export (the zip download) and archive
// keep it, because they work on the site folder. Private data (siteData,
// system, user) lives in the HAXcms-level config, keyed by the site's id, so
// none of them can pick it up. This runs the REAL lifecycle routes against
// REAL sites in a temp HAXCMS_ROOT and checks both halves:
//   - clone: the copy has the same _config, a new id, and no private data of
//     its own; the source's private data is untouched
//   - export: the zip holds _config and nothing from the private scopes
//   - archive: the archived folder holds _config; the private data stays in
//     the HAXcms-level config, outside the archive
//
// Parity: haxcms-php OperationsSiteLifecycleTest (testCloneKeepsSiteConfig..., testExportZip..., testArchiveKeepsSiteConfig...).
// CommonJS, globalThis, node:test + node:assert/strict.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const JSZip = require("jszip");

const testRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "haxcms-config-travels-"),
);
// HAXCMS reads HAXCMS_ROOT at require time; trailing slash is required
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const lifecycle = require("../../src/systemRoutes/v1/lifecycle.js");
const { resolveStorage } = require("../../src/lib/storageResolver.js");

const sitesRoot = path.join(testRoot, HAXCMS.sitesDirectory);
const archivedRoot = path.join(testRoot, HAXCMS.archivedDirectory);
// the HAXcms-level config for this test: outside every site, as in a real install
const systemDirectory = path.join(testRoot, "_config");

const PUBLIC_FILES = {
  "_config/entities/regions.json": JSON.stringify({
    items: [
      { id: "footer-note", location: "_config/regions/footer-note.html" },
    ],
  }),
  "_config/regions/footer-note.html": "<p>Made with HAX</p>",
};
const PRIVATE_MARKER = "private-record-never-published";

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

function request(siteName) {
  return {
    params: { siteName: siteName },
    body: { site: { name: siteName } },
    headers: {},
    query: {},
  };
}

let siteCounter = 0;
// a site with public region records in its _config and a private record in
// its siteData folder
async function makeSite(base) {
  siteCounter += 1;
  const name = base + siteCounter;
  const site = await HAXCMS.createSite(name);
  assert.ok(site, "site " + name + " is created");
  const siteDirectory = path.join(sitesRoot, name);
  for (const [rel, body] of Object.entries(PUBLIC_FILES)) {
    fs.outputFileSync(path.join(siteDirectory, rel), body);
  }
  const loaded = await HAXCMS.loadSite(name);
  const siteData = resolveStorage("siteData", {
    site: loaded,
    systemDirectory: systemDirectory,
  }).directory;
  fs.outputFileSync(
    path.join(siteData, "plugins", "example.json"),
    JSON.stringify({ secret: PRIVATE_MARKER }),
  );
  return { name, id: String(loaded.manifest.id), siteDirectory, siteData };
}

function assertPublicConfig(folder, label) {
  for (const [rel, body] of Object.entries(PUBLIC_FILES)) {
    assert.equal(
      fs.readFileSync(path.join(folder, rel), "utf8"),
      body,
      label + " keeps " + rel,
    );
  }
}

// every file under a folder, as relative paths
function walk(folder, prefix = "") {
  let out = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const rel = prefix ? prefix + "/" + entry.name : entry.name;
    if (entry.isSymbolicLink()) {
      continue;
    } else if (entry.isDirectory()) {
      out = out.concat(walk(path.join(folder, entry.name), rel));
    } else {
      out.push(rel);
    }
  }
  return out;
}

function assertNoPrivateData(folder, label) {
  for (const rel of walk(folder)) {
    assert.equal(
      rel.indexOf("siteData/") === -1 && !rel.endsWith(".haxcms-owner.json"),
      true,
      label + " holds no private scope folder (" + rel + ")",
    );
    const body = fs.readFileSync(path.join(folder, rel));
    assert.equal(
      body.indexOf(PRIVATE_MARKER),
      -1,
      label + " holds no private record (" + rel + ")",
    );
  }
}

describe("site _config travels with the site; private scopes stay behind", () => {
  test("clone keeps _config, gets a new id, and carries no private data", async () => {
    const source = await makeSite("clonesrc");
    const res = stubRes();
    await lifecycle.cloneSite(request(source.name), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const cloneName = res.body.data.name;
    const cloneDirectory = path.join(sitesRoot, cloneName);
    assertPublicConfig(cloneDirectory, "the clone");
    assertNoPrivateData(cloneDirectory, "the clone");
    const clone = await HAXCMS.loadSite(cloneName);
    assert.notEqual(
      String(clone.manifest.id),
      source.id,
      "the clone has a new id",
    );
    const cloneSiteData = resolveStorage("siteData", {
      site: clone,
      systemDirectory: systemDirectory,
    }).directory;
    assert.equal(
      fs.existsSync(cloneSiteData),
      false,
      "the clone starts with no private data",
    );
    assert.equal(
      JSON.parse(
        fs.readFileSync(
          path.join(source.siteData, "plugins", "example.json"),
          "utf8",
        ),
      ).secret,
      PRIVATE_MARKER,
      "the source keeps its private data",
    );
  });

  test("clone starts without the source's custom domain", async () => {
    const source = await makeSite("domainsrc");
    const domain = "https://canonical.example.com";
    const sourceSite = await HAXCMS.loadSite(source.name);
    sourceSite.manifest.metadata.site.domain = domain;
    await sourceSite.save();
    await sourceSite.updateAlternateFormats();
    const sourceDirectory = path.join(sitesRoot, source.name);
    fs.writeFileSync(path.join(sourceDirectory, "CNAME"), domain);
    const res = stubRes();
    await lifecycle.cloneSite(request(source.name), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const cloneDirectory = path.join(sitesRoot, res.body.data.name);
    const readJson = (directory) =>
      JSON.parse(fs.readFileSync(path.join(directory, "site.json"), "utf8"));
    assert.equal(readJson(cloneDirectory).metadata.site.domain, "");
    assert.equal(fs.existsSync(path.join(cloneDirectory, "CNAME")), false);
    for (const file of ["rss.xml", "atom.xml", "sitemap.xml"]) {
      const at = path.join(cloneDirectory, file);
      assert.ok(fs.existsSync(at), `${file} was generated`);
      assert.ok(
        !fs.readFileSync(at, "utf8").includes("canonical.example.com"),
        `${file} does not name the source's domain`,
      );
    }
    // the source keeps its domain
    assert.equal(readJson(sourceDirectory).metadata.site.domain, domain);
    assert.equal(
      fs.readFileSync(path.join(sourceDirectory, "CNAME"), "utf8"),
      domain,
    );
  });

  test("export (the zip download) holds _config and nothing private", async () => {
    const source = await makeSite("exportsrc");
    const res = stubRes();
    await lifecycle.downloadSite(request(source.name), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const zipPath = path.join(
      testRoot,
      HAXCMS.publishedDirectory,
      path.basename(res.body.data.link),
    );
    const zip = await JSZip.loadAsync(fs.readFileSync(zipPath));
    for (const [rel, body] of Object.entries(PUBLIC_FILES)) {
      const entry = zip.file(rel);
      assert.ok(entry, "the zip has " + rel);
      assert.equal(await entry.async("string"), body);
    }
    for (const name of Object.keys(zip.files)) {
      assert.equal(
        name.indexOf("siteData/") === -1 &&
          !name.endsWith(".haxcms-owner.json"),
        true,
        "the zip holds no private scope folder (" + name + ")",
      );
      if (!zip.files[name].dir) {
        const body = await zip.files[name].async("string");
        assert.equal(
          body.indexOf(PRIVATE_MARKER),
          -1,
          "the zip holds no private record (" + name + ")",
        );
      }
    }
  });

  test("archive keeps _config in the archived folder; private data stays in the HAXcms config", async () => {
    const source = await makeSite("archivesrc");
    const res = stubRes();
    await lifecycle.archiveSite(request(source.name), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const archived = path.join(archivedRoot, res.body.data.archivedName);
    assertPublicConfig(archived, "the archive");
    assertNoPrivateData(archived, "the archive");
    assert.equal(
      JSON.parse(
        fs.readFileSync(
          path.join(source.siteData, "plugins", "example.json"),
          "utf8",
        ),
      ).secret,
      PRIVATE_MARKER,
      "the private data is still where it was, outside the archive",
    );
  });
});
