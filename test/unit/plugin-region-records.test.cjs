"use strict";

// Region records a plugin saves through ctx.entities (spec/13, region records; haxtheweb/issues#2743) go through
// core's region storage on a REAL site: the jos.index in the site's _config, content sanitized like the region
// editor's, read back by a fresh engine, removed by the plugin's disable hook. The spec's conformance cases check the
// engine's records (hooks-024 to hooks-028); this checks the files. Mirrors haxcms-php
// PluginPlatformTest::testSiteLifecycleHooksRunWithSiteScopeAndStoreRegionRecords.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-regions-"));
process.env.HAXCMS_ROOT = testRoot + "/";
const spec = path.join(__dirname, "..", "..", "src", "lib", "plugins", "spec");
const remix = path.join(spec, "optional-plugins", "remix-button");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
HAXCMS.configDirectory = path.join(testRoot, "_config");
fs.ensureDirSync(HAXCMS.configDirectory);

test.after(() => {
  fs.removeSync(testRoot);
});

async function hostFor(site) {
  const { HaxcmsPluginHost } = await import(
    "../../src/lib/plugins/HaxcmsPluginHost.mjs"
  );
  const host = new HaxcmsPluginHost({
    site,
    root: fs.mkdtempSync(path.join(testRoot, "stores-")),
  });
  await host.load([remix]);
  return host;
}

test("a site enable stores the plugin's region in core's region storage and a disable removes it", async () => {
  const site = await HAXCMS.loadSite("regions-demo", true);
  assert.ok(site && site.manifest, "site created");
  const dir = site.siteDirectory;
  const index = path.join(dir, "_config", "entities", "regions.json");
  const content = path.join(dir, "_config", "regions", "remix-with-hax.html");
  const host = await hostFor(site);

  assert.equal((await host.disable("remix-button")).status, 200);
  const on = await host.enable("remix-button", {
    options: { region: "footerSecondary" },
  });
  assert.equal(on.status, 200, JSON.stringify(on));
  assert.deepEqual(
    fs.readJsonSync(index).items.map((i) => i.id),
    ["remix-with-hax"],
  );
  const stored = fs.readJsonSync(index).items[0];
  assert.equal(stored.metadata.region, "footerSecondary");
  assert.equal(stored.metadata.visibility, "everywhere");
  assert.match(fs.readFileSync(content, "utf8"), /<site-remix-button/);

  // a fresh engine reads it back from disk
  const again = await hostFor(site);
  assert.equal(
    again.records.region["remix-with-hax"].metadata.region,
    "footerSecondary",
  );

  // disable takes it away, files and all
  assert.equal(
    (await host.disable("remix-button", { options: on.body.options })).status,
    200,
  );
  assert.deepEqual(fs.readJsonSync(index).items, []);
  assert.equal(fs.existsSync(content), false);
});

test("a region record core's region storage would refuse is refused before anything is written", async () => {
  const site = await HAXCMS.loadSite("regions-refused", true);
  const host = await hostFor(site);
  await assert.rejects(
    host.saveEntity("region", {
      id: "bad",
      title: "Bad",
      metadata: { region: "header", visibility: "nowhere" },
    }),
    /region record: metadata\.visibility is one of everywhere, page, pageAndChildren/,
  );
  assert.equal(
    fs.existsSync(
      path.join(site.siteDirectory, "_config", "entities", "regions.json"),
    ),
    false,
  );
});

// ---- the enable routes' layer (pluginSystem): choices on the record, back to disable; every site (spec/03) ----
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const records = require("../../src/lib/plugins/pluginRecords.js");

const regionsOf = (site) => {
  const index = path.join(
    site.siteDirectory,
    "_config",
    "entities",
    "regions.json",
  );
  return fs.existsSync(index) ? fs.readJsonSync(index).items : [];
};

test("a site enable checks its choices, keeps them on the record and hands them back to disable", async () => {
  pluginSystem.reset();
  const site = await HAXCMS.loadSite("regions-choices", true);
  const refused = await pluginSystem.enable(site, "remix-button", {
    options: { colour: "red" },
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, "unknown enable choice: colour");
  assert.deepEqual(regionsOf(site), [], "a refused enable runs nothing");

  const on = await pluginSystem.enable(site, "remix-button", {
    options: { region: "footerSecondary" },
  });
  assert.equal(on.status, 200, JSON.stringify(on));
  assert.deepEqual(on.body.options, { region: "footerSecondary" });
  assert.deepEqual(
    records.optionsOf(HAXCMS.configDirectory, site, "remix-button"),
    { region: "footerSecondary" },
  );
  assert.equal(regionsOf(site)[0].metadata.region, "footerSecondary");

  const off = await pluginSystem.disable(site, "remix-button");
  assert.equal(off.status, 200, JSON.stringify(off));
  assert.deepEqual(regionsOf(site), []);
  assert.equal(
    records.optionsOf(HAXCMS.configDirectory, site, "remix-button"),
    null,
  );
});

test("everySite on a system enable turns it on site by site; a plugin without everySite is refused", async () => {
  pluginSystem.reset();
  const a = await HAXCMS.loadSite("every-a", true);
  const b = await HAXCMS.loadSite("every-b", true);
  const r = await pluginSystem.enable(null, "remix-button", {
    everySite: true,
  });
  assert.equal(r.status, 200, JSON.stringify(r));
  for (const name of ["every-a", "every-b"]) {
    const row = r.body.siteResults.find((s) => s.site === name);
    assert.ok(row && row.status === 200, JSON.stringify(r.body.siteResults));
    assert.ok(
      r.body.sites.includes(name),
      "the entry lists the site it is on for",
    );
  }
  for (const site of [a, b]) {
    assert.deepEqual(
      regionsOf(site).map((i) => i.id),
      ["remix-with-hax"],
    );
  }
  // it is on site by site, not for the system
  assert.deepEqual(records.enabledIds(HAXCMS.configDirectory, null), []);
  assert.deepEqual(records.enabledIds(HAXCMS.configDirectory, a), [
    "remix-button",
  ]);

  const refused = await pluginSystem.enable(null, "glossary", {
    everySite: true,
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "this plugin is not turned on site by site");
});
