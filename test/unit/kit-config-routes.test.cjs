"use strict";

// Kits carry site config (haxtheweb/issues#3465 Phase 4): saving a site as a
// Kit puts its region and template records and its theme settings in the
// skeleton's build.config, and createSite from that Kit writes them into the
// new site through the entity layer. The rules themselves are the shared
// KIT-* cases (entity-conformance.test.cjs); these cover the two routes.
// Also: a Kit that keeps its palette (platform feature "palette" off) keeps
// it through an Appearance save.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kit-config-"));
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const createSiteRoute = require("../../src/systemRoutes/v1/routes/createSite.js");
const {
  generateSiteSkeleton,
} = require("../../src/systemRoutes/v1/routes/siteSkeletonHelpers.js");
const EntityRegistry = require("../../src/lib/EntityRegistry.js");
const JosIndexStorage = require("../../src/lib/JosIndexStorage.js");

test.after(() => {
  fs.removeSync(testRoot);
});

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

function useTempConfigDirectory(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kit-config-system-"));
  const original = HAXCMS.configDirectory;
  HAXCMS.configDirectory = tmpDir;
  t.after(() => {
    HAXCMS.configDirectory = original;
    fs.removeSync(tmpDir);
  });
  return tmpDir;
}

function siteDirectoryFor(machineName) {
  return path.join(testRoot, "_sites", machineName);
}

function records(site, type) {
  return new JosIndexStorage(new EntityRegistry(site).getDefinition(type), {
    site,
    systemDirectory: HAXCMS.configDirectory,
  });
}

const KIT = {
  meta: { machineName: "course-kit", name: "course-kit" },
  site: { name: "course-kit", theme: "my-theme" },
  build: {
    type: "skeleton",
    structure: "from-skeleton",
    items: [
      {
        id: "home",
        title: "Home",
        slug: "home",
        order: 0,
        parent: null,
        indent: 0,
        content: "<p>Home</p>",
        metadata: {},
      },
      {
        id: "unit-1",
        title: "Unit 1",
        slug: "unit-1",
        order: 1,
        parent: null,
        indent: 0,
        content: "<p>Unit</p>",
        metadata: {},
      },
    ],
    files: [],
    config: {
      regions: [
        {
          id: "r-footer",
          title: "Footer",
          order: 0,
          metadata: {
            region: "footerPrimary",
            visibility: "everywhere",
            page: null,
          },
          content: "<p>Footer</p>",
        },
        {
          id: "r-unit",
          title: "Unit tip",
          order: 0,
          metadata: {
            region: "sidebarFirst",
            visibility: "page",
            page: "unit-1",
          },
          content: "<p>Tip</p>",
        },
        {
          id: "r-gone",
          title: "Gone",
          order: 0,
          metadata: {
            region: "sidebarFirst",
            visibility: "page",
            page: "not-here",
          },
          content: "<p>Gone</p>",
        },
      ],
      templates: [
        {
          id: "t-intro",
          title: "Intro",
          order: 0,
          metadata: { templateType: "area" },
          content: "<h2>Intro</h2>",
        },
      ],
    },
  },
};

describe("Kits carry site config", () => {
  test("a site made from a Kit gets its regions and templates, and hears what was skipped", async (t) => {
    const configDir = useTempConfigDirectory(t);
    fs.ensureDirSync(path.join(configDir, "skeletons"));
    fs.writeFileSync(
      path.join(configDir, "skeletons", "course-kit.json"),
      JSON.stringify(KIT),
    );
    t.mock.method(HAXCMS, "getThemes", () => ({
      "my-theme": { element: "my-theme", name: "My Theme", variables: {} },
    }));
    const res = stubRes();
    await createSiteRoute(
      {
        headers: {},
        body: {
          site: { name: "Kit Made Site" },
          build: {
            structure: "from-skeleton",
            skeletonMachineName: "course-kit",
            // what the request says is never the Kit's config
            config: {
              templates: [
                { id: "t-forged", title: "Forged", content: "<p>no</p>" },
              ],
            },
          },
        },
      },
      res,
    );
    assert.equal(res.sent.status, 200);
    assert.deepEqual(res.sent.data.warnings, [
      { type: "region", id: "r-gone", reason: "page-not-in-site" },
    ]);
    const site = {
      siteDirectory: siteDirectoryFor("kit-made-site"),
      manifest: JSON.parse(
        fs.readFileSync(
          path.join(siteDirectoryFor("kit-made-site"), "site.json"),
          "utf8",
        ),
      ),
    };
    assert.deepEqual(
      records(site, "region")
        .readIndex("site")
        .map((r) => r.id),
      ["r-footer", "r-unit"],
    );
    assert.deepEqual(
      records(site, "template")
        .readIndex("site")
        .map((r) => r.id),
      ["t-intro"],
    );
    assert.equal(
      records(site, "template").get("t-intro", { scope: "site" }).content,
      "<h2>Intro</h2>",
    );
  });

  test("saving a site as a Kit carries its site-scope records and theme settings", async (t) => {
    useTempConfigDirectory(t);
    const siteDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "kit-source-"));
    t.after(() => fs.removeSync(siteDirectory));
    const site = {
      siteDirectory,
      manifest: {
        id: "5f0c2b9e-1d3a-4c6b-8e7f-0a1b2c3d4e5f",
        title: "Source",
        metadata: {
          site: { name: "source" },
          theme: {
            element: "custom-geo-theme",
            path: "./custom/build/custom.es6.js",
          },
        },
        items: [],
      },
    };
    t.mock.method(HAXCMS, "getThemes", () => ({}));
    await records(site, "region").put(
      {
        id: "r-footer",
        title: "Footer",
        order: 0,
        metadata: {
          region: "footerPrimary",
          visibility: "everywhere",
          page: null,
        },
        content: "<p>Footer</p>",
      },
      { scope: "site" },
    );
    await records(site, "template").put(
      {
        id: "t-mine",
        title: "Mine",
        order: 0,
        metadata: { templateType: "area" },
        content: "<p>Mine</p>",
      },
      { scope: "user" },
    );
    fs.ensureDirSync(path.join(siteDirectory, "_config", "themes"));
    fs.writeFileSync(
      path.join(siteDirectory, "_config", "themes", "custom-geo-theme.json"),
      JSON.stringify({ values: { tagline: "Hi" }, schemaVersion: 1 }),
    );
    const skeleton = await generateSiteSkeleton(site);
    assert.deepEqual(skeleton.build.config, {
      regions: [
        {
          id: "r-footer",
          title: "Footer",
          order: 0,
          metadata: {
            region: "footerPrimary",
            visibility: "everywhere",
            page: null,
          },
          content: "<p>Footer</p>",
        },
      ],
      themeSettings: { "custom-geo-theme": { values: { tagline: "Hi" } } },
    });
  });
});

// haxtheweb/issues#3566
test("save-as-template names the file, never its path, and its link returns the Kit", async (t) => {
  const saveSiteAsTemplate = require("../../src/systemRoutes/v1/routes/saveSiteAsTemplate.js");
  const settingsRoutes = require("../../src/systemRoutes/v1/settings.js");
  const configDirectory = useTempConfigDirectory(t);
  t.mock.method(HAXCMS, "validateRequestToken", () => true);
  t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
  assert.ok(await HAXCMS.loadSite("chess-club", true));
  const res = stubRes();
  await saveSiteAsTemplate(
    { headers: {}, query: {}, body: { site: { name: "chess-club" } } },
    res,
  );
  const data = res.sent && res.sent.data;
  assert.ok(data && data.saved, JSON.stringify(res));
  assert.deepEqual(Object.keys(data).sort(), [
    "filename",
    "link",
    "name",
    "saved",
  ]);
  const text = JSON.stringify(res.sent);
  assert.ok(!text.includes(testRoot) && !text.includes(configDirectory), text);
  assert.equal(data.link, "/system/api/v1/skeletons/chess-club");
  assert.ok(
    fs.pathExistsSync(
      path.join(configDirectory, "user", "skeletons", data.filename),
    ),
  );
  const kit = stubRes();
  await settingsRoutes.getSkeleton(
    {
      headers: {},
      query: { user_token: "x" },
      params: { skeletonName: data.link.split("/").pop() },
      get: () => undefined,
    },
    kit,
  );
  const answer = kit.sent || kit.body;
  assert.ok(
    JSON.stringify(answer).includes('"machineName":"chess-club"'),
    JSON.stringify(answer).slice(0, 300),
  );
});
