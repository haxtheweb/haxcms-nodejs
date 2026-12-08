"use strict";

// POST /system/api/v1/site/import/:platform runs an enabled import.platform
// plugin (haxtheweb/issues#3364): the platform is the plugin's id or the id
// without "importer-". Uses importer-hugo from the plugin spec this backend
// carries and the synthetic zip from its own executable case, then creates the
// site from the answer the way app-hax and the hax CLI do. Mirrors haxcms-php's
// SiteImportPluginTest.
//
// Constraints honored: CommonJS (.cjs), require(), node:test + node:assert/strict.

const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const YAML = require("yaml");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "site-import-plugin-"));
process.env.HAXCMS_ROOT = testRoot + "/";
delete process.env.HAXCMS_PLUGIN_DIRS;

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
HAXCMS.configDirectory = path.join(testRoot, "_config");
fs.ensureDirSync(HAXCMS.configDirectory);
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const {
  siteImport,
} = require("../../src/systemRoutes/v1/routes/siteImport.js");
const createSite = require("../../src/systemRoutes/v1/routes/createSite.js");

const spec = path.join(__dirname, "..", "..", "src", "lib", "plugins", "spec");

// the field-notes.zip fixture from importer-hugo's own executable case
function hugoZip() {
  const cases = YAML.parse(
    fs.readFileSync(
      path.join(
        spec,
        "core-plugins",
        "importer-hugo",
        "tests",
        "cases",
        "hugo.yaml",
      ),
      "utf8",
    ),
  );
  const step = cases[0].run.steps[0];
  return Buffer.from(step.contract.input.files[0].data, "base64");
}

function stubRes() {
  return {
    statusCode: null,
    body: null,
    sent: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      return this;
    },
    send(obj) {
      this.sent = obj;
      return this;
    },
  };
}

function uploadOf(name, bytes) {
  const file = path.join(testRoot, "upload-" + name);
  fs.writeFileSync(file, bytes);
  return [{ originalname: name, path: file, size: bytes.length }];
}

async function importReq(platform, { body = {}, files } = {}) {
  const res = stubRes();
  await siteImport({ params: { platform }, body, files, headers: {} }, res);
  return res;
}

after(() => {
  fs.removeSync(testRoot);
});

describe("site/import/:platform runs importer plugins", () => {
  before(() => {
    pluginSystem.reset();
  });

  test("an importer that is not enabled is not a platform", async () => {
    const res = await importReq("hugo", {
      files: uploadOf("field-notes.zip", hugoZip()),
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.data.error, /Unsupported import platform/);
  });

  test("enabled, it imports an uploaded zip by its id or its short name", async () => {
    // dependencies first, as the Plugins screen enables them (spec/03)
    for (const id of ["import-frontmatter", "import-source", "importer-hugo"]) {
      const on = await pluginSystem.enable(null, id, {});
      assert.equal(on.status, 200, JSON.stringify(on));
    }
    pluginSystem.reset();
    for (const platform of ["hugo", "importer-hugo"]) {
      const res = await importReq(platform, {
        files: uploadOf("field-notes.zip", hugoZip()),
      });
      assert.equal(res.statusCode, null, JSON.stringify(res.body));
      const data = res.body.data;
      assert.equal(res.body.status, 200);
      assert.equal(data.importer, "importer-hugo");
      // a site from an uploaded file is named after the file; the source's title comes back as site.title
      assert.equal(data.filename, "field-notes");
      assert.equal(data.site.title, "Field Notes");
      assert.ok(data.items.length > 3);
      assert.equal(data.items[0].title, "Welcome");
      // files the plugin hands over as data are staged for createSite
      assert.ok(
        Object.keys(data.files).length >= 3,
        JSON.stringify(data.files),
      );
      for (const staged of Object.values(data.files)) {
        assert.ok(fs.existsSync(staged), staged);
      }
    }
  });

  test("a hidden helper never answers, and the declared inputs are the only ones taken", async () => {
    const hidden = await importReq("import-source", {
      body: { url: "https://github.com/haxtheweb/haxcms-plugins" },
    });
    assert.equal(hidden.statusCode, 400);
    assert.match(hidden.body.data.error, /Unsupported import platform/);
    const wrongType = await importReq("hugo", {
      files: uploadOf("notes.txt", Buffer.from("hello")),
    });
    assert.equal(wrongType.statusCode, 400);
    assert.equal(wrongType.body.data.reason, "INPUT");
    const nothing = await importReq("hugo");
    assert.equal(nothing.statusCode, 400);
    assert.equal(nothing.body.data.reason, "INPUT");
  });

  test("what the importer says is wrong comes back as a 422 with its message", async () => {
    const res = await importReq("hugo", {
      files: uploadOf("empty.zip", Buffer.from("not a zip")),
    });
    assert.equal(res.statusCode, 422);
    assert.ok(res.body.data.error);
  });

  test("createSite makes the site from the answer, media included", async () => {
    const res = await importReq("hugo", {
      files: uploadOf("field-notes.zip", hugoZip()),
    });
    const data = res.body.data;
    const made = stubRes();
    await createSite(
      {
        headers: {},
        body: {
          site: { name: data.filename },
          build: {
            type: data.importer,
            structure: "import",
            items: data.items,
            files: data.files,
          },
        },
      },
      made,
    );
    assert.equal(made.sent && made.sent.status, 200, JSON.stringify(made.body));
    const siteDir = path.join(testRoot, "_sites", "field-notes");
    const manifest = fs.readJsonSync(path.join(siteDir, "site.json"));
    assert.equal(manifest.items.length, data.items.length);
    assert.ok(fs.existsSync(path.join(siteDir, "files", "map.pdf")));
    // core's checks still decide: the fixture's images are placeholder bytes, so they are refused and reported
    const refused = (made.sent.data.warnings || []).map((w) => w.file).sort();
    assert.deepEqual(refused, ["logo.png", "ridge.jpg"]);
  });
});
