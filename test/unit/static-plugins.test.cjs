"use strict";
// Plugin front ends in static copies (haxtheweb/issues#3513): a staticCapable plugin whose block a published page uses
// travels with the copy (its frontend/dist files under files/haxcms-managed/plugins/<id>/, a registry.json beside them
// with entries relative to it, and a meta tag on every page naming that registry); a block of a plugin that needs a
// server becomes a notice saying so, linking the live page when the caller knows the live site; the report names the
// pages first. The reference example plugin (staticCapable: false, block awesome-explosion) stands for the second
// kind, a stand-in tip-jar plugin for the first.
//
// Constraints honored: CommonJS (.cjs), require(), node:test + node:assert/strict, no optional chaining.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "static-plugins-"));
process.env.HAXCMS_ROOT = testRoot + "/";
const spec = path.join(__dirname, "..", "..", "src", "lib", "plugins", "spec");
const tipJar = path.join(testRoot, "dev-plugins", "tip-jar");
process.env.HAXCMS_PLUGIN_DIRS = [
  path.join(spec, "conformance", "reference", "example"),
  tipJar,
].join(path.delimiter);

fs.ensureDirSync(path.join(tipJar, "registries", "elements"));
fs.ensureDirSync(path.join(tipJar, "frontend", "dist", "lib"));
fs.ensureDirSync(path.join(tipJar, "src", "nodejs"));
fs.ensureDirSync(path.join(tipJar, "src", "php"));
fs.writeFileSync(
  path.join(tipJar, "src", "nodejs", "index.js"),
  "export default { hooks: {} };\n",
);
fs.writeFileSync(
  path.join(tipJar, "src", "php", "Plugin.php"),
  "<?php\nclass TipJarPlugin {}\n",
);
fs.writeFileSync(
  path.join(tipJar, "plugin.yaml"),
  [
    'specVersion: "0.1.0"',
    "id: tip-jar",
    "uuid: 9c2d4e6f-1a3b-4c5d-8e7f-0a1b2c3d4e5f",
    "title: Tip jar",
    "description: A buy button that runs in the browser.",
    "version: 0.2.0",
    "category: other",
    "icon: icons:payment",
    "license: Apache-2.0",
    "tagPrefix: tip-",
    "runtimes: [nodejs, php]",
    "entry:",
    "  nodejs: src/nodejs/index.js",
    "  php: src/php/Plugin.php",
    "staticCapable: true",
    "",
  ].join("\n"),
);
fs.writeFileSync(
  path.join(tipJar, "registries", "elements", "tip-jar.yaml"),
  [
    "tag: tip-jar",
    "path: frontend/dist/tip-jar.js",
    "role: block",
    "haxProperties: frontend/dist/tip-jar.haxProperties.json",
    "xapi:",
    "  verbs: [completed]",
    "  objectType: http://adlnet.gov/expapi/activities/interaction",
    "  result: [completion]",
    "  countsTowardCompletion: true",
    "  done: a tip was left",
    "",
  ].join("\n"),
);
fs.writeFileSync(
  path.join(tipJar, "frontend", "dist", "tip-jar.js"),
  'import "./lib/helper.js";\nclass TipJar extends HTMLElement {}\ncustomElements.define("tip-jar", TipJar);\n',
);
fs.writeFileSync(
  path.join(tipJar, "frontend", "dist", "lib", "helper.js"),
  "export const helper = 1;\n",
);
fs.writeFileSync(
  path.join(tipJar, "frontend", "dist", "tip-jar.haxProperties.json"),
  JSON.stringify({
    gizmo: {
      title: "Tip jar",
      description: "A tip button",
      icon: "icons:payment",
    },
    settings: { configure: [], advanced: [] },
  }),
);
// binary files are not carried
fs.writeFileSync(
  path.join(tipJar, "frontend", "dist", "logo.png"),
  Buffer.from([0x89, 0x50]),
);

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
HAXCMS.configDirectory = path.join(testRoot, "_config");
fs.ensureDirSync(HAXCMS.configDirectory);
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const staticPlugins = require("../../src/lib/plugins/staticPlugins.js");
const { renderStaticPages } = require("../../src/lib/staticPages.js");

let site;

function addPage(id, slug, content) {
  const location = "pages/" + id + "/index.html";
  fs.ensureDirSync(path.join(site.siteDirectory, "pages", id));
  fs.writeFileSync(path.join(site.siteDirectory, location), content);
  site.manifest.items.push({
    id,
    indent: 0,
    location,
    order: site.manifest.items.length,
    parent: null,
    title: slug,
    slug,
    description: "",
    metadata: {},
  });
}

function byPath(pages, p) {
  return pages.find((x) => x.path === p);
}

before(async () => {
  site = await HAXCMS.loadSite("static-plugins-demo", true);
  site.manifest.metadata.site.domain = "https://example.org/demo";
  fs.writeFileSync(
    path.join(site.siteDirectory, site.manifest.items[0].location),
    "<p>Home.</p>",
  );
  addPage(
    "item-shop",
    "shop",
    '<p>Buy one.</p><tip-jar price="5"></tip-jar><tip-jars-not-mine></tip-jars-not-mine>',
  );
  addPage(
    "item-boom",
    "boom",
    '<p>Boom.</p><awesome-explosion size="big"><span>inner</span></awesome-explosion><p>After.</p>',
  );
  pluginSystem.reset();
});

after(() => fs.removeSync(testRoot));

test("the report names what travels and which pages need the live site", async () => {
  const report = await staticPlugins.staticPluginReport(site);
  assert.deepEqual(report.carried, ["tip-jar"]);
  assert.equal(report.liveOnly.length, 1);
  assert.equal(report.liveOnly[0].id, "example");
  assert.deepEqual(report.liveOnly[0].pages, ["boom"]);
});

test("a build from the site's folder alone gives a notice for what its own list can't name", async () => {
  // the list only names staticCapable plugins, so a quiz that is on looks the same as one that is off
  const plugin = {
    id: "quiz",
    status: "available",
    dir: testRoot,
    manifest: { title: "Quiz" },
  };
  const pages = [
    { item: { slug: "test" }, content: "<quiz-form></quiz-form>" },
  ];
  const { host } = pluginSystem;
  const { getDeploymentProfile } = HAXCMS;
  pluginSystem.host = async () => ({
    plugins: [plugin],
    registry: () => [{ id: "quiz", staticCapable: false }],
    frontEnd: () => ({}),
    elements: () => [{ tag: "quiz-form", role: "block", path: "x.js" }],
  });
  try {
    HAXCMS.getDeploymentProfile = () => "single-site";
    const alone = await staticPlugins.staticPluginPlan(site, pages);
    assert.deepEqual(
      alone.liveOnly.map((p) => [p.id, p.pages]),
      [["quiz", ["test"]]],
    );
    assert.match(
      staticPlugins.withLiveOnlyNotices(pages[0].content, alone),
      /haxcms-live-only/,
    );
    // a server knows what is off, and leaves it alone
    HAXCMS.getDeploymentProfile = () => "self-hosted-multi-site";
    const server = await staticPlugins.staticPluginPlan(site, pages);
    assert.deepEqual(server.liveOnly, []);
  } finally {
    pluginSystem.host = host;
    HAXCMS.getDeploymentProfile = getDeploymentProfile;
  }
});

test("a static copy carries the staticCapable plugin's text files and a relative registry", async () => {
  const pages = await renderStaticPages(site, {
    liveUrl: "https://haxcms.example.edu/sites/demo",
  });
  const registry = byPath(pages, "files/haxcms-managed/plugins/registry.json");
  assert.ok(registry, "registry written");
  assert.deepEqual(JSON.parse(registry.html), {
    "tip-jar": "./tip-jar/tip-jar.js",
  });
  assert.ok(byPath(pages, "files/haxcms-managed/plugins/tip-jar/tip-jar.js"));
  assert.ok(
    byPath(pages, "files/haxcms-managed/plugins/tip-jar/lib/helper.js"),
    "files it imports travel too",
  );
  assert.equal(
    byPath(pages, "files/haxcms-managed/plugins/tip-jar/logo.png"),
    undefined,
  );
  // nothing of the live-only plugin travels
  assert.equal(
    pages.some((p) =>
      p.path.startsWith("files/haxcms-managed/plugins/example"),
    ),
    false,
  );
  // what its blocks track travels too (haxtheweb/issues#3507), and only theirs
  assert.deepEqual(
    JSON.parse(byPath(pages, "files/haxcms-managed/plugins/xapi.json").html),
    {
      "tip-jar": {
        tag: "tip-jar",
        event: "user-engagement",
        verbs: ["completed"],
        objectType: "http://adlnet.gov/expapi/activities/interaction",
        result: ["completion"],
        countsTowardCompletion: true,
        done: "a tip was left",
      },
    },
  );
  assert.match(
    byPath(pages, "shop/index.html").html,
    /<meta name="hax-plugin-xapi" content="\/demo\/files\/haxcms-managed\/plugins\/xapi\.json">/,
  );
  // every page names the registry
  for (const p of ["index.html", "shop/index.html", "boom/index.html"]) {
    assert.match(
      byPath(pages, p).html,
      /<meta name="hax-plugin-registry" content="\/demo\/files\/haxcms-managed\/plugins\/registry\.json">/,
      p,
    );
  }
  const shop = byPath(pages, "shop/index.html").html;
  assert.match(shop, /<tip-jar price="5"><\/tip-jar>/);
});

test("a block that needs the live site becomes a notice linking its live page", async () => {
  const pages = await renderStaticPages(site, {
    liveUrl: "https://haxcms.example.edu/sites/demo",
  });
  const boom = byPath(pages, "boom/index.html").html;
  assert.doesNotMatch(boom, /<awesome-explosion/);
  assert.match(
    boom,
    /<div class="haxcms-live-only" role="note" data-plugin="example"[^>]*>Example \(awesome\) needs the live site, so it isn&#39;t shown in this copy\. <a href="https:\/\/haxcms\.example\.edu\/sites\/demo\/boom">View it on the live site<\/a><\/div><p>After\.<\/p>/,
  );
});

test("the notice is there after a page change too", async () => {
  const pages = await renderStaticPages(site, {
    liveUrl: "https://haxcms.example.edu/sites/demo",
  });
  const drawn = byPath(
    pages,
    "files/haxcms-managed/page-content/item-boom.html",
  ).html;
  assert.match(drawn, /class="haxcms-live-only"/);
  assert.match(
    drawn,
    /href="https:\/\/haxcms\.example\.edu\/sites\/demo\/boom"/,
  );
  assert.doesNotMatch(drawn, /<awesome-explosion/);
  assert.match(
    byPath(pages, "shop/index.html").html,
    /<meta name="hax-plugin-content"/,
  );
});

test("without the live site's address the notice has no link", async () => {
  const pages = await renderStaticPages(site, {});
  const boom = byPath(pages, "boom/index.html").html;
  assert.match(boom, /class="haxcms-live-only"/);
  assert.doesNotMatch(boom, /View it on the live site/);
});

test("the notice is in the site's language", () => {
  const plugin = { id: "x", title: "Tips $& <b>" };
  const notice = (lang) =>
    staticPlugins.liveOnlyNotice(plugin, "https://live.example/a", lang);
  assert.match(
    notice("es"),
    />Tips \$&amp; &lt;b&gt; necesita el sitio en vivo, por eso no se muestra en esta copia\. <a href="https:\/\/live\.example\/a">Verlo en el sitio en vivo<\/a></,
  );
  assert.match(notice("pt-BR"), /precisa do site ativo/);
  assert.match(notice("zh-TW"), /線上網站/);
  assert.doesNotMatch(notice("en-GB"), /lang=/);
  // no translation: English, and the page says which language it is
  assert.match(notice("xh"), /role="note"[^>]* lang="en"[^>]*>Tips .* needs/);
});

test("every translation of the notice names the plugin", () => {
  const words = require("../../src/lib/shared/live-only-notice.json");
  for (const [lang, one] of Object.entries(words)) {
    assert.deepEqual(Object.keys(one), ["needs", "view"], lang);
    assert.equal(one.needs.split("{title}").length, 2, lang);
    assert.ok(one.view.length > 1, lang);
  }
});

test("a copy carries the element that draws a saved view, which the page never names", async () => {
  const id = "aaaaaaaa-0000-4000-8000-000000000001";
  const file = path.join(site.siteDirectory, `views-${id}.json`);
  const pages = [
    {
      item: { id: "v", slug: "v" },
      content: `<site-view view="${id.toUpperCase()}"></site-view>`,
    },
  ];
  const drawnBy = async (tag) => {
    fs.writeJsonSync(file, { view: { element: { tag } }, records: [] });
    return staticPlugins.staticPluginPlan(site, pages);
  };
  const carried = await drawnBy("tip-jar");
  assert.deepEqual(
    carried.carried.map((p) => [p.id, Object.keys(p.tags)]),
    [["tip-jar", ["tip-jar"]]],
  );
  // one that needs the live site is a list in the copy: no notice, no warning
  assert.deepEqual(await drawnBy("awesome-explosion"), {
    carried: [],
    liveOnly: [],
  });
  assert.deepEqual((await drawnBy("../x")).carried, []);
  fs.removeSync(file);
  assert.deepEqual(
    (await staticPlugins.staticPluginPlan(site, pages)).carried,
    [],
  );
});

test("the report says what the copy's site.json records", async () => {
  const report = await staticPlugins.staticPluginReport(site);
  assert.deepEqual(
    report.metadata.map((one) => one.id),
    report.carried,
  );
  assert.ok(report.metadata.length > 0);
  report.metadata.forEach((one) =>
    assert.match(one.assetsHash, /^[0-9a-f]{64}$/),
  );
});

test("the notice only replaces the element itself, not longer tags that start with its name", () => {
  const out = staticPlugins.withLiveOnlyNotices(
    "<a-b-c></a-b-c><a-bx>keep</a-bx><a-b x='1'>go</a-b><a-b>unclosed",
    { liveOnly: [{ id: "x", title: "X", tags: ["a-b"] }] },
  );
  assert.equal(
    out,
    "<a-b-c></a-b-c><a-bx>keep</a-bx>" +
      staticPlugins.liveOnlyNotice({ id: "x", title: "X" }, "") +
      "<a-b>unclosed",
  );
});

test("with plugins off a static copy carries nothing", async () => {
  process.env.HAXCMS_PLUGINS = "off";
  try {
    const pages = await renderStaticPages(site, {});
    assert.equal(
      pages.some((p) => p.path.startsWith("files/haxcms-managed/plugins")),
      false,
    );
    assert.doesNotMatch(
      byPath(pages, "index.html").html,
      /hax-plugin-registry/,
    );
  } finally {
    delete process.env.HAXCMS_PLUGINS;
  }
});
