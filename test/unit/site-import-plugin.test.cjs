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
  siteImportInspect,
} = require("../../src/systemRoutes/v1/routes/siteImport.js");
const createSite = require("../../src/systemRoutes/v1/routes/createSite.js");
const {
  getBulkImportStagingRoot,
} = require("../../src/lib/stageRemoteFile.js");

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

describe("site/import/:platform/inspect counts before importing", () => {
  async function inspectReq(platform, { body = {}, files } = {}) {
    const res = stubRes();
    await siteImportInspect(
      { params: { platform }, body, files, headers: {} },
      res,
    );
    return res;
  }

  before(async () => {
    pluginSystem.reset();
    for (const id of ["import-frontmatter", "import-source", "importer-hugo"]) {
      await pluginSystem.enable(null, id, {});
    }
    pluginSystem.reset();
  });

  test("an importer plugin counts what it would bring over, with no content and nothing staged", async () => {
    const staging = getBulkImportStagingRoot();
    const staged = () =>
      fs.existsSync(staging) ? fs.readdirSync(staging).length : 0;
    const before = staged();
    const res = await inspectReq("hugo", {
      files: uploadOf("field-notes.zip", hugoZip()),
    });
    assert.equal(res.statusCode, null, JSON.stringify(res.body));
    const data = res.body.data;
    assert.equal(data.counted, true);
    assert.equal(data.importer, "importer-hugo");
    assert.equal(data.filename, "field-notes");
    assert.equal(data.title, "Field Notes");
    assert.deepEqual(data.kinds, { pages: 9, files: 3 });
    assert.equal(data.outline[0].title, "Welcome");
    assert.deepEqual(
      data.outline[1].children.map((c) => c.title),
      ["Second Walk", "First Walk"],
    );
    assert.ok(data.warnings.includes("not converted: shortcode:notice (1)"));
    const text = JSON.stringify(res.body);
    assert.ok(!text.includes("<p>"), "no page content");
    assert.ok(!("items" in data) && !("files" in data));
    const after = staged();
    assert.equal(after, before, "nothing staged");
  });

  test("core platforms do not count ahead; unknown names and refused input answer as the import does", async () => {
    const core = await inspectReq("wordpress", {
      body: { url: "https://example.org" },
    });
    assert.deepEqual(core.body, {
      status: 200,
      data: { importer: null, filename: null, counted: false },
    });
    const unknown = await inspectReq("myspace");
    assert.equal(unknown.statusCode, 400);
    assert.match(unknown.body.data.error, /Unsupported import platform/);
    const wrongType = await inspectReq("hugo", {
      files: uploadOf("notes.txt", Buffer.from("hello")),
    });
    assert.equal(wrongType.statusCode, 400);
    assert.equal(wrongType.body.data.reason, "INPUT");
  });

  test("what the importer says is wrong comes back as a 422 with its message", async () => {
    const res = await inspectReq("hugo", {
      files: uploadOf("empty.zip", Buffer.from("not a zip")),
    });
    assert.equal(res.statusCode, 422);
    assert.ok(res.body.data.error);
  });
});

describe("ELMS:LN is the importer-elmsln plugin, not core (haxtheweb/issues#3364)", () => {
  const SITE = "https://courses.example.edu/sites/bio101";
  const fakes = {
    [`${SITE}/site.json`]: {
      title: "Biology 101",
      metadata: { site: { name: "bio101" } },
      items: [
        { id: "a", title: "Welcome", location: "pages/welcome/index.html" },
        {
          id: "b",
          title: "Lab",
          location: "pages/lab/index.html",
          parent: "a",
          metadata: { files: [{ url: "files/lab.pdf" }] },
        },
      ],
    },
    [`${SITE}/pages/welcome/index.html`]: "<p>Hello.</p>",
    [`${SITE}/pages/lab/index.html`]: "<p>Lab day.</p>",
  };
  let proto = null;
  let fetchOnce = null;
  // the network stays shut: the plugin's guarded fetch is answered here. A
  // reset can load the engine afresh, so this is done after the last reset
  async function fakeNetwork() {
    const h = await pluginSystem.systemHost({ user: null });
    proto = Object.getPrototypeOf(h);
    fetchOnce = proto.fetchOnce;
    proto.fetchOnce = async function (p, url) {
      const body = fakes[url];
      const status = body === undefined ? 404 : 200;
      const text = typeof body === "string" ? body : JSON.stringify(body ?? "");
      return {
        status,
        ok: status < 400,
        url,
        headers: new Map(),
        text: async () => text,
        json: async () => JSON.parse(text),
      };
    };
  }
  before(() => {
    pluginSystem.reset();
  });
  after(() => {
    if (proto) {
      proto.fetchOnce = fetchOnce;
    }
  });

  test("off until enabled: elmsln is then an unsupported platform", async () => {
    const res = await importReq("elmsln", { body: { repoUrl: SITE } });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.data.error, /Unsupported import platform "elmsln"/);
  });

  test("enabled, elmsln imports through it and counts first from site.json alone", async () => {
    const on = await pluginSystem.enable(null, "importer-elmsln", {});
    assert.equal(on.status, 200, JSON.stringify(on));
    pluginSystem.reset();
    await fakeNetwork();
    const res = await importReq("elmsln", { body: { repoUrl: SITE } });
    assert.equal(res.statusCode, null, JSON.stringify(res.body));
    const data = res.body.data;
    assert.equal(data.importer, "importer-elmsln");
    assert.deepEqual(
      data.items.map((i) => [i.title, i.parent, i.content]),
      [
        ["Welcome", null, "<p>Hello.</p>"],
        ["Lab", "item-1", "<p>Lab day.</p>"],
      ],
    );
    assert.deepEqual(data.files, { "lab.pdf": `${SITE}/files/lab.pdf` });
    const counted = stubRes();
    await siteImportInspect(
      { params: { platform: "elmsln" }, body: { url: SITE }, headers: {} },
      counted,
    );
    assert.deepEqual(counted.body.data.kinds, { pages: 2, files: 1 });
    assert.deepEqual(counted.body.data.outline, [
      { title: "Welcome", children: [{ title: "Lab" }] },
    ]);
  });
});
