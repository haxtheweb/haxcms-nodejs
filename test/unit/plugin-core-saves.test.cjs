"use strict";

// What plugins hear when a region, a template, a theme's settings or a system
// setting is saved (haxtheweb/issues#3564): the plugin spec's shared cases
// (conformance/core-saves.json, which haxcms-php runs too,
// PluginCoreSavesTest.php) as real requests to the real app, first with the
// fixture plugin on and then with no plugin. Then what only this backend can
// show: a moved file's regions, and the writes core makes on its own.

const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const http = require("http");
const os = require("os");
const path = require("path");

// The cases and their fixture plugin come from haxtheweb/haxcms-plugins. The
// spec copy is used once it carries them; until then, the same files kept in
// test/fixtures/plugin-core-saves.
const carried = path.join(__dirname, "../../src/lib/plugins/spec/conformance");
const conformance = fs.existsSync(path.join(carried, "core-saves.json"))
  ? carried
  : path.join(__dirname, "../fixtures/plugin-core-saves");
const { setup, cases } = fs.readJsonSync(
  path.join(conformance, "core-saves.json"),
);
const PLUGIN = setup.plugin;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-core-saves-"));
const cwd = process.cwd();
process.env.HAXCMS_ROOT = root + "/";
process.env.HAXCMS_EMBEDDED = "1";
process.env.HAXCMS_DISABLE_JWT_CHECKS = "true";
delete process.env.PORT;
delete process.env.HAXCMS_PLUGINS;
delete process.env.HAXCMS_PLUGIN_DIRS;
// where it looks for its settings folder before it makes one
process.env.HOME = root;
process.chdir(root);
fs.copySync(
  path.join(conformance, "fixtures", PLUGIN),
  path.join(root, "_plugins", PLUGIN),
);

const appModule = require("../../src/app.js");
const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const EntityRegistry = require("../../src/lib/EntityRegistry.js");
const JosIndexStorage = require("../../src/lib/JosIndexStorage.js");
const { relocate } = require("../../src/lib/fileRelocation.js");
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const themeSettings = require("../../src/lib/themeSettings.js");

let server;

before(async () => {
  await appModule.appReady;
  server = http.createServer(appModule.app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const autoloader = HAXCMS.config.appStore.autoloader;
  for (const tag of setup.blocks) {
    autoloader[tag] = `@haxtheweb/${tag}/${tag}.js`;
  }
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  process.chdir(cwd);
  fs.removeSync(root);
});

function send(method, address, body) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: server.address().port,
        method,
        path: address,
        headers: {
          "x-haxcms-user-token": "local",
          "x-haxcms-site-token": "local",
          ...(payload
            ? {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          let data = null;
          try {
            data = JSON.parse(text).data;
          } catch {
            // the assertion on the answer shows what came back
          }
          resolve({ status: res.statusCode, data, text });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

// a new site whose theme has the settings form the cases save
async function newSite(name) {
  const made = await send("POST", "/system/api/v1/sites", { site: { name } });
  assert.equal(made.status, 200, made.text);
  const site = await HAXCMS.loadSite(name);
  fs.outputJsonSync(
    path.join(site.siteDirectory, "custom", "settings.json"),
    setup.theme.form,
  );
  Object.assign(site.manifest.metadata.theme, {
    element: setup.theme.element,
    path: "./custom/build/custom.es6.js",
    settings: "custom/settings.json",
  });
  await site.manifest.save(false);
  return site;
}

// every system setting back to never saved
function forgetSettings() {
  fs.emptyDirSync(path.join(HAXCMS.configDirectory, "settings"));
  const file = path.join(HAXCMS.configDirectory, "config.json");
  const config = fs.readJsonSync(file);
  delete config.localization;
  delete config.performance;
  fs.writeJsonSync(file, config);
}

function storageOf(site, type) {
  return new JosIndexStorage(new EntityRegistry(site).getDefinition(type), {
    site,
  });
}

const HEARD = /^entity\.(before|after)\.(create|update|delete) /;
async function logs(name) {
  const site = await HAXCMS.loadSite(name);
  const lines = [];
  for (const host of [
    await pluginSystem.host(site),
    await pluginSystem.systemHost(),
  ]) {
    lines.push(
      host.log
        .filter((l) => l.plugin === PLUGIN && HEARD.test(l.message))
        .map((l) => l.message),
    );
  }
  return lines;
}

// what the plugin heard while work ran
async function heardIn(name, work) {
  const from = (await logs(name)).map((list) => list.length);
  const result = await work();
  const now = await logs(name);
  return { result, heard: now.flatMap((list, i) => list.slice(from[i])) };
}

function subset(actual, expected) {
  return Object.fromEntries(
    Object.keys(expected).map((key) => [key, actual && actual[key]]),
  );
}

async function run(name, one, on) {
  const site = await HAXCMS.loadSite(name);
  for (const { type, record } of one.seed || []) {
    await storageOf(site, type).put(record);
  }
  for (const step of one.steps) {
    const { method, path: at, body } = step.request;
    const address = at.startsWith("/x/") ? `/_sites/${name}${at}` : at;
    const label = `${method} ${at}`;
    const { result, heard } = await heardIn(name, () =>
      send(method, address, body),
    );
    const status = on || step.off === undefined ? step.status : step.off;
    assert.equal(result.status, status, `${label}: ${result.text}`);
    assert.deepEqual(heard, on ? step.heard : [], label);
    if (on && step.data) {
      assert.deepEqual(subset(result.data, step.data), step.data, label);
    }
  }
}

for (const on of [true, false]) {
  describe(`the shared cases, ${on ? "with the plugin on" : "with no plugin on"}`, () => {
    const name = on ? "saves-on" : "saves-off";
    before(async () => {
      await newSite(name);
      forgetSettings();
      const set = on
        ? await pluginSystem.enable(null, PLUGIN, {})
        : await pluginSystem.disable(null, PLUGIN, {});
      assert.equal(set.status, 200, JSON.stringify(set));
    });
    for (const one of cases) {
      test(`${one.id}: ${one.title}`, () => run(name, one, on));
    }
  });
}

describe("what only this backend's own code does", () => {
  const name = "saves-own";
  let site;
  before(async () => {
    site = await newSite(name);
    assert.equal((await pluginSystem.enable(null, PLUGIN, {})).status, 200);
  });

  test("a moved file's regions and theme settings are updates of them; a veto moves nothing", async () => {
    const regions = storageOf(site, "region");
    const metadata = {
      region: "footerPrimary",
      visibility: "everywhere",
      page: null,
    };
    const image = '<img src="files/one.jpg" alt="">';
    await regions.put({
      id: "r-image",
      title: "Image",
      metadata,
      content: image,
    });
    const form = path.join(
      site.siteDirectory,
      "_config",
      "themes",
      `${setup.theme.element}.json`,
    );
    fs.outputJsonSync(form, { values: { tagline: "files/one.jpg" } });
    let moved = 0;
    const move = (from, to) =>
      relocate(site, new Map([[from, to]]), { move: async () => moved++ });

    const { heard } = await heardIn(name, () =>
      move("files/one.jpg", "files/two.jpg"),
    );
    assert.equal(moved, 1);
    assert.match(regions.get("r-image").content, /files\/two\.jpg/);
    assert.equal(fs.readJsonSync(form).values.tagline, "files/two.jpg");
    assert.deepEqual(heard, [
      "entity.before.update region r-image was",
      `entity.before.update theme-settings ${setup.theme.element} [tagline] was`,
      "entity.after.update region r-image was",
      `entity.after.update theme-settings ${setup.theme.element} [tagline] was`,
    ]);

    await assert.rejects(
      () => move("files/two.jpg", "files/forbidden.jpg"),
      (e) => e.status === 409 && e.message === `${PLUGIN}: forbidden`,
    );
    assert.equal(moved, 1, "no file moved");
    assert.match(regions.get("r-image").content, /files\/two\.jpg/);
  });

  test("what core writes on its own fires nothing: detected themes, and a new site's records", async () => {
    const themes = await heardIn(name, () =>
      themeSettings.persistDetectedThemeDefaults(HAXCMS, { "clean-one": true }),
    );
    assert.equal(themes.result, true);
    assert.deepEqual(themes.heard, []);
    const listed = await heardIn(name, () =>
      send("GET", "/system/api/v1/themes"),
    );
    assert.equal(listed.result.status, 200);
    assert.deepEqual(listed.heard, []);
    const made = await heardIn(name, () =>
      send("POST", "/system/api/v1/sites", {
        site: { name: "saves-imported" },
        build: {
          structure: "import",
          items: [{ id: "p", title: "Page", slug: "page", order: 0 }],
          config: {
            regions: [
              {
                id: "r-new",
                title: "forbidden",
                metadata: {
                  region: "footerPrimary",
                  visibility: "everywhere",
                  page: null,
                },
                content: "",
              },
            ],
          },
        },
      }),
    );
    assert.equal(made.result.status, 200, made.result.text);
    assert.deepEqual(made.heard, []);
    assert.ok(
      storageOf(await HAXCMS.loadSite("saves-imported"), "region").get("r-new"),
    );
  });

  test("a hook that throws changes nothing about the save", async (t) => {
    const host = await pluginSystem.host(site);
    const real = host.invoke;
    let threw = 0;
    t.mock.method(Object.getPrototypeOf(host), "invoke", async function (p) {
      if (p.id === PLUGIN) {
        threw++;
        throw new Error("boom");
      }
      return real.apply(this, arguments);
    });
    const saved = await send(
      "PUT",
      `/_sites/${name}/x/api/v1/entities/region/r-throw`,
      {
        title: "Kept",
        metadata: {
          region: "footerPrimary",
          visibility: "everywhere",
          page: null,
        },
        content: "<p>Kept</p>",
      },
    );
    assert.equal(saved.status, 200, saved.text);
    assert.equal(threw, 2, "before and after ran");
    assert.equal(
      storageOf(site, "region").get("r-throw").content,
      "<p>Kept</p>",
    );
  });
});
