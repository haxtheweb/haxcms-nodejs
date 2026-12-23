"use strict";

// A site's own plugin list (haxcms-plugins spec/03, "A site's own plugin list"; haxtheweb/issues#3535):
//   - turning a static-capable plugin on for a site lists it in the site's public _config/plugins/enabled.json, and off
//     takes it away; a plugin that isn't static-capable is never listed (load-124)
//   - a single-site deployment with no plugin records (a site built from its folder alone) runs what the list
//     names, and static publish carries its output (load-125)
//   - a shared deployment never reads it (load-126)
//   - a listed id that isn't installed, static-capable and allowed, or a list that can't be read, is skipped with
//     a warning (load-127, load-128)
// A stand-in static-capable plugin is installed in <root>/_plugins, so the test doesn't depend on which optional
// plugins the spec copy carries.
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
const tempRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "haxcms-site-plugin-list-"),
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
  JSON.stringify({ name: "list-user", password: "list-pass" }),
);
process.chdir(runtimeRoot);
process.env.HAXCMS_ROOT = runtimeRoot + "/";
// only what the spec copy ships: no development plugin folders
delete process.env.HAXCMS_PLUGIN_DIRS;
process.env.GIT_AUTHOR_NAME = "HAXcms List";
process.env.GIT_AUTHOR_EMAIL = "list@local.invalid";
process.env.GIT_COMMITTER_NAME = "HAXcms List";
process.env.GIT_COMMITTER_EMAIL = "list@local.invalid";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
HAXCMS.configDirectory = configRoot;
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const sitePluginList = require("../../src/lib/plugins/sitePluginList.js");
const { renderStaticPages } = require("../../src/lib/staticPages.js");

const admin = pluginSystem.userRecord("list-user");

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
  fs.removeSync(tempRoot);
});

function addPage(site, id, fields, content) {
  const location = "pages/" + id + "/index.html";
  fs.ensureDirSync(path.join(site.siteDirectory, "pages", id));
  fs.writeFileSync(path.join(site.siteDirectory, location), content);
  const item = Object.assign(
    {
      id: id,
      indent: 0,
      location: location,
      order: site.manifest.items.length,
      parent: null,
      title: id,
      description: "",
      metadata: {},
    },
    fields,
  );
  site.manifest.items.push(item);
  return item;
}

function byPath(pages, filePath) {
  return pages.find((page) => page.path === filePath);
}

// a static-capable plugin with no settings, like network-bar: a bar first in the body
const STAND_IN = path.join(runtimeRoot, "_plugins", "top-strip");
fs.ensureDirSync(path.join(STAND_IN, "src", "nodejs"));
fs.ensureDirSync(path.join(STAND_IN, "src", "php"));
fs.writeFileSync(
  path.join(STAND_IN, "plugin.yaml"),
  [
    'specVersion: "0.1.0"',
    "id: top-strip",
    "uuid: 6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b",
    "title: Top strip",
    "description: A strip first in the body of every page.",
    "version: 0.1.0",
    "category: navigation",
    "icon: icons:info",
    "license: Apache-2.0",
    "runtimes: [nodejs, php]",
    "entry:",
    "  nodejs: src/nodejs/index.js",
    "  php: src/php/Plugin.php",
    "staticCapable: true",
    'capabilities: ["output:inject"]',
    "hooks:",
    "  - name: render.before.body",
    "",
  ].join("\n"),
);
fs.writeFileSync(
  path.join(STAND_IN, "src", "nodejs", "index.js"),
  'export default { hooks: { "render.before.body": async (ctx) => { ctx.subject.body.start.unshift("<top-strip></top-strip>"); return ctx.subject; } } };\n',
);
fs.writeFileSync(
  path.join(STAND_IN, "src", "php", "Plugin.php"),
  "<?php\nclass TopStripPlugin {\n  public function renderBeforeBody($ctx) { $out = $ctx->subject; array_unshift($out['body']['start'], '<top-strip></top-strip>'); return $out; }\n}\n",
);

async function entry(site, id) {
  const list = await pluginSystem.registry(site, { user: admin });
  return list.find((p) => p.id === id) || null;
}

function listFile(site) {
  return path.join(site.siteDirectory, "_config", "plugins", "enabled.json");
}

function readList(site) {
  return JSON.parse(fs.readFileSync(listFile(site), "utf8"));
}

// a site built from its folder alone: none of the system's records for it
function forgetRecords(site) {
  fs.removeSync(
    path.join(configRoot, "siteData", String(site.manifest.id), "plugins"),
  );
  pluginSystem.reset();
}

function asProfile(t, profile) {
  t.mock.method(HAXCMS, "getDeploymentProfile", () => profile);
  pluginSystem.reset();
}

let site;

test.before(async () => {
  site = await HAXCMS.createSite("list-site");
  site.manifest.metadata.site.domain = "https://example.org/list-site";
  fs.writeFileSync(
    path.join(site.siteDirectory, site.manifest.items[0].location),
    "<p>Home page.</p>",
  );
  addPage(
    site,
    "item-about",
    { title: "About", slug: "about" },
    "<p>About.</p>",
  );
  pluginSystem.reset();
});

test("turning a static-capable plugin on for a site lists it in the site's own _config, and off takes it away", async (t) => {
  asProfile(t, "self-hosted-multi-site");
  let r = await pluginSystem.enable(site, "top-strip", { user: admin });
  assert.equal(r.status, 200);
  assert.deepEqual(readList(site), {
    schemaVersion: 1,
    enabled: ["top-strip"],
  });
  // log is not static-capable: never listed
  r = await pluginSystem.enable(site, "log", { user: admin });
  assert.equal(r.status, 200);
  assert.deepEqual(readList(site).enabled, ["top-strip"]);
  // the list holds ids only: who and when stay on the record at the system level
  assert.equal(JSON.stringify(readList(site)).indexOf("list-user"), -1);
  r = await pluginSystem.disable(site, "log", { user: admin });
  assert.equal(r.status, 200);
  r = await pluginSystem.disable(site, "top-strip", { user: admin });
  assert.equal(r.status, 200);
  assert.deepEqual(readList(site).enabled, []);
});

test("a single-site deployment runs what the site's list names, with no records, and static publish carries it", async (t) => {
  asProfile(t, "single-site");
  let r = await pluginSystem.enable(site, "top-strip", { user: admin });
  assert.equal(r.status, 200);
  forgetRecords(site);
  const p = await entry(site, "top-strip");
  assert.equal(p.status, "active", "on from the site's own list");
  const pages = await renderStaticPages(site);
  const about = pages.find((page) => page.path === "about/index.html");
  assert.ok(about, "the page is published");
  assert.ok(
    /<body[^>]*>\s*<top-strip><\/top-strip>/.test(about.html),
    "the plugin's output is first in the body",
  );
  // turning it off there takes it off the list, so the next build drops it
  r = await pluginSystem.disable(site, "top-strip", { user: admin });
  assert.equal(r.status, 200);
  assert.deepEqual(readList(site).enabled, []);
  forgetRecords(site);
  assert.equal((await entry(site, "top-strip")).status, "available");
});

test("a shared deployment never reads the site's list", async (t) => {
  fs.ensureDirSync(path.dirname(listFile(site)));
  fs.writeFileSync(
    listFile(site),
    JSON.stringify({ schemaVersion: 1, enabled: ["top-strip"] }),
  );
  forgetRecords(site);
  for (const profile of ["self-hosted-multi-site", "haxiam-managed"]) {
    asProfile(t, profile);
    assert.equal(
      (await entry(site, "top-strip")).status,
      "available",
      profile + ": only the site's records decide",
    );
  }
  fs.removeSync(listFile(site));
});

test("a server serving many sites, or one under IAM, never reads the site's list, whatever its profile says", async (t) => {
  fs.ensureDirSync(path.dirname(listFile(site)));
  fs.writeFileSync(
    listFile(site),
    JSON.stringify({ schemaVersion: 1, enabled: ["top-strip"] }),
  );
  forgetRecords(site);
  const mode = HAXCMS.runtimeServerMode;
  const iam = HAXCMS.config.iam;
  t.after(() => {
    HAXCMS.runtimeServerMode = mode;
    HAXCMS.config.iam = iam;
    fs.removeSync(listFile(site));
    pluginSystem.reset();
  });
  // the HAX CLI's on-the-fly config says single-site even when the server it starts serves a folder of sites
  asProfile(t, "single-site");
  HAXCMS.runtimeServerMode = "multisite";
  pluginSystem.reset();
  assert.equal(sitePluginList.readsSiteLists(), false);
  assert.equal((await entry(site, "top-strip")).status, "available");
  HAXCMS.runtimeServerMode = "single-site";
  pluginSystem.reset();
  assert.equal(sitePluginList.readsSiteLists(), true);
  assert.equal((await entry(site, "top-strip")).status, "active");
  HAXCMS.config.iam = true;
  pluginSystem.reset();
  assert.equal(sitePluginList.readsSiteLists(), false);
  assert.equal((await entry(site, "top-strip")).status, "available");
});

test("a listed id that isn't installed, static-capable and allowed is skipped with a warning", (t) => {
  t.mock.method(HAXCMS, "getDeploymentProfile", () => "single-site");
  fs.ensureDirSync(path.dirname(listFile(site)));
  fs.writeFileSync(
    listFile(site),
    JSON.stringify({
      schemaVersion: 1,
      enabled: ["top-strip", "log", "nowhere", "blocked-one"],
    }),
  );
  const dirs = [
    {
      path: path.join(
        __dirname,
        "..",
        "..",
        "src",
        "lib",
        "plugins",
        "spec",
        "optional-plugins",
        "log",
      ),
      tier: "system-optional",
    },
    { path: STAND_IN, tier: "system-contrib" },
  ];
  // blocked-one: a static-capable plugin the deployment blocked
  const blockedDir = path.join(tempRoot, "blocked-one");
  fs.ensureDirSync(blockedDir);
  fs.writeFileSync(
    path.join(blockedDir, "plugin.yaml"),
    "id: blocked-one\nstaticCapable: true\n",
  );
  dirs.push({ path: blockedDir, tier: "system-contrib" });
  const out = sitePluginList.carried(site, dirs, ["blocked-one"]);
  assert.deepEqual(out.enabled, ["top-strip"]);
  assert.deepEqual(out.warnings, [
    "the site's own plugin list names blocked-one, which is blocked by deployment config",
    "the site's own plugin list names log, which is not static-capable",
    "the site's own plugin list names nowhere, which is not installed",
  ]);
  fs.removeSync(listFile(site));
});

test("a list that can't be read is skipped with a warning, and nothing else changes", (t) => {
  t.mock.method(HAXCMS, "getDeploymentProfile", () => "single-site");
  fs.ensureDirSync(path.dirname(listFile(site)));
  for (const contents of [
    "not json",
    JSON.stringify({ schemaVersion: 1, enabled: "top-strip" }),
    JSON.stringify({ schemaVersion: 1, enabled: ["../escape"] }),
  ]) {
    fs.writeFileSync(listFile(site), contents);
    const out = sitePluginList.carried(
      site,
      [{ path: STAND_IN, tier: "system-contrib" }],
      [],
    );
    assert.deepEqual(out.enabled, [], contents);
    assert.equal(out.warnings.length, 1, contents);
    assert.ok(
      out.warnings[0].startsWith("the site's own plugin list was skipped: "),
      out.warnings[0],
    );
  }
  fs.removeSync(listFile(site));
});
