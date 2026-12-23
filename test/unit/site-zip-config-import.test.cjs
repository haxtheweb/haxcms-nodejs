"use strict";

// Importing a site zip carries its site config (haxtheweb/issues#2743,
// json-outline-schema ENTITIES.md "Importing a site zip carries its site
// config"): what the zip's _config kept (site-scope regions and templates,
// the active theme's settings, the lineage) comes back from the zip import
// and createSite saves it through the entity layer. Mirrors haxcms-php's
// SiteZipConfigImportTest.
//
// Constraints honored: CommonJS (.cjs), require(), node:test + node:assert/strict.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const JSZip = require("jszip");
const { randomUUID } = require("crypto");

process.env.HAXCMS_SITE_ZIP_IMPORT = "true";
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "site-zip-config-"));
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
HAXCMS.configDirectory = path.join(testRoot, "_config");
fs.ensureDirSync(HAXCMS.configDirectory);
const {
  convertHaxcmsToSite,
} = require("../../src/systemRoutes/v1/routes/imports/convertHaxcmsToSite.js");
const createSite = require("../../src/systemRoutes/v1/routes/createSite.js");
const EntityRegistry = require("../../src/lib/EntityRegistry.js");
const JosIndexStorage = require("../../src/lib/JosIndexStorage.js");
const lineage = require("../../src/lib/lineage.js");
const {
  getBulkImportStagingRoot,
} = require("../../src/lib/stageRemoteFile.js");

const LINEAGE = [
  {
    title: "Intro to the Web",
    source: "https://course.example.edu/intro-to-the-web/",
    author: { name: "Example University", url: "https://example.edu/" },
    license: {
      id: "CC-BY-SA-4.0",
      url: "https://creativecommons.org/licenses/by-sa/4.0/",
    },
    modified: false,
    date: "2026-09-01",
  },
];

const REGION = {
  id: "r-footer",
  title: "r-footer",
  order: 0,
  metadata: { region: "footerPrimary", visibility: "everywhere", page: null },
  content: "<p>Footer</p>",
};
const TEMPLATE = {
  id: "t-intro",
  title: "t-intro",
  order: 0,
  metadata: { templateType: "area" },
  content: "<h2>Intro</h2>",
};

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

function jos(site, type) {
  return new JosIndexStorage(new EntityRegistry(site).getDefinition(type), {
    site,
    systemDirectory: HAXCMS.configDirectory,
  });
}

// a downloaded site: site.json, a page and the _config a site keeps
async function siteFolder(name, { lineageEntries, extra } = {}) {
  const dir = path.join(testRoot, "source", name);
  fs.ensureDirSync(path.join(dir, "pages", "home"));
  const manifest = {
    id: randomUUID(),
    title: "Remixed course",
    description: "",
    metadata: {
      site: { name },
      theme: { element: "clean-one" },
    },
    items: [
      {
        id: "home",
        title: "Home",
        location: "pages/home/index.html",
        parent: null,
        indent: 0,
        order: 0,
        metadata: {},
      },
    ],
  };
  fs.writeJsonSync(path.join(dir, "site.json"), manifest);
  fs.writeFileSync(path.join(dir, "pages", "home", "index.html"), "<p>Hi</p>");
  const site = { siteDirectory: dir, manifest };
  await jos(site, "region").put(REGION, { scope: "site" });
  await jos(site, "template").put(TEMPLATE, { scope: "site" });
  fs.ensureDirSync(path.join(dir, "_config", "themes"));
  fs.writeJsonSync(path.join(dir, "_config", "themes", "clean-one.json"), {
    values: { tagline: "Hi" },
    schemaVersion: 1,
  });
  fs.writeJsonSync(path.join(dir, "_config", "themes", "other-theme.json"), {
    values: { x: "y" },
    schemaVersion: 1,
  });
  if (lineageEntries) {
    fs.writeJsonSync(path.join(dir, "_config", "lineage.json"), {
      entries: lineageEntries,
    });
  }
  if (extra) {
    extra(dir);
  }
  return dir;
}

async function zipOf(dir) {
  const zip = new JSZip();
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(dir, rel), {
      withFileTypes: true,
    })) {
      const child = rel ? rel + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        walk(child);
      } else {
        zip.file(child, fs.readFileSync(path.join(dir, child)));
      }
    }
  };
  walk("");
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

async function importZip(buffer) {
  const file = path.join(
    testRoot,
    "upload-" + Math.random().toString(36).slice(2),
  );
  fs.writeFileSync(file, buffer);
  const res = stubRes();
  await convertHaxcmsToSite(
    {
      body: {},
      params: {},
      headers: {},
      query: {},
      files: [{ path: file, originalname: "site.zip", size: buffer.length }],
    },
    res,
  );
  return res;
}

async function make(name, build) {
  const res = stubRes();
  await createSite(
    {
      headers: {},
      body: {
        site: { name, theme: "clean-one" },
        build: Object.assign({ type: "haxcms", structure: "import" }, build),
      },
    },
    res,
  );
  assert.equal(res.sent && res.sent.status, 200, JSON.stringify(res.body));
  return {
    res,
    site: {
      siteDirectory: path.join(testRoot, "_sites", name),
      manifest: fs.readJsonSync(
        path.join(testRoot, "_sites", name, "site.json"),
      ),
    },
  };
}

describe("a site zip import carries what its _config kept", () => {
  test("config and lineage come back, the active theme's settings only, nothing left staged", async () => {
    const staging = getBulkImportStagingRoot();
    const res = await importZip(
      await zipOf(await siteFolder("carried", { lineageEntries: LINEAGE })),
    );
    assert.equal(res.statusCode, null, JSON.stringify(res.body));
    const data = res.body.data;
    assert.deepEqual(data.config, {
      regions: [REGION],
      templates: [TEMPLATE],
      themeSettings: { "clean-one": { values: { tagline: "Hi" } } },
    });
    assert.deepEqual(data.lineage, LINEAGE);
    assert.deepEqual(
      fs.readdirSync(staging).filter((n) => n.startsWith("site-config-")),
      [],
      "the copy of _config is removed",
    );
  });

  test("a zip with no _config gives null, and a lineage that breaks the rules is left out", async () => {
    const bare = await siteFolder("bare");
    fs.removeSync(path.join(bare, "_config"));
    const none = await importZip(await zipOf(bare));
    assert.equal(none.body.data.config, null);
    assert.equal(none.body.data.lineage, null);

    const broken = LINEAGE.map((e) => Object.assign({}, e, { modified: true }));
    const res = await importZip(
      await zipOf(await siteFolder("broken", { lineageEntries: broken })),
    );
    assert.equal(res.body.data.lineage, null);
    assert.ok(res.body.data.config, "the rest still comes back");
  });

  test("the plugins the site had on come back as ids; a list that isn't one is left out", async () => {
    const withList = async (name, doc) => {
      const dir = await siteFolder(name, {
        extra(d) {
          fs.outputJsonSync(
            path.join(d, "_config", "plugins", "enabled.json"),
            doc,
          );
        },
      });
      return (await importZip(await zipOf(dir))).body.data.plugins;
    };
    assert.deepEqual(
      await withList("plugged", {
        schemaVersion: 1,
        enabled: ["quick-poll", "comments", "comments"],
      }),
      ["comments", "quick-poll"],
    );
    assert.equal(
      await withList("badly-plugged", {
        schemaVersion: 1,
        enabled: ["../../x"],
      }),
      null,
    );
    const none = await importZip(await zipOf(await siteFolder("unplugged")));
    assert.equal(none.body.data.plugins, null);
  });

  test("only the site config files are read: private and unknown _config files are not", async () => {
    const dir = await siteFolder("private", {
      extra(d) {
        fs.writeJsonSync(path.join(d, "_config", "config.json"), {
          secret: "x",
        });
        fs.ensureDirSync(path.join(d, "_config", "entities"));
        fs.writeJsonSync(path.join(d, "_config", "entities", "users.json"), {
          items: [{ id: "admin" }],
        });
      },
    });
    const res = await importZip(await zipOf(dir));
    const text = JSON.stringify(res.body.data.config);
    assert.ok(!text.includes("secret") && !text.includes("admin"));
  });
});

describe("createSite saves an import's config and lineage", () => {
  test("regions, templates and lineage are saved through the entity layer; a theme with no form is reported", async () => {
    const res = await importZip(
      await zipOf(await siteFolder("source-a", { lineageEntries: LINEAGE })),
    );
    const data = res.body.data;
    const { res: made, site } = await make("remix-a", {
      items: data.items,
      config: data.config,
      lineage: data.lineage,
    });
    assert.deepEqual(
      jos(site, "region")
        .readIndex("site")
        .map((i) => i.id),
      ["r-footer"],
    );
    assert.deepEqual(
      jos(site, "template")
        .readIndex("site")
        .map((i) => i.id),
      ["t-intro"],
    );
    assert.deepEqual(lineage.entriesOf(site), LINEAGE);
    assert.deepEqual(made.sent.data.warnings, [
      { type: "themeSettings", id: "clean-one", reason: "no-form" },
    ]);
  });

  test("an offer's lineage that extends the zip's is saved whole", async () => {
    const extended = LINEAGE.concat([
      {
        title: "Remixed course",
        source: "https://remix.example.com/course/",
        author: { name: "A Teacher" },
        license: {
          id: "CC-BY-SA-4.0",
          url: "https://creativecommons.org/licenses/by-sa/4.0/",
        },
        modified: true,
        date: "2026-12-01",
      },
    ]);
    const { site } = await make("remix-b", { items: [], lineage: extended });
    assert.deepEqual(lineage.entriesOf(site), extended);
  });

  test("a lineage that breaks the rules is reported and the site still made", async () => {
    const { res, site } = await make("remix-c", {
      items: [],
      lineage: [
        Object.assign({}, LINEAGE[0], { source: "javascript:alert(1)" }),
      ],
    });
    assert.deepEqual(lineage.entriesOf(site), []);
    assert.deepEqual(res.sent.data.warnings, [
      { type: "lineage", id: "lineage", reason: "invalid-lineage" },
    ]);
  });

  test("a region whose markup carries a script is cleaned like a save through its route", async () => {
    const { site } = await make("remix-d", {
      items: [],
      config: {
        regions: [
          Object.assign({}, REGION, {
            content: "<p>Footer</p><script>alert(1)</script>",
          }),
        ],
      },
    });
    const saved = jos(site, "region").get("r-footer", { scope: "site" });
    assert.ok(saved.content.indexOf("<script") === -1, saved.content);
  });

  test("config and lineage are ignored for any structure but import", async () => {
    const res = stubRes();
    await createSite(
      {
        headers: {},
        body: {
          site: { name: "not-import", theme: "clean-one" },
          build: {
            type: "course",
            structure: "course",
            config: { regions: [REGION] },
            lineage: LINEAGE,
          },
        },
      },
      res,
    );
    assert.equal(res.sent && res.sent.status, 200, JSON.stringify(res.body));
    const site = {
      siteDirectory: path.join(testRoot, "_sites", "not-import"),
      manifest: fs.readJsonSync(
        path.join(testRoot, "_sites", "not-import", "site.json"),
      ),
    };
    assert.deepEqual(jos(site, "region").readIndex("site"), []);
    assert.deepEqual(lineage.entriesOf(site), []);
  });
});

describe("a site's own theme keeps its settings and the form to change them", () => {
  const FORM = {
    configure: [{ property: "tagline", inputMethod: "textfield" }],
  };
  async function ownThemeZip(name, settings) {
    return zipOf(
      await siteFolder(name, {
        extra(dir) {
          const manifest = fs.readJsonSync(path.join(dir, "site.json"));
          manifest.metadata.theme = {
            element: "custom-geo-theme",
            path: "./custom/build/custom.es6.js",
            settings,
          };
          fs.writeJsonSync(path.join(dir, "site.json"), manifest);
          fs.ensureDirSync(path.join(dir, "custom", "build"));
          fs.writeFileSync(
            path.join(dir, "custom", "build", "custom.es6.js"),
            "export class GeoTheme {}",
          );
          fs.ensureDirSync(path.join(dir, "custom", "geo-settings"));
          fs.writeJsonSync(
            path.join(dir, "custom", "geo-settings", "settings.json"),
            FORM,
          );
          fs.writeJsonSync(
            path.join(dir, "custom", "geo-settings", "settings.defaults.json"),
            { tagline: "Hello" },
          );
          fs.writeJsonSync(
            path.join(dir, "_config", "themes", "custom-geo-theme.json"),
            { values: { tagline: "Howdy" }, schemaVersion: 1 },
          );
        },
      }),
    );
  }
  async function makeOwn(name, data) {
    const res = stubRes();
    await createSite(
      {
        headers: {},
        body: {
          site: { name, theme: data.site.theme },
          build: {
            type: "haxcms",
            structure: "import",
            items: data.items,
            siteFiles: data.siteFiles,
            config: data.config,
          },
        },
      },
      res,
    );
    assert.equal(res.sent && res.sent.status, 200, JSON.stringify(res.body));
    const dir = path.join(testRoot, "_sites", name);
    return { res, dir, manifest: fs.readJsonSync(path.join(dir, "site.json")) };
  }

  test("the form is written, the theme names it and the values are saved through it", async () => {
    const data = (
      await importZip(
        await ownThemeZip("own-a", "custom/geo-settings/settings.json"),
      )
    ).body.data;
    assert.deepEqual(data.config.themeSettings, {
      "custom-geo-theme": {
        values: { tagline: "Howdy" },
        form: "custom/geo-settings/settings.json",
      },
    });
    const { res, dir, manifest } = await makeOwn("own-a", data);
    assert.equal(manifest.metadata.theme.element, "custom-geo-theme");
    assert.equal(
      manifest.metadata.theme.settings,
      "custom/geo-settings/settings.json",
    );
    assert.deepEqual(
      fs.readJsonSync(
        path.join(dir, "custom", "geo-settings", "settings.json"),
      ),
      FORM,
    );
    assert.deepEqual(
      fs.readJsonSync(
        path.join(dir, "_config", "themes", "custom-geo-theme.json"),
      ).values,
      { tagline: "Howdy" },
    );
    assert.equal(res.sent.data.warnings, undefined);
  });

  test("a form named in config that was not written is not named, and is reported", async () => {
    const data = (
      await importZip(
        await ownThemeZip("own-b", "custom/geo-settings/settings.json"),
      )
    ).body.data;
    delete data.siteFiles["custom/geo-settings/settings.json"];
    const { res, manifest } = await makeOwn("own-b", data);
    assert.equal(manifest.metadata.theme.settings, undefined);
    assert.deepEqual(res.sent.data.warnings, [
      { type: "themeSettings", id: "custom-geo-theme", reason: "no-form" },
    ]);
  });

  test("a registry theme never takes a form path from config", async () => {
    const { res, site } = await make("own-c", {
      items: [],
      config: {
        themeSettings: {
          "clean-one": {
            values: {},
            form: "custom/geo-settings/settings.json",
          },
        },
      },
    });
    assert.equal(site.manifest.metadata.theme.settings, undefined);
    assert.deepEqual(res.sent.data.warnings, [
      { type: "themeSettings", id: "clean-one", reason: "no-form" },
    ]);
  });
});

test.after(() => {
  fs.removeSync(testRoot);
});
