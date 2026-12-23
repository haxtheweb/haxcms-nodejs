"use strict";

// The plugins a Kit turns on at site creation (haxtheweb/issues#3521): a
// skeleton names them in site.plugins and createSite's build.plugins narrows
// that list to the ids the person kept checked. Each is turned on through the
// same enable as the site plugin route; what can't be is reported in
// data.plugins and the site is still made. Mirrors haxcms-php KitPlugins.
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
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-kit-plugins-"));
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
  JSON.stringify({ name: "kit-user", password: "kit-pass" }),
);
process.chdir(runtimeRoot);
process.env.HAXCMS_ROOT = runtimeRoot + "/";
delete process.env.HAXCMS_PLUGIN_DIRS;
delete process.env.HAXCMS_PLUGINS;
process.env.GIT_AUTHOR_NAME = "HAXcms Kit";
process.env.GIT_AUTHOR_EMAIL = "kit@local.invalid";
process.env.GIT_COMMITTER_NAME = "HAXcms Kit";
process.env.GIT_COMMITTER_EMAIL = "kit@local.invalid";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
HAXCMS.configDirectory = configRoot;
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const createSiteRoute = require("../../src/systemRoutes/v1/routes/createSite.js");
const kitPlugins = require("../../src/lib/kitPlugins.js");

const admin = pluginSystem.userRecord("kit-user");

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

function kit(machineName, plugins) {
  return {
    meta: { machineName: machineName, name: machineName },
    site: { name: machineName, plugins: plugins },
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
      ],
      files: [],
    },
  };
}

function writeKit(machineName, plugins) {
  fs.writeFileSync(
    path.join(configRoot, "skeletons", machineName + ".json"),
    JSON.stringify(kit(machineName, plugins)),
  );
}

async function create(name, build) {
  const res = stubRes();
  await createSiteRoute({ headers: {}, body: { site: { name }, build } }, res);
  return res;
}

async function enabledOn(machineName) {
  const site = await HAXCMS.loadSite(machineName);
  const list = await pluginSystem.registry(site, { user: admin });
  return list.filter((p) => p.scope === "site").map((p) => p.id);
}

test("build.plugins narrows the Kit's list; ids the Kit doesn't name or that aren't installed are reported", async () => {
  writeKit("log-kit", ["log", "not-a-real-plugin"]);
  const res = await create("Kit Plugins Picked", {
    structure: "from-skeleton",
    skeletonMachineName: "log-kit",
    plugins: ["log", "not-a-real-plugin", "feeds", "Bad_Id"],
  });
  assert.equal(res.sent.status, 200);
  assert.deepEqual(res.sent.data.plugins, {
    enabled: ["log"],
    skipped: [
      { id: "feeds", reason: "not-in-kit" },
      { id: "Bad_Id", reason: "invalid-id" },
      { id: "not-a-real-plugin", reason: "not-installed" },
    ],
  });
  assert.deepEqual(await enabledOn("kit-plugins-picked"), ["log"]);
});

test("with no build.plugins every plugin the Kit names is turned on", async () => {
  writeKit("log-kit-all", ["log"]);
  const res = await create("Kit Plugins All", {
    structure: "from-skeleton",
    skeletonMachineName: "log-kit-all",
  });
  assert.equal(res.sent.status, 200);
  assert.deepEqual(res.sent.data.plugins, { enabled: ["log"], skipped: [] });
  assert.deepEqual(await enabledOn("kit-plugins-all"), ["log"]);
});

test("an empty build.plugins turns nothing on", async () => {
  writeKit("log-kit-none", ["log"]);
  const res = await create("Kit Plugins None", {
    structure: "from-skeleton",
    skeletonMachineName: "log-kit-none",
    plugins: [],
  });
  assert.equal(res.sent.status, 200);
  assert.deepEqual(res.sent.data.plugins, { enabled: [], skipped: [] });
  assert.deepEqual(await enabledOn("kit-plugins-none"), []);
});

test("a Kit that names no plugins answers without data.plugins", async () => {
  writeKit("plain-kit", undefined);
  const res = await create("Kit Plain", {
    structure: "from-skeleton",
    skeletonMachineName: "plain-kit",
  });
  assert.equal(res.sent.status, 200);
  assert.equal(res.sent.data.plugins, undefined);
});

test("an import turns on only what the person kept, and reports the rest", async () => {
  const res = await create("Import Plugins Picked", {
    structure: "import",
    items: [],
    plugins: ["log", "not-a-real-plugin", "Bad_Id"],
  });
  assert.equal(res.sent.status, 200);
  assert.deepEqual(res.sent.data.plugins, {
    enabled: ["log"],
    skipped: [
      { id: "Bad_Id", reason: "invalid-id" },
      { id: "not-a-real-plugin", reason: "not-installed" },
    ],
  });
  assert.deepEqual(await enabledOn("import-plugins-picked"), ["log"]);
});

test("an import with no build.plugins, or an empty one, turns nothing on", async () => {
  for (const [name, plugins] of [
    ["Import Plugins Absent", undefined],
    ["Import Plugins Empty", []],
  ]) {
    const res = await create(name, { structure: "import", items: [], plugins });
    assert.equal(res.sent.status, 200);
    assert.equal(res.sent.data.plugins, undefined);
    assert.deepEqual(
      await enabledOn(name.toLowerCase().replace(/ /g, "-")),
      [],
    );
  }
});

test("a plugin system administrators don't offer stays refused for an import", async () => {
  const list = path.join(configRoot, "settings", "sitePlugins.json");
  fs.writeJsonSync(list, { sitePlugins: ["feeds"] });
  pluginSystem.reset();
  try {
    const res = await create("Import Plugins Not Offered", {
      structure: "import",
      items: [],
      plugins: ["log"],
    });
    assert.deepEqual(res.sent.data.plugins.enabled, []);
    assert.equal(res.sent.data.plugins.skipped[0].reason, "refused");
  } finally {
    fs.removeSync(list);
    pluginSystem.reset();
  }
});

test("build.plugins that isn't a list of strings is refused before anything is made", async () => {
  writeKit("log-kit-bad", ["log"]);
  for (const plugins of ["log", [1], { log: true }]) {
    const res = await create("Kit Plugins Bad", {
      structure: "from-skeleton",
      skeletonMachineName: "log-kit-bad",
      plugins,
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, "Invalid build payload");
  }
  assert.equal(
    fs.existsSync(path.join(runtimeRoot, "_sites", "kit-plugins-bad")),
    false,
  );
});

test("with plugins off nothing is turned on and each is reported", async () => {
  writeKit("log-kit-off", ["log"]);
  process.env.HAXCMS_PLUGINS = "off";
  try {
    const res = await create("Kit Plugins Off", {
      structure: "from-skeleton",
      skeletonMachineName: "log-kit-off",
    });
    assert.equal(res.sent.status, 200);
    assert.deepEqual(res.sent.data.plugins, {
      enabled: [],
      skipped: [{ id: "log", reason: "plugins-unavailable" }],
    });
  } finally {
    delete process.env.HAXCMS_PLUGINS;
  }
});

test("dependencies the Kit also names go first; a cycle keeps its place at the end", () => {
  assert.deepEqual(
    kitPlugins.dependencyOrder(["b", "a", "c"], { b: ["a"], c: ["b"] }),
    ["a", "b", "c"],
  );
  assert.deepEqual(
    kitPlugins.dependencyOrder(["x", "y", "z"], { x: ["y"], y: ["x"] }),
    ["z", "x", "y"],
  );
  // a dependency the Kit doesn't name is not ordered for: the engine refuses it
  assert.deepEqual(kitPlugins.dependencyOrder(["b"], { b: ["outside"] }), [
    "b",
  ]);
});

test("site.plugins is read as a list of valid ids, each once", () => {
  assert.deepEqual(
    kitPlugins.declaredPlugins({
      site: { plugins: ["log", "log", "Bad", 3, "feeds"] },
    }),
    ["log", "feeds"],
  );
  assert.deepEqual(kitPlugins.declaredPlugins({ site: {} }), []);
  assert.deepEqual(kitPlugins.declaredPlugins(null), []);
});
