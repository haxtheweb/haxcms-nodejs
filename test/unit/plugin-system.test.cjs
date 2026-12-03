"use strict";

// The plugin platform's first landing, browser first (haxtheweb/issues#3172;
// haxtheweb/haxcms-plugins spec/10): src/lib/plugins/pluginSystem.js and
// GET plugins (src/systemRoutes/v1/routes/plugins.js). Mirrors haxcms-php
// tests/Unit/PluginSystemTest.php.

const { test, describe, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const YAML = require("yaml");

const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const routes = require("../../src/systemRoutes/v1/routes/plugins.js");

const UUID = "2ce035c0-be67-49e5-8718-eb581dcf031d";

function useRoot(t, registry = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-plugins-"));
  fs.mkdirSync(path.join(root, "_config", "plugins"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "_config", "plugins", "plugins.yaml"),
    YAML.stringify({ version: 1, ...registry }),
  );
  pluginSystem.configure({ root, version: "26.12.0", pinned: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** a plugin folder in system contrib; `files` are written relative to it */
function plugin(root, id, manifest = {}, files = {}) {
  const dir = path.join(root, "_plugins", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "plugin.yaml"),
    YAML.stringify({
      specVersion: "0.1.0",
      id,
      uuid: UUID,
      title: `Plugin ${id}`,
      description: "A test plugin",
      version: "0.0.1",
      runtimes: ["nodejs"],
      entry: { nodejs: "src/nodejs/index.js" },
      ...manifest,
    }),
  );
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  pluginSystem.rescan();
  return dir;
}

const status = () =>
  Object.fromEntries(
    pluginSystem.registry().map((p) => [p.id, [p.status, p.reason]]),
  );

afterEach(() => {
  delete process.env.HAXCMS_TARGET;
  pluginSystem.rescan();
});

describe("loading", () => {
  test("no plugins: nothing found, every hook hands the subject back", async (t) => {
    useRoot(t);
    assert.deepEqual(pluginSystem.registry(), []);
    const subject = { items: [{ id: "a" }] };
    assert.equal(
      await pluginSystem.fire("notifications.after.read", subject),
      subject,
    );
  });

  test("installed but not enabled is available, and none of its code loads", async (t) => {
    const root = useRoot(t);
    plugin(root, "idle", { hooks: [{ name: "notifications.after.read" }] });
    pluginSystem.provideModule("idle", {
      hooks: {
        "notifications.after.read": () => {
          throw new Error("should not run");
        },
      },
    });
    assert.deepEqual(status(), { idle: ["available", ""] });
    const subject = { items: [] };
    assert.equal(
      await pluginSystem.fire("notifications.after.read", subject),
      subject,
    );
  });

  test("manifests that fail their checks are refused with the reason", async (t) => {
    const root = useRoot(t, {
      enabled: ["odd-key", "wrong-id", "php-only", "newer-spec", "blocked-one"],
      blocked: ["blocked-one"],
    });
    plugin(root, "odd-key", { colour: "blue" });
    plugin(root, "wrong-id", { id: "other" });
    plugin(root, "php-only", {
      runtimes: ["php"],
      entry: { php: "src/php/Plugin.php" },
    });
    plugin(root, "newer-spec", { specVersion: "0.9.0" });
    plugin(root, "blocked-one");
    const s = status();
    assert.equal(s["odd-key"][0], "refused");
    assert.match(s["odd-key"][1], /unknown key colour/);
    assert.match(s["wrong-id"][1], /does not match its folder/);
    assert.match(s["php-only"][1], /no nodejs implementation/);
    assert.match(s["newer-spec"][1], /needs plugin spec 0\.9\.0/);
    assert.match(s["blocked-one"][1], /blocked/);
  });

  test("targets rule a backend out; keys this landing doesn't load keep a plugin inactive", async (t) => {
    const root = useRoot(t, { locked: ["browser-only", "routes"] });
    plugin(root, "browser-only", { targets: ["browser"] });
    plugin(root, "routes", { openapi: "config/openapi.yaml" });
    let s = status();
    assert.equal(s["browser-only"][0], "inactive");
    assert.match(
      s["browser-only"][1],
      /runs on browser only; this backend is server/,
    );
    assert.equal(s.routes[0], "inactive");
    assert.match(s.routes[1], /openapi is not loaded by this backend yet/);
    process.env.HAXCMS_TARGET = "browser";
    pluginSystem.rescan();
    s = status();
    assert.equal(s["browser-only"][0], "active");
  });

  test("a hook this backend doesn't fire is reported as limited", async (t) => {
    const root = useRoot(t, { enabled: ["saver"] });
    plugin(root, "saver", {
      hooks: [
        { name: "page.after.save" },
        { name: "notifications.after.read" },
      ],
    });
    const [entry] = pluginSystem.registry();
    assert.equal(entry.status, "active");
    assert.deepEqual(entry.limited, [
      "hook page.after.save is not fired by this backend yet",
    ]);
  });
});

describe("hooks", () => {
  test("subscribers run by priority then cascade, each seeing the last one's result", async (t) => {
    const root = useRoot(t, { enabled: ["a-first", "b-high", "c-last"] });
    const seen = [];
    for (const [id, priority] of [
      ["a-first", 0],
      ["b-high", 10],
      ["c-last", 0],
    ]) {
      plugin(root, id, {
        hooks: [{ name: "announcements.before.read", priority }],
      });
      pluginSystem.provideModule(id, {
        hooks: {
          "announcements.before.read": (ctx) => {
            seen.push(id);
            return { layers: [...ctx.subject.layers, id] };
          },
        },
      });
    }
    pluginSystem.rescan();
    const out = await pluginSystem.fire("announcements.before.read", {
      layers: [],
    });
    assert.deepEqual(seen, ["b-high", "a-first", "c-last"]);
    assert.deepEqual(out.layers, ["b-high", "a-first", "c-last"]);
  });

  test("core checks what a hook returns; a throw or a timeout leaves the subject as it was", async (t) => {
    const root = useRoot(t, { enabled: ["thrower", "sleeper", "adder"] });
    for (const id of ["thrower", "sleeper", "adder"]) {
      plugin(root, id, {
        hooks: [{ name: "notifications.after.read", timeout: 100 }],
      });
    }
    pluginSystem.provideModule("thrower", {
      hooks: {
        "notifications.after.read": () => {
          throw new Error("boom");
        },
      },
    });
    pluginSystem.provideModule("sleeper", {
      hooks: {
        "notifications.after.read": () => new Promise(() => {}),
      },
    });
    pluginSystem.provideModule("adder", {
      hooks: {
        "notifications.after.read": (ctx) => ({
          items: [...ctx.subject.items, { id: "x" }],
        }),
      },
    });
    pluginSystem.rescan();
    const calls = [];
    const out = await pluginSystem.fire(
      "notifications.after.read",
      { items: [] },
      {
        check: (next, pluginId, previous) => {
          calls.push(pluginId);
          return next.items.length > 5 ? previous : next;
        },
      },
    );
    assert.deepEqual(out.items, [{ id: "x" }]);
    // only the hook that answered reached the check
    assert.deepEqual(calls, ["adder"]);
  });

  test("a real entry loads from its file with settings, ctx.package.read and ctx.haxcms", async (t) => {
    const root = useRoot(t, { locked: ["real"] });
    plugin(
      root,
      "real",
      {
        settings: "config/settings.schema.json",
        hooks: [{ name: "announcements.after.read" }],
      },
      {
        "src/nodejs/index.js": `export default {
  hooks: {
    "announcements.after.read": async (ctx) => {
      const extra = JSON.parse(await ctx.package.read("data/tips.json"));
      return {
        ...ctx.subject,
        tips: [...ctx.subject.tips, ...extra.tips],
        seen: { greeting: ctx.settings.greeting, folder: ctx.settings.folder, haxcms: ctx.haxcms, plugin: ctx.plugin.id },
      };
    },
  },
};
`,
        "data/tips.json": JSON.stringify({ tips: [{ uuid: "b-1" }] }),
        "config/settings.schema.json": JSON.stringify({ configure: [] }),
        "config/settings.defaults.json": JSON.stringify({
          greeting: "hello",
          folder: false,
        }),
      },
    );
    fs.mkdirSync(path.join(root, "_config", "plugins", "config"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(root, "_config", "plugins", "config", "real.json"),
      JSON.stringify({ folder: true }),
    );
    pluginSystem.rescan();
    const out = await pluginSystem.fire("announcements.after.read", {
      types: [],
      releases: [],
      tips: [],
    });
    assert.deepEqual(out.tips, [{ uuid: "b-1" }]);
    assert.deepEqual(out.seen, {
      greeting: "hello",
      folder: true,
      haxcms: { version: "26.12.0", runtime: "nodejs", target: "server" },
      plugin: "real",
    });
  });

  test("package.read stays inside data/", async (t) => {
    const root = useRoot(t, { enabled: ["nosy"] });
    plugin(root, "nosy", { hooks: [{ name: "notifications.before.read" }] });
    let error = null;
    pluginSystem.provideModule("nosy", {
      hooks: {
        "notifications.before.read": async (ctx) => {
          try {
            await ctx.package.read("plugin.yaml");
          } catch (e) {
            error = e.message;
          }
        },
      },
    });
    pluginSystem.rescan();
    const subject = { sources: ["core.tips"] };
    assert.deepEqual(
      await pluginSystem.fire("notifications.before.read", subject),
      subject,
    );
    assert.match(error, /limited to the plugin's data\/ folder/);
  });

  test("an entry that will not load turns the plugin off as failed", async (t) => {
    const root = useRoot(t, { enabled: ["broken"] });
    plugin(
      root,
      "broken",
      { hooks: [{ name: "notifications.after.read" }] },
      { "src/nodejs/index.js": "export default {{ not javascript" },
    );
    const subject = { items: [] };
    assert.deepEqual(
      await pluginSystem.fire("notifications.after.read", subject),
      subject,
    );
    const [entry] = pluginSystem.registry();
    assert.equal(entry.status, "failed");
    assert.match(entry.reason, /entry did not load/);
  });

  test("only the hooks this landing fires can be fired", async (t) => {
    useRoot(t);
    await assert.rejects(
      pluginSystem.fire("page.after.save", {}),
      /not a hook this backend fires/,
    );
  });
});

describe("GET plugins", () => {
  test("answers the registry with the target and spec version", async (t) => {
    const root = useRoot(t, { enabled: ["one"] });
    plugin(root, "one", { targets: ["server", "browser"] });
    let body = null;
    routes.listPlugins(
      {},
      {
        send(b) {
          body = b;
        },
      },
    );
    assert.equal(body.status, 200);
    assert.equal(body.data.target, "server");
    assert.equal(body.data.specVersion, pluginSystem.SPEC_VERSION);
    assert.deepEqual(body.data.items, [
      {
        id: "one",
        title: "Plugin one",
        description: "A test plugin",
        version: "0.0.1",
        tier: "system-contrib",
        kind: "plugin",
        status: "active",
        reason: "",
        enabled: true,
        required: false,
        unmet: [],
        limited: [],
        targets: ["server", "browser"],
      },
    ]);
  });
});
