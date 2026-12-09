"use strict";

// Read-only entity adapters (haxtheweb/issues#3055): theme, skeleton, site,
// item and system, and GET /system/api/v1/entities/{type}[/{key}].
// haxcms-php has the same tests in tests/Unit/ReadOnlyStorageTest.php.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const EntityRegistry = require("../../src/lib/EntityRegistry.js");
const {
  registerReadOnlyStorage,
  ReadOnlyStorageError,
} = require("../../src/lib/ReadOnlyStorage.js");
const systemEntityRecords = require("../../src/systemRoutes/v1/routes/systemEntityRecords.js");

function stubRes() {
  return {
    statusCode: null,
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

// a temp HAXCMS_ROOT with two sites and a config folder
function useTempHaxcms(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hax-readonly-"));
  const saved = {
    HAXCMS_ROOT: HAXCMS.HAXCMS_ROOT,
    sitesDirectory: HAXCMS.sitesDirectory,
    configDirectory: HAXCMS.configDirectory,
    basePath: HAXCMS.basePath,
  };
  HAXCMS.HAXCMS_ROOT = root;
  HAXCMS.sitesDirectory = "_sites";
  HAXCMS.configDirectory = path.join(root, "_config");
  HAXCMS.basePath = "/";
  fs.mkdirSync(path.join(root, "_config"), { recursive: true });
  const writeSite = (folder, name, items) => {
    fs.mkdirSync(path.join(root, "_sites", folder), { recursive: true });
    fs.writeFileSync(
      path.join(root, "_sites", folder, "site.json"),
      JSON.stringify({
        id: `uuid-${folder}`,
        title: name,
        metadata: { site: { name } },
        items,
      }),
    );
  };
  writeSite("alpha", "alpha", [
    { id: "item-1", slug: "welcome", title: "Welcome" },
    { id: "item-2", slug: "about", title: "About" },
  ]);
  writeSite("beta", "beta", []);
  fs.mkdirSync(path.join(root, "_sites", "broken"), { recursive: true });
  fs.writeFileSync(path.join(root, "_sites", "broken", "site.json"), "{ nope");
  t.mock.method(HAXCMS, "getThemes", () => ({
    "theme-a": { element: "theme-a", name: "Theme A" },
    "theme-c": { element: "theme-c", name: "Theme C", hidden: true },
  }));
  t.after(() => {
    Object.assign(HAXCMS, saved);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function registryWith(context) {
  const registry = new EntityRegistry();
  registerReadOnlyStorage(registry, context);
  return registry;
}

describe("read-only adapters", () => {
  test("every read-only type declares enabled storage", () => {
    const registry = new EntityRegistry();
    for (const type of ["item", "theme", "skeleton", "site", "system"]) {
      const definition = registry.getDefinition(type);
      assert.equal(definition.getStorageBlock().enabled, true, type);
      assert.equal(definition.isReadOnly(), true, type);
    }
  });

  test("theme lists the visible themes with their enabled flag, without writing", async (t) => {
    const root = useTempHaxcms(t);
    const storage = registryWith({}).getStorage("theme");
    const themes = (await storage.list()).map((e) => e.getFields());
    assert.deepEqual(
      themes.map((theme) => theme.element),
      ["theme-a"],
    );
    assert.equal(typeof themes[0].enabled, "boolean");
    assert.equal((await storage.load("theme-a")).get("name"), "Theme A");
    assert.equal(await storage.load("theme-c"), null);
    assert.equal(
      fs.existsSync(
        path.join(root, "_config", "settings", "enabledThemes.json"),
      ),
      false,
      "listing never writes the enabled map",
    );
  });

  test("skeleton lists skeletons keyed by name", async (t) => {
    useTempHaxcms(t);
    const storage = registryWith({}).getStorage("skeleton");
    const skeletons = (await storage.list()).map((e) => e.getFields());
    for (const skeleton of skeletons) {
      assert.equal(skeleton.name, skeleton.machineName);
      assert.equal(typeof skeleton.enabled, "boolean");
    }
    if (skeletons.length > 0) {
      const first = await storage.load(skeletons[0].name);
      assert.equal(first.get("name"), skeletons[0].name);
    }
    assert.equal(await storage.load("no-such-skeleton"), null);
  });

  test("site lists the same records as listSites and loads by machine name", async (t) => {
    useTempHaxcms(t);
    const storage = registryWith({}).getStorage("site");
    const sites = (await storage.list()).map((e) => e.getFields());
    assert.deepEqual(sites.map((site) => site.metadata.site.name).sort(), [
      "alpha",
      "beta",
    ]);
    const alpha = await storage.load("alpha");
    assert.equal(alpha.get("metadata").pageCount, 2);
    assert.equal(alpha.get("items") == null, true, "items are not carried");
    assert.equal(await storage.load("../alpha"), null);
    assert.equal(await storage.load("broken"), null);
  });

  test("item lists one site's pages and loads by id or slug", async () => {
    const site = {
      manifest: {
        items: [
          { id: "item-1", slug: "welcome", title: "Welcome" },
          { id: "item-2", slug: "about", title: "About" },
        ],
      },
    };
    const storage = registryWith({ site }).getStorage("item");
    assert.equal((await storage.list()).length, 2);
    assert.equal((await storage.load("item-2")).get("title"), "About");
    assert.equal((await storage.load("welcome")).get("id"), "item-1");
    assert.equal(await storage.load("missing"), null);
  });

  test("item has no adapter without a site", () => {
    const storage = registryWith({}).getStorage("item");
    assert.equal(storage.constructor.name, "NotImplementedStorage");
  });

  test("system answers one record with no secrets", async (t) => {
    useTempHaxcms(t);
    const storage = registryWith({}).getStorage("system");
    const records = (await storage.list()).map((e) => e.getFields());
    assert.equal(records.length, 1);
    assert.deepEqual(Object.keys(records[0]).sort(), [
      "backend",
      "name",
      "version",
    ]);
    assert.equal((await storage.load("haxcms")).get("backend"), "nodejs");
  });

  test("save and delete refuse with read-only", async () => {
    const storage = registryWith({
      site: { manifest: { items: [] } },
    }).getStorage("item");
    await assert.rejects(
      () => storage.save({}),
      (e) => e instanceof ReadOnlyStorageError && e.code === "read-only",
    );
    await assert.rejects(
      () => storage.delete("x"),
      (e) => e.code === "read-only",
    );
  });
});

describe("GET /system/api/v1/entities/{type}[/{key}]", () => {
  test("lists a read-only type", async (t) => {
    useTempHaxcms(t);
    const res = stubRes();
    await systemEntityRecords({ params: { type: "site" } }, res);
    assert.equal(res.statusCode, null);
    assert.equal(res.body.data.type, "site");
    assert.equal(res.body.data.count, 2);
  });

  test("loads one record", async (t) => {
    useTempHaxcms(t);
    const res = stubRes();
    await systemEntityRecords({ params: { type: "site", key: "beta" } }, res);
    assert.equal(res.body.data.metadata.site.name, "beta");
  });

  test("lists config and plugin records", async (t) => {
    useTempHaxcms(t);
    const res = stubRes();
    await systemEntityRecords({ params: { type: "plugin" } }, res);
    assert.deepEqual(res.body.data, { type: "plugin", count: 0, items: [] });
  });

  test("a missing record, an unknown type, a site-level type and a bad key answer 404", async (t) => {
    useTempHaxcms(t);
    for (const params of [
      { type: "site", key: "nope" },
      { type: "nope" },
      { type: "item" },
      { type: "file" },
      { type: "plugin", key: "../escape" },
      { type: "config", key: "apiKeys" },
    ]) {
      const res = stubRes();
      await systemEntityRecords({ params }, res);
      assert.equal(res.statusCode, 404, JSON.stringify(params));
    }
  });

  test("a type whose records each have an owner (job) is not listed or loaded here", async (t) => {
    useTempHaxcms(t);
    for (const params of [
      { type: "job" },
      { type: "job", key: "job-0123456789abcdef0123" },
    ]) {
      const res = stubRes();
      await systemEntityRecords({ params }, res);
      assert.equal(res.statusCode, 404, JSON.stringify(params));
      assert.deepEqual(res.body.data, { message: "entity type not found" });
    }
  });
});
