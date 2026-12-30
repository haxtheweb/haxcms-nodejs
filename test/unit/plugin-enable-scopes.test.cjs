"use strict";

// Where a plugin can be turned on (enableScopes) and which plugins a shared
// deployment offers its site owners (the sitePlugins enabled list),
// haxcms-plugins spec/03. Mirrors haxcms-php tests/Unit/PluginEnableScopesTest.php.
//
// Constraints honored: CommonJS (.cjs), require(), node:test + node:assert/strict, no optional chaining.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const BOILERPLATE_SYSTEMSETUP = path.join(
  __dirname,
  "..",
  "..",
  "src",
  "boilerplate",
  "systemsetup",
);
const originalCwd = process.cwd();
const originalRoot = process.env.HAXCMS_ROOT;
const originalDirs = process.env.HAXCMS_PLUGIN_DIRS;
const originalPlugins = process.env.HAXCMS_PLUGINS;
const tempRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "haxcms-enable-scopes-"),
);
const runtimeRoot = path.join(tempRoot, "runtime");
const configRoot = path.join(runtimeRoot, "_config");
fs.ensureDirSync(path.join(runtimeRoot, "_sites"));
fs.ensureDirSync(configRoot);
fs.writeFileSync(path.join(configRoot, ".isHAXcmsConfig"), "");
[
  "config.json",
  "my-custom-elements.js",
  "userData.json",
  "config.php",
  ".htaccess",
  ".user-files-htaccess",
].forEach((file) => {
  fs.copySync(
    path.join(BOILERPLATE_SYSTEMSETUP, file),
    path.join(configRoot, file),
  );
});
["tmp", "cache", "user", "user/files", "skeletons", "settings"].forEach(
  (dir) => {
    fs.ensureDirSync(path.join(configRoot, dir));
  },
);
fs.writeFileSync(
  path.join(configRoot, ".user"),
  JSON.stringify({ name: "scope-user", password: "scope-pass" }),
);
process.chdir(runtimeRoot);
process.env.HAXCMS_ROOT = runtimeRoot + "/";
delete process.env.HAXCMS_PLUGIN_DIRS;
delete process.env.HAXCMS_PLUGINS;
process.env.GIT_AUTHOR_NAME = "HAXcms Scopes";
process.env.GIT_AUTHOR_EMAIL = "scopes@local.invalid";
process.env.GIT_COMMITTER_NAME = "HAXcms Scopes";
process.env.GIT_COMMITTER_EMAIL = "scopes@local.invalid";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
HAXCMS.configDirectory = configRoot;
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const createSiteRoute = require("../../src/systemRoutes/v1/routes/createSite.js");

const admin = pluginSystem.userRecord("scope-user");

test.after(() => {
  process.chdir(originalCwd);
  if (originalRoot === undefined) {
    delete process.env.HAXCMS_ROOT;
  } else {
    process.env.HAXCMS_ROOT = originalRoot;
  }
  if (originalDirs !== undefined) {
    process.env.HAXCMS_PLUGIN_DIRS = originalDirs;
  }
  if (originalPlugins !== undefined) {
    process.env.HAXCMS_PLUGINS = originalPlugins;
  }
  fs.removeSync(tempRoot);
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

async function makeSite(name) {
  const res = stubRes();
  await createSiteRoute({ headers: {}, body: { site: { name } } }, res);
  assert.equal(res.sent.status, 200);
  return HAXCMS.loadSite(name.toLowerCase().replace(/ /g, "-"));
}

function writeSitePlugins(value) {
  const file = path.join(configRoot, "settings", "sitePlugins.json");
  if (value === undefined) {
    fs.removeSync(file);
  } else {
    fs.writeFileSync(file, JSON.stringify({ sitePlugins: value }));
  }
  // engines are cached; an administrator rescans after editing the file
  pluginSystem.reset();
}

const entry = (list, id) => list.find((p) => p.id === id);

test("a system-only importer cannot be turned on for a site, and the site's list says so", async () => {
  writeSitePlugins(undefined);
  const site = await makeSite("Scopes Importer");
  const r = await pluginSystem.enable(site, "importer-elmsln", { user: admin });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, "this plugin is not turned on in this scope");
  const list = await pluginSystem.registry(site, { user: admin });
  assert.deepEqual(entry(list, "importer-elmsln").enableScopes, ["system"]);
  assert.equal(entry(list, "importer-elmsln").offered, false);
  const sys = await pluginSystem.enable(null, "importer-elmsln", {
    user: admin,
  });
  assert.equal(sys.status, 200);
  await pluginSystem.disable(null, "importer-elmsln", { user: admin });
});

test("a site-only plugin cannot be turned on for the system, and is turned on for a site", async () => {
  writeSitePlugins(undefined);
  const sys = await pluginSystem.enable(null, "glossary", { user: admin });
  assert.equal(sys.status, 409);
  assert.equal(sys.body.error, "this plugin is not turned on in this scope");
  const site = await makeSite("Scopes Glossary");
  const r = await pluginSystem.enable(site, "glossary", { user: admin });
  assert.equal(r.status, 200);
  const list = await pluginSystem.registry(site, { user: admin });
  assert.deepEqual(entry(list, "glossary").enableScopes, ["site"]);
  assert.equal(entry(list, "glossary").offered, true);
  assert.deepEqual(entry(list, "youtube").enableScopes, ["site", "system"]);
});

test("remix-button is turned on for every site, never by a plain system enable", async () => {
  writeSitePlugins(undefined);
  await makeSite("Scopes Remix");
  const plain = await pluginSystem.enable(null, "remix-button", {
    user: admin,
  });
  assert.equal(plain.status, 409);
  assert.equal(plain.body.error, "this plugin is not turned on in this scope");
  const every = await pluginSystem.enable(null, "remix-button", {
    user: admin,
    everySite: true,
  });
  assert.equal(every.status, 200);
  const mine = every.body.siteResults.find((x) => x.site === "scopes-remix");
  assert.ok(mine);
  assert.equal(mine.status, 200);
});

test("the sitePlugins allow list decides what site owners are offered", async () => {
  writeSitePlugins(["glossary"]);
  const site = await makeSite("Scopes Allow List");
  const list = await pluginSystem.registry(site, { user: admin });
  assert.equal(entry(list, "glossary").offered, true);
  assert.equal(entry(list, "youtube").offered, false);
  const refused = await pluginSystem.enable(site, "youtube", { user: admin });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "not offered to sites by this deployment");
  const ok = await pluginSystem.enable(site, "glossary", { user: admin });
  assert.equal(ok.status, 200);
  // the system screen says the same, and the administrator can still turn it on for everyone
  const sysList = await pluginSystem.registry(null, { user: admin });
  assert.equal(entry(sysList, "youtube").offered, false);
  const sys = await pluginSystem.enable(null, "youtube", { user: admin });
  assert.equal(sys.status, 200);
  await pluginSystem.disable(null, "youtube", { user: admin });
});

test("a sitePlugins map turns off only what it names, and a malformed file offers everything", async () => {
  writeSitePlugins({ giphy: false });
  const site = await makeSite("Scopes Map");
  let list = await pluginSystem.registry(site, { user: admin });
  assert.equal(entry(list, "giphy").offered, false);
  assert.equal(entry(list, "youtube").offered, true);
  fs.writeFileSync(
    path.join(configRoot, "settings", "sitePlugins.json"),
    "{ not json",
  );
  pluginSystem.reset();
  list = await pluginSystem.registry(site, { user: admin });
  assert.equal(entry(list, "giphy").offered, true);
  writeSitePlugins(undefined);
});

test("a list says which settings its scope saves, and saving agrees", async () => {
  writeSitePlugins(undefined);
  const site = await makeSite("Scopes Settings");
  await pluginSystem.enable(null, "log", { user: admin });
  await pluginSystem.enable(site, "feeds", { user: admin });
  const list = await pluginSystem.registry(site, { user: admin });
  const sys = await pluginSystem.registry(null, { user: admin });
  // log keeps its settings for the system, feeds for each site
  assert.equal(entry(list, "log").settingsForm, true);
  assert.equal(entry(list, "log").settingsEditable, false);
  assert.equal(entry(sys, "log").settingsEditable, true);
  assert.equal(entry(list, "feeds").settingsEditable, true);
  assert.equal(entry(sys, "feeds").settingsEditable, false);
  // no settings form, nothing to save
  assert.equal(entry(list, "glossary").settingsEditable, false);
  const opts = { user: admin };
  const refused = await pluginSystem.saveSettings(site, "log", {}, opts);
  assert.equal(refused.status, 409);
  const saved = await pluginSystem.saveSettings(site, "feeds", {}, opts);
  assert.equal(saved.status, 200);
  assert.equal(
    (await pluginSystem.saveSettings(null, "log", {}, opts)).status,
    200,
  );
  await pluginSystem.disable(null, "log", { user: admin });
});

test("a site that is the whole HAXcms sets a system API key; on a shared one it can't", async () => {
  writeSitePlugins(undefined);
  const site = await makeSite("Single Key");
  const saved = {
    mode: HAXCMS.runtimeServerMode,
    iam: HAXCMS.config.iam,
    dir: HAXCMS.configDirectory,
    profile: HAXCMS.config.deploymentProfile,
  };
  const editable = async () =>
    entry(await pluginSystem.registry(site, { user: admin }), "flickr")
      .settingsEditable;
  const save = (key) =>
    pluginSystem.saveSettings(site, "flickr", { apiKey: key }, { user: admin });
  try {
    assert.equal(
      (await pluginSystem.enable(site, "flickr", { user: admin })).status,
      200,
    );
    // many sites
    assert.equal(await editable(), false);
    assert.equal((await save("no")).status, 409);
    // one site on its own, sharing a config folder whose profile is multi-site
    HAXCMS.runtimeServerMode = "single-site";
    assert.equal(await editable(), true);
    // HAXiam: a site owner is not the administrator
    HAXCMS.config.iam = true;
    assert.equal(await editable(), false);
    assert.equal((await save("no")).status, 409);
    HAXCMS.config.iam = saved.iam;
    HAXCMS.config.deploymentProfile = "haxiam-managed";
    assert.equal(await editable(), false);
    HAXCMS.config.deploymentProfile = saved.profile;
    // a config folder inside the site would be published with it
    HAXCMS.configDirectory = path.join(site.siteDirectory, "_config");
    assert.equal(
      entry(await pluginSystem.registry(site, { user: admin }), "flickr")
        .settingsEditable,
      false,
    );
    HAXCMS.configDirectory = saved.dir;
    const r = await save("k-123");
    assert.equal(r.status, 200);
    assert.equal(r.body.status, "active");
    assert.deepEqual(r.body.values.apiKey, { secret: true, set: true });
    // kept with the system's secrets, nowhere in the site's folder
    const file = path.join(configRoot, "plugins", "secrets", "flickr.json");
    assert.equal(fs.readJsonSync(file).apiKey, "k-123");
    const walk = (dir) =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
        const p = path.join(dir, d.name);
        return d.isDirectory() ? walk(p) : d.isFile() ? [p] : [];
      });
    assert.deepEqual(
      walk(site.siteDirectory).filter((p) =>
        fs.readFileSync(p, "utf8").includes("k-123"),
      ),
      [],
    );
  } finally {
    HAXCMS.runtimeServerMode = saved.mode;
    HAXCMS.config.iam = saved.iam;
    HAXCMS.config.deploymentProfile = saved.profile;
    HAXCMS.configDirectory = saved.dir;
    pluginSystem.reset();
    await pluginSystem.disable(site, "flickr", { user: admin });
  }
});

test("a system key saved while a site is loaded reaches that site", async () => {
  const site = await makeSite("Loaded Key");
  await pluginSystem.enable(site, "giphy", { user: admin });
  await pluginSystem.enable(null, "giphy", { user: admin });
  assert.equal(
    entry(await pluginSystem.registry(site, { user: admin }), "giphy").status,
    "inactive",
  );
  assert.equal(
    (
      await pluginSystem.saveSettings(
        null,
        "giphy",
        { apiKey: "g-1" },
        { user: admin },
      )
    ).status,
    200,
  );
  assert.equal(
    entry(await pluginSystem.registry(site, { user: admin }), "giphy").status,
    "active",
  );
  await pluginSystem.disable(null, "giphy", { user: admin });
  await pluginSystem.disable(site, "giphy", { user: admin });
});

test("saving the feeds settings rewrites the feeds, and later saves keep them (haxtheweb/issues#3559 S9)", async () => {
  writeSitePlugins(undefined);
  const site = await makeSite("Scopes Feeds");
  // a feed is only written for a site with an address
  site.manifest.metadata.site.domain = "https://example.org/feeds/";
  for (const title of ["Second", "Third"]) {
    await site.addPage(null, title, "html", title.toLowerCase());
  }
  const opts = { user: admin };
  await pluginSystem.enable(site, "feeds", opts);
  const rss = () =>
    fs
      .readFileSync(path.join(site.siteDirectory, "rss.xml"), "utf8")
      .split("<item>").length - 1;
  await site.updateAlternateFormats();
  assert.ok(rss() > 1);
  const saved = await pluginSystem.saveSettings(
    site,
    "feeds",
    { limit: 1 },
    opts,
  );
  assert.equal(saved.status, 200);
  assert.equal(rss(), 1);
  // a page saved later, in another request
  pluginSystem.reset();
  const later = await HAXCMS.loadSite("scopes-feeds");
  await later.updateAlternateFormats();
  assert.equal(rss(), 1);
});
