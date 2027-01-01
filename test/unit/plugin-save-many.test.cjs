"use strict";

// ctx.entities.saveMany (haxcms-plugins spec/13; haxtheweb/issues#3600) on a REAL site folder: one write of the store
// for the whole list, while each record keeps the hooks, veto and conflict check a single save has.
// Mirrors haxcms-php PluginSaveManyTest.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-many-"));
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
HAXCMS.configDirectory = path.join(testRoot, "_config");
fs.ensureDirSync(HAXCMS.configDirectory);

test.after(() => {
  fs.removeSync(testRoot);
});

const plugin = path.join(testRoot, "plugins", "save-many-lines");
for (const [file, text] of Object.entries({
  "plugin.yaml": `specVersion: "0.1.0"
id: save-many-lines
uuid: 7f6d8f0e-52a7-4c0b-8f1b-6a2c7f9e1d01
title: Lines
description: Test plugin.
version: 0.1.0
runtimes: [nodejs]
entry:
  nodejs: src/nodejs/index.mjs
entities: config/entities.yaml
datastores: config/datastores.yaml
hooks:
  - { name: entity.before.create, entities: [line] }
  - { name: entity.after.create, entities: [line] }
  - { name: entity.after.update, entities: [line] }
`,
  "config/datastores.yaml":
    "stores:\n  - { id: lines, scope: site, file: lines.json }\n",
  "config/entities.yaml":
    "entities:\n  line:\n    store: lines\n    requiredFields: [title]\n    fields:\n      title: { type: string }\n",
  "src/nodejs/index.mjs": `const note = async (ctx, hook) => {
  const held = Object.keys((await ctx.storage.read("lines"))?.line || {}).length;
  ctx.log.info(\`\${hook} \${ctx.subject.title}: \${held}\`);
};
export default {
  hooks: {
    "entity.before.create": async (ctx) => {
      await note(ctx, "before");
      return ctx.subject.title === "No" ? ctx.veto("not this one", 422) : ctx.subject;
    },
    "entity.after.create": (ctx) => note(ctx, "created"),
    "entity.after.update": (ctx) => note(ctx, "updated"),
  },
};
`,
}))
  fs.outputFileSync(path.join(plugin, file), text);

async function setup(name) {
  const site = await HAXCMS.loadSite(name, true);
  const { HaxcmsPluginHost } = await import(
    "../../src/lib/plugins/HaxcmsPluginHost.mjs"
  );
  const host = new HaxcmsPluginHost({
    site,
    root: fs.mkdtempSync(path.join(testRoot, "stores-")),
  });
  await host.load([plugin]);
  const p = host.plugins.find((x) => x.id === "save-many-lines");
  assert.equal(p.status, "active");
  const file = path.join(
    site.siteDirectory,
    "_config/data/save-many-lines/lines.json",
  );
  return {
    host,
    file,
    ctx: () => host.makeCtx(p),
    titles: () => Object.values(fs.readJsonSync(file).line).map((r) => r.title),
    seen: () =>
      host.log
        .map((l) => l.message)
        .filter((m) => /^(before|created|updated) /.test(m)),
  };
}

test("a list is written once, and each record keeps its hooks and its answer", async () => {
  const s = await setup("many-once");
  const writes = [];
  const writeStore = s.host.writeStore.bind(s.host);
  s.host.writeStore = (p, id, value) => {
    writes.push(id);
    return writeStore(p, id, value);
  };
  const r = await s.ctx().entities.saveMany("line", [
    { uuid: "a", title: "A" },
    { uuid: "n", title: "No" },
    { uuid: "b", title: "B" },
    { uuid: "a", title: "A2" },
  ]);
  assert.deepEqual(
    r.map((x) => x.record?.title),
    ["A", undefined, "B", "A2"],
  );
  assert.equal(r[1].veto.message, "not this one");
  assert.equal(r[1].veto.status, 422);
  assert.deepEqual(writes, ["lines"]);
  // nothing is stored while the before hooks run, and everything is when the after hooks do
  assert.deepEqual(s.seen(), [
    "before A: 0",
    "before No: 0",
    "before B: 0",
    "created A: 2",
    "created B: 2",
    "updated A2: 2",
  ]);
  assert.deepEqual(s.titles(), ["A2", "B"]);
});

test("saving one is as it was", async () => {
  const s = await setup("many-single");
  await s.ctx().entities.save("line", { uuid: "a", title: "A" });
  await s.ctx().entities.save("line", { uuid: "b", title: "B" });
  assert.deepEqual(s.seen(), [
    "before A: 0",
    "created A: 1",
    "before B: 1",
    "created B: 2",
  ]);
});

test("a copy someone else changed is refused, and the rest are saved", async () => {
  const s = await setup("many-conflict");
  const ctx = s.ctx();
  await ctx.entities.save("line", { uuid: "a", title: "A" });
  const mine = await ctx.entities.get("line", "a");
  await s.ctx().entities.save("line", { uuid: "a", title: "Theirs" });
  const r = await ctx.entities.saveMany("line", [
    { ...mine, title: "Mine" },
    { uuid: "b", title: "B" },
  ]);
  assert.equal(r[0].conflict, true);
  assert.equal(r[0].record.title, "Theirs");
  assert.deepEqual(s.titles(), ["Theirs", "B"]);
});

test("one that throws ends the list, and the ones before it are kept", async () => {
  const s = await setup("many-throws");
  await assert.rejects(
    s
      .ctx()
      .entities.saveMany("line", [
        { uuid: "a", title: "A" },
        null,
        { uuid: "b", title: "B" },
      ]),
    TypeError,
  );
  assert.deepEqual(s.titles(), ["A"]);
  assert.ok(s.seen().includes("created A: 1"));
});

test("an empty or refused list writes nothing", async () => {
  const s = await setup("many-empty");
  assert.deepEqual(await s.ctx().entities.saveMany("line", []), []);
  await s.ctx().entities.saveMany("line", [{ uuid: "n", title: "No" }]);
  assert.equal(fs.existsSync(s.file), false);
  await assert.rejects(
    s.ctx().entities.saveMany("line", "A"),
    /takes a list of records/,
  );
});

test("an atomic transaction puts the whole list back", async () => {
  const s = await setup("many-atomic");
  await s.ctx().entities.save("line", { uuid: "a", title: "A" });
  await assert.rejects(
    s.host.transaction(
      async () => {
        await s.ctx().entities.saveMany("line", [
          { uuid: "b", title: "B" },
          { uuid: "c", title: "C" },
        ]);
        throw new Error("stop");
      },
      { atomic: true },
    ),
    /stop/,
  );
  assert.deepEqual(s.titles(), ["A"]);
});
