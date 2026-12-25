"use strict";

// The media sources that need a key are plugins (haxtheweb/issues#3567): a key
// saved in core moves to its plugin, which is turned on for every site.
// Twin of haxcms-php tests/Unit/MediaSourcePluginsTest.php (same case names).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const apiKeys = require("../../src/lib/apiKeys.js");
const media = require("../../src/lib/mediaSourcePlugins.js");
const generateAppStore = require("../../src/systemRoutes/v1/routes/generateAppStore.js");
const getApiKeys = require("../../src/systemRoutes/v1/routes/getApiKeys.js");
const saveApiKeys = require("../../src/systemRoutes/v1/routes/saveApiKeys.js");

const ALL = ["youtube", "vimeo", "giphy", "unsplash", "flickr"];

function install(t, { file = null, config = null, iam = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "media-sources-"));
  const dir = path.join(root, "_config");
  fs.ensureDirSync(path.join(dir, "settings"));
  if (file) {
    fs.writeFileSync(
      path.join(dir, "settings", "apiKeys.json"),
      JSON.stringify(file),
    );
  }
  const was = {
    configDirectory: HAXCMS.configDirectory,
    appStore: HAXCMS.config.appStore,
    iam: HAXCMS.config.iam,
  };
  HAXCMS.configDirectory = dir;
  HAXCMS.config.appStore = config ? { apiKeys: config } : undefined;
  HAXCMS.config.iam = iam || undefined;
  pluginSystem.configure({ root, configDirectory: dir });
  t.after(() => {
    HAXCMS.configDirectory = was.configDirectory;
    for (const k of ["appStore", "iam"]) {
      if (was[k] === undefined) {
        delete HAXCMS.config[k];
      } else {
        HAXCMS.config[k] = was[k];
      }
    }
    pluginSystem.configure({});
    fs.removeSync(root);
  });
  return dir;
}

const readJson = (file) =>
  fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
const record = (dir, id) =>
  readJson(path.join(dir, "plugins", `${id}.json`)) || {};
const secret = (dir, id) =>
  readJson(path.join(dir, "plugins", "secrets", `${id}.json`)) || {};
const coreKeys = (dir) =>
  readJson(path.join(dir, "settings", "apiKeys.json")) || {};
const statusOf = async (id) => (await pluginSystem.systemHost()).get(id).status;

function stubRes() {
  return {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

// the sources the editor is given for a site
async function sourceApps(t) {
  const site = {
    name: "demo",
    siteDirectory: path.join(HAXCMS.configDirectory, "..", "_sites", "demo"),
    manifest: {
      id: "media-sources-demo",
      metadata: { site: { name: "demo" } },
      items: [],
    },
  };
  fs.ensureDirSync(site.siteDirectory);
  t.mock.method(HAXCMS, "loadSite", async () => site);
  t.mock.method(HAXCMS, "validateRequestToken", () => true);
  t.mock.method(HAXCMS, "siteConnectionJSON", () => ({
    details: { title: "Site files" },
  }));
  const res = stubRes();
  await generateAppStore(
    {
      headers: { "x-haxcms-site-token": "t", host: "localhost" },
      query: { siteName: "demo" },
      get: () => "localhost",
    },
    res,
  );
  assert.equal(res.statusCode, 200);
  assert.ok(!JSON.stringify(res.body).includes("-secret"), "no key is sent");
  return res.body.apps;
}

// their titles, as the editor's list shows them
const sources = async (t) =>
  (await sourceApps(t)).map((a) => a.details.title.toLowerCase()).sort();

async function saveScreen(t, keys) {
  t.mock.method(HAXCMS, "validateRequestToken", () => true);
  const res = stubRes();
  await saveApiKeys(
    { headers: { "x-haxcms-user-token": "t" }, body: { apiKeys: keys } },
    res,
  );
  return res;
}

test("every saved key moves to its plugin, which is turned on", async (t) => {
  const file = { anthropic: "ant-secret" };
  for (const id of ALL) {
    file[id] = `${id}-secret`;
  }
  const dir = install(t, { file });
  assert.deepEqual(await media.moveSavedKeys(HAXCMS), []);
  for (const id of ALL) {
    assert.equal(record(dir, id).enabled, true, id);
    assert.equal(secret(dir, id).apiKey, `${id}-secret`, id);
    assert.ok(!JSON.stringify(record(dir, id)).includes("-secret"), id);
    assert.equal(coreKeys(dir)[id], "", id);
    assert.equal(await statusOf(id), "active", id);
  }
  assert.equal(coreKeys(dir).anthropic, "ant-secret");
  if (process.platform !== "win32") {
    const mode = fs.statSync(
      path.join(dir, "plugins", "secrets", "youtube.json"),
    ).mode;
    assert.equal(mode & 0o777, 0o600);
  }
});

test("the editor lists each source once, before and after", async (t) => {
  install(t, { file: { youtube: "yt-secret", flickr: "fl-secret" } });
  const expected = ["flickr", "site files", "wikipedia", "youtube"];
  assert.deepEqual(await sources(t), expected);
  assert.deepEqual(await sources(t), expected);
});

test("each source searches through its plugin's own route on this site", async (t) => {
  const file = {};
  for (const id of ALL) {
    file[id] = `${id}-secret`;
  }
  install(t, { file });
  const apps = await sourceApps(t);
  for (const id of ALL) {
    const app = apps.find((a) => a.details.title.toLowerCase() === id);
    assert.match(
      app.connection.url,
      new RegExp(`^[^/]+/.*x/api/v1/plugins/${id}$`),
    );
    assert.equal(app.connection.operations.browse.endPoint, "search");
    assert.equal(app.connection.headers["X-HAXCMS-Site-Token"], "t");
  }
});

test("with no key saved nothing is turned on", async (t) => {
  const dir = install(t);
  assert.deepEqual(await media.moveSavedKeys(HAXCMS), []);
  assert.deepEqual(record(dir, "youtube"), {});
  assert.deepEqual(await sources(t), ["site files", "wikipedia"]);
});

test("turning the plugin off removes the source and it stays off", async (t) => {
  const dir = install(t, { file: { youtube: "yt-secret" } });
  await media.moveSavedKeys(HAXCMS);
  assert.equal((await pluginSystem.disable(null, "youtube")).status, 200);
  assert.deepEqual(await sources(t), ["site files", "wikipedia"]);
  assert.equal(record(dir, "youtube").enabled, false);
});

test("a key in config.json moves once and config.json is left alone", async (t) => {
  const dir = install(t, { config: { vimeo: "vm-secret" } });
  await media.moveSavedKeys(HAXCMS);
  assert.equal(secret(dir, "vimeo").apiKey, "vm-secret");
  assert.equal(HAXCMS.config.appStore.apiKeys.vimeo, "vm-secret");
  await pluginSystem.saveSettings(null, "vimeo", { apiKey: "new-secret" });
  await media.moveSavedKeys(HAXCMS);
  assert.equal(secret(dir, "vimeo").apiKey, "new-secret");
  await pluginSystem.disable(null, "vimeo");
  await media.moveSavedKeys(HAXCMS);
  assert.equal(record(dir, "vimeo").enabled, false);
});

test("a plugin already turned off stays off, and gets the key when turned on", async (t) => {
  const dir = install(t, { file: { giphy: "gp-secret" } });
  await pluginSystem.enable(null, "giphy");
  await pluginSystem.disable(null, "giphy");
  assert.deepEqual(await sources(t), ["site files", "wikipedia"]);
  assert.equal(coreKeys(dir).giphy, "gp-secret");
  await pluginSystem.enable(null, "giphy");
  assert.deepEqual(await sources(t), ["giphy", "site files", "wikipedia"]);
  assert.equal(secret(dir, "giphy").apiKey, "gp-secret");
  assert.equal(coreKeys(dir).giphy, "");
});

test("a key the plugin already has is kept", async (t) => {
  const dir = install(t, { file: { youtube: "old-secret" } });
  await pluginSystem.enable(null, "youtube");
  await pluginSystem.saveSettings(null, "youtube", { apiKey: "own-secret" });
  await media.moveSavedKeys(HAXCMS);
  assert.equal(secret(dir, "youtube").apiKey, "own-secret");
  assert.equal(coreKeys(dir).youtube, "");
});

test("a blocked plugin is not turned on and core does not offer it", async (t) => {
  const dir = install(t, { file: { youtube: "yt-secret" } });
  fs.outputFileSync(
    path.join(dir, "plugins", "plugins.yaml"),
    "version: 1\nblocked: [youtube]\n",
  );
  pluginSystem.reset();
  assert.deepEqual(await sources(t), ["site files", "wikipedia"]);
  assert.deepEqual(record(dir, "youtube"), {});
  assert.equal(coreKeys(dir).youtube, "yt-secret");
});

test("on HAXiam everything stays as it was", async (t) => {
  const file = { youtube: "yt-secret" };
  const dir = install(t, { file, iam: true });
  assert.deepEqual(await media.moveSavedKeys(HAXCMS), ALL);
  assert.deepEqual(await sources(t), ["site files", "wikipedia", "youtube"]);
  assert.deepEqual(coreKeys(dir), file);
  assert.deepEqual(record(dir, "youtube"), {});
  assert.equal((await media.readSettingsKeys(HAXCMS)).youtube, "yt-secret");
  const res = await saveScreen(t, { youtube: "two-secret" });
  assert.equal(res.body.data.youtube, "two-secret");
  assert.equal(coreKeys(dir).youtube, "two-secret");
});

test("with plugins switched off everything stays as it was", async (t) => {
  const dir = install(t, { file: { youtube: "yt-secret" } });
  const was = process.env.HAXCMS_PLUGINS;
  process.env.HAXCMS_PLUGINS = "off";
  t.after(() => {
    if (was === undefined) {
      delete process.env.HAXCMS_PLUGINS;
    } else {
      process.env.HAXCMS_PLUGINS = was;
    }
  });
  assert.deepEqual(await media.moveSavedKeys(HAXCMS), ALL);
  assert.equal(coreKeys(dir).youtube, "yt-secret");
});

test("when a move fails core goes on offering the source and tries again", async (t) => {
  const dir = install(t, { file: { youtube: "yt-secret" } });
  const warnings = [];
  t.mock.method(console, "warn", (m) => warnings.push(String(m)));
  const save = t.mock.method(pluginSystem, "saveSettings", async () => {
    throw new Error("disk full");
  });
  assert.deepEqual(await sources(t), ["site files", "wikipedia", "youtube"]);
  assert.equal(coreKeys(dir).youtube, "yt-secret");
  assert.ok(warnings.some((w) => w.includes("youtube")));
  assert.ok(!warnings.some((w) => w.includes("yt-secret")));
  save.mock.restore();
  assert.deepEqual(await sources(t), ["site files", "wikipedia", "youtube"]);
  assert.equal(secret(dir, "youtube").apiKey, "yt-secret");
  assert.equal(coreKeys(dir).youtube, "");
});

test("requests that arrive together move a key once", async (t) => {
  const dir = install(t, {
    file: { youtube: "yt-secret", vimeo: "vm-secret" },
  });
  const enable = t.mock.method(pluginSystem, "enable");
  const all = await Promise.all(
    Array.from({ length: 5 }, () => media.moveSavedKeys(HAXCMS)),
  );
  assert.deepEqual(all, [[], [], [], [], []]);
  assert.equal(enable.mock.callCount(), 2);
  assert.equal(secret(dir, "vimeo").apiKey, "vm-secret");
});

test("the API Keys screen leaves out plugin keys and never sends one", async (t) => {
  install(t, { file: { youtube: "yt-secret", anthropic: "ant-key" } });
  const res = stubRes();
  await getApiKeys({}, res);
  assert.deepEqual(res.body.data, { anthropic: "ant-key" });
});

test("a key typed on the API Keys screen goes to the plugin", async (t) => {
  const dir = install(t, { file: { youtube: "yt-secret" } });
  const res = await saveScreen(t, {
    youtube: "",
    giphy: "gp-secret",
    anthropic: "a",
  });
  assert.deepEqual(res.body, { status: 200, data: { anthropic: "a" } });
  assert.equal(secret(dir, "giphy").apiKey, "gp-secret");
  assert.equal(record(dir, "giphy").enabled, true);
  // an empty field is not a request to forget the plugin's key
  assert.equal(secret(dir, "youtube").apiKey, "yt-secret");
  assert.equal(record(dir, "youtube").enabled, true);
  assert.equal(coreKeys(dir).giphy, "");
  assert.equal(coreKeys(dir).anthropic, "a");
});

test("removeApiKeys leaves the other keys and does not create a file", async (t) => {
  const dir = install(t);
  await apiKeys.removeApiKeys(HAXCMS, ["youtube"]);
  assert.ok(!fs.existsSync(path.join(dir, "settings", "apiKeys.json")));
  await apiKeys.writeApiKeys(HAXCMS, { youtube: "a", vimeo: "b" });
  await apiKeys.removeApiKeys(HAXCMS, ["youtube"]);
  assert.equal(coreKeys(dir).youtube, "");
  assert.equal(coreKeys(dir).vimeo, "b");
});
