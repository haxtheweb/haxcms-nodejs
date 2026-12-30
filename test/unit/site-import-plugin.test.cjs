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
        "optional-plugins",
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

async function inspectReq(platform, { body = {}, files } = {}) {
  const res = stubRes();
  await siteImportInspect(
    { params: { platform }, body, files, headers: {} },
    res,
  );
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

describe("an upload streams: plugins get a handle, media is copied out of the archive (haxtheweb/issues#3493)", () => {
  const zlib = require("zlib");
  const crypto = require("crypto");
  // a zip written the way any zip tool does: [name, Buffer] entries, deflated
  function zip(entries) {
    const locals = [];
    const central = [];
    let off = 0;
    for (const [name, data] of entries) {
      const comp = zlib.deflateRawSync(data);
      const n = Buffer.from(name, "utf8");
      const crc = zlib.crc32(data);
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(8, 8);
      lh.writeUInt32LE(crc, 14);
      lh.writeUInt32LE(comp.length, 18);
      lh.writeUInt32LE(data.length, 22);
      lh.writeUInt16LE(n.length, 26);
      locals.push(lh, n, comp);
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0);
      ch.writeUInt16LE(20, 4);
      ch.writeUInt16LE(20, 6);
      ch.writeUInt16LE(8, 10);
      ch.writeUInt32LE(crc, 16);
      ch.writeUInt32LE(comp.length, 20);
      ch.writeUInt32LE(data.length, 24);
      ch.writeUInt16LE(n.length, 28);
      ch.writeUInt32LE(off, 42);
      central.push(ch, n);
      off += 30 + n.length + comp.length;
    }
    const cd = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(cd.length, 12);
    end.writeUInt32LE(off, 16);
    return Buffer.concat([...locals, cd, end]);
  }
  // a 6 MB pdf that does not compress, and one of zeros that expands like a zip bomb
  const big = crypto.randomBytes(6 * 1024 * 1024);
  big.write("%PDF-1.4\n", 0);
  const site = zip([
    ["site/hugo.toml", Buffer.from('title = "Big Files"\n')],
    [
      "site/content/_index.md",
      Buffer.from(
        "---\ntitle: Home\n---\n[The handbook](/handbook.pdf) and [the bomb](/bomb.pdf)\n",
      ),
    ],
    ["site/static/handbook.pdf", big],
    [
      "site/static/bomb.pdf",
      Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(8 * 1024 * 1024)]),
    ],
  ]);

  before(async () => {
    pluginSystem.reset();
    for (const id of ["import-frontmatter", "import-source", "importer-hugo"]) {
      await pluginSystem.enable(null, id, {});
    }
    pluginSystem.reset();
  });

  test("the plugin is handed the saved file, not its bytes, and the handle is gone after", async () => {
    // every host the route makes shares this prototype: watch the call there
    const h = await pluginSystem.systemHost({ user: null });
    const proto = Object.getPrototypeOf(h);
    const seen = [];
    const hosts = [];
    const call = proto.callContract;
    proto.callContract = async function (name, op, input, opts) {
      if (name === "import.platform") {
        seen.push(JSON.parse(JSON.stringify(input)));
        hosts.push(this);
      }
      return call.call(this, name, op, input, opts);
    };
    try {
      await importReq("hugo", { files: uploadOf("big-files.zip", site) });
    } finally {
      proto.callContract = call;
    }
    const files = seen[0].files;
    assert.equal(files.length, 1);
    assert.equal(files[0].name, "big-files.zip");
    assert.equal(typeof files[0].upload, "string");
    assert.equal(files[0].size, site.length);
    assert.ok(!("data" in files[0]), "no base64 of the upload");
    assert.equal(
      hosts[0].uploads.size,
      0,
      "the handle is forgotten once the plugin answered",
    );
  });

  test("media is copied out of the archive byte for byte; a zip bomb entry is refused and reported", async () => {
    const res = await importReq("hugo", {
      files: uploadOf("big-files.zip", site),
    });
    assert.equal(res.statusCode, null, JSON.stringify(res.body));
    const data = res.body.data;
    assert.ok(data.files["handbook.pdf"], JSON.stringify(data));
    assert.ok(
      fs.readFileSync(data.files["handbook.pdf"]).equals(big),
      "the staged file is the entry, byte for byte",
    );
    assert.ok(!("bomb.pdf" in data.files));
    const bomb = (data.warnings || []).find((w) =>
      w.message.startsWith("bomb.pdf"),
    );
    assert.ok(bomb, JSON.stringify(data.warnings));
    assert.match(bomb.message, /zip bomb/);
    assert.ok(
      !bomb.message.includes(testRoot),
      "no server path in the warning",
    );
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

// haxtheweb/issues#3585: a person chooses the kinds of content to bring over.
describe("choosing what an import brings over (include)", () => {
  const cartridge = fs.readFileSync(
    path.join(
      spec,
      "optional-plugins",
      "importer-cartridge",
      "tests",
      "fixtures",
      "canvas-no-modules.imscc",
    ),
  );
  const titles = (res) => res.body.data.items.map((i) => i.title);

  // an importer that says which kinds can be chosen, and answers with the
  // include it was given
  const chooser = path.join(testRoot, "importer-chooser");

  before(async () => {
    fs.outputFileSync(
      path.join(chooser, "plugin.yaml"),
      YAML.stringify({
        specVersion: "0.1.0",
        id: "importer-chooser",
        uuid: "7d0f4f52-6f0c-4b55-9d0a-2f6f3a1f3585",
        title: "Chooser",
        description: "Test importer with kinds to choose from.",
        version: "0.1.0",
        enableScopes: ["system"],
        category: "integration",
        icon: "icons:file-upload",
        license: "Apache-2.0",
        runtimes: ["nodejs"],
        entry: { nodejs: "src/nodejs/index.js" },
        implements: [{ name: "import.platform", input: ["url"] }],
        staticCapable: false,
      }),
    );
    fs.outputFileSync(
      path.join(chooser, "src", "nodejs", "index.js"),
      `export default { contracts: { "import.platform": {
        async convert(ctx, input) {
          return { title: "Chosen", items: [{ id: "item-1", title: JSON.stringify(input.include || null), parent: null, content: "<p>x</p>" }] };
        },
        async inspect(ctx, input) {
          return { title: "Chosen", kinds: { page: 3, quiz: 2, files: 1 }, selectable: ["page", "quiz", "quiz", "essay", 7] };
        },
      } } };`,
    );
    process.env.HAXCMS_PLUGIN_DIRS = chooser;
    pluginSystem.reset();
    for (const id of ["importer-cartridge", "importer-chooser"]) {
      const on = await pluginSystem.enable(null, id, {});
      assert.equal(on.status, 200, JSON.stringify(on));
    }
    pluginSystem.reset();
  });

  after(() => {
    delete process.env.HAXCMS_PLUGIN_DIRS;
    pluginSystem.reset();
  });

  test("only the kinds named come over, from a list or from form text", async () => {
    const all = await importReq("cartridge", {
      files: uploadOf("course.imscc", cartridge),
    });
    assert.ok(titles(all).includes("Introduce yourself"));
    for (const include of [
      ["syllabus", "assignment"],
      "syllabus, assignment",
      "syllabus,assignment,syllabus",
    ]) {
      const some = await importReq("cartridge", {
        body: { include },
        files: uploadOf("course.imscc", cartridge),
      });
      assert.equal(some.statusCode, null, JSON.stringify(some.body));
      assert.deepEqual(titles(some), [
        "Syllabus",
        "Assignments",
        "Lab report",
        "Essay",
      ]);
    }
  });

  test("nothing named is everything, and the importer is not handed an include", async () => {
    for (const body of [{}, { include: "" }, { include: null }]) {
      const res = await importReq("chooser", {
        body: { url: "https://example.org", ...body },
      });
      assert.deepEqual(titles(res), ["null"], JSON.stringify(res.body));
    }
  });

  test("an include that is not a list of kinds is refused, for the import and the count", async () => {
    const wrong = [
      "quiz,",
      "../quiz",
      ["quiz", 7],
      { quiz: true },
      7,
      Array.from({ length: 51 }, (_, i) => `k${i}`),
    ];
    for (const include of wrong) {
      for (const run of [importReq, inspectReq]) {
        const res = await run("chooser", {
          body: { url: "https://example.org", include },
        });
        assert.equal(res.statusCode, 400, JSON.stringify(include));
        assert.match(res.body.data.error, /`include` must be a list/);
      }
    }
  });

  test("the count says which kinds can be chosen: only ones that were counted", async () => {
    const res = await inspectReq("chooser", {
      body: { url: "https://example.org" },
    });
    assert.deepEqual(res.body.data.kinds, { page: 3, quiz: 2, files: 1 });
    assert.deepEqual(res.body.data.selectable, ["page", "quiz"]);
  });

  test("an importer with nothing to choose from has no selectable", async () => {
    for (const id of ["import-frontmatter", "import-source", "importer-hugo"]) {
      await pluginSystem.enable(null, id, {});
    }
    pluginSystem.reset();
    const res = await inspectReq("hugo", {
      files: uploadOf("field-notes.zip", hugoZip()),
    });
    assert.equal(res.body.data.counted, true);
    assert.ok(!("selectable" in res.body.data));
  });
});

describe("an upload that is no archive (haxtheweb/issues#3585)", () => {
  const fixture = path.join(
    spec,
    "optional-plugins/importer-wordpress/tests/fixtures/garden.xml",
  );

  test("a WordPress export becomes a site by the plugin's full id (\"wordpress\" is core's own importer)", async () => {
    const on = await pluginSystem.enable(null, "importer-wordpress", {});
    assert.equal(on.status, 200, JSON.stringify(on));
    pluginSystem.reset();
    const upload = () => uploadOf("garden.xml", fs.readFileSync(fixture));
    const count = await inspectReq("importer-wordpress", { files: upload() });
    assert.deepEqual(count.body.data.kinds, { pages: 8, posts: 4, files: 5 });
    assert.deepEqual(count.body.data.selectable, ["pages", "posts"]);
    const res = await importReq("importer-wordpress", {
      files: upload(),
      body: { include: "pages" },
    });
    const { data } = res.body;
    assert.equal(data.filename, "garden");
    assert.deepEqual(
      data.items.map((item) => item.title),
      [
        "Welcome",
        "Visit",
        "Contact",
        "About us",
        "The team",
        "Members only",
        "Next year",
        "Blog",
      ],
    );
    // images are left as addresses for createSite to fetch
    assert.equal(
      data.files["2024/05/gate.jpg"],
      "https://www.garden.example/wp-content/uploads/2024/05/gate.jpg",
    );
  });

  test("a Moodle backup, a gzipped tar, is read from the saved upload and its files are copied out of it", async () => {
    const mbz = fs.readFileSync(
      path.join(
        spec,
        "optional-plugins/importer-moodle/tests/fixtures/water-and-rock.mbz",
      ),
    );
    const on = await pluginSystem.enable(null, "importer-moodle", {});
    assert.equal(on.status, 200, JSON.stringify(on));
    pluginSystem.reset();
    const upload = () => uploadOf("backup-moodle2-course-3.mbz", mbz);
    const count = await inspectReq("moodle", { files: upload() });
    assert.deepEqual(count.body.data.kinds, {
      page: 5,
      assignment: 1,
      discussion: 1,
      quiz: 1,
      link: 2,
      files: 7,
    });
    const { data } = (await importReq("moodle", { files: upload() })).body;
    assert.deepEqual(
      data.items.slice(0, 3).map((item) => item.title),
      ["Water & Rock", "Rivers", "Draw a river"],
    );
    assert.equal(Object.keys(data.files).length, 7, JSON.stringify(data));
    const staged = data.files["data/levels.csv"];
    assert.equal(fs.readFileSync(staged, "utf8"), "day,level\n1,2\n");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(staged).mode & 0o777, 0o600);
    }
    Object.values(data.files).forEach((file) => fs.rmSync(file));
  });

  test("a Notion export, a zip of zips, is read as one and its files are copied out of the inner zips", async () => {
    const zip = fs.readFileSync(
      path.join(
        spec,
        "optional-plugins/importer-notion-export/tests/fixtures/garden.zip",
      ),
    );
    const on = await pluginSystem.enable(null, "importer-notion-export", {});
    assert.equal(on.status, 200, JSON.stringify(on));
    pluginSystem.reset();
    const upload = () => uploadOf("Export-0f0f0f0f.zip", zip);
    const count = await inspectReq("notion-export", { files: upload() });
    assert.deepEqual(count.body.data.kinds, { pages: 6, files: 4 });
    const { data } = (await importReq("notion-export", { files: upload() }))
      .body;
    assert.deepEqual(
      data.items.map((item) => item.slug),
      [
        "garden-handbook",
        "watering",
        "blocks-bits",
        "plants",
        "plants/bean",
        "plants/sage",
      ],
    );
    assert.deepEqual(Object.keys(data.files).sort(), [
      "50-25-plan.pdf",
      "can.png",
      "cover-photo.png",
      "rain.mp3",
    ]);
    assert.equal(
      fs.readFileSync(data.files["rain.mp3"], "utf8"),
      "ID3 made up",
    );
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(data.files["can.png"]).mode & 0o777, 0o600);
    }
    Object.values(data.files).forEach((file) => fs.rmSync(file));
  });
});
