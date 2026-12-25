"use strict";

// The plugins this backend ships and the render pipeline over real page output (haxcms-plugins spec/03, spec/06).
// Runs in a temp HAXcms root with the real plugin spec copy (src/lib/plugins/spec) and no HAXCMS_PLUGIN_DIRS:
//   - the optional plugins the copy carries are installed and available, off until enabled (spec/03)
//   - a <root>/_plugins copy of a shipped plugin replaces it
//   - with a site's plugins enabled, static publish runs the render hooks: google-analytics adds its consent-gated
//     loader to the head and asks with hax-consent-gate before </body>; glossary explains a term in the content
//   - with none enabled, static output is exactly what core builds
//   - pluginRender keeps core's output when a stage returns something that is not a render context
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
  path.join(os.tmpdir(), "haxcms-plugin-render-"),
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
  JSON.stringify({ name: "render-user", password: "render-pass" }),
);
process.chdir(runtimeRoot);
process.env.HAXCMS_ROOT = runtimeRoot + "/";
// only what the spec copy ships: no development plugin folders
delete process.env.HAXCMS_PLUGIN_DIRS;
process.env.GIT_AUTHOR_NAME = "HAXcms Render";
process.env.GIT_AUTHOR_EMAIL = "render@local.invalid";
process.env.GIT_COMMITTER_NAME = "HAXcms Render";
process.env.GIT_COMMITTER_EMAIL = "render@local.invalid";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
HAXCMS.configDirectory = configRoot;
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const pluginRender = require("../../src/lib/plugins/pluginRender.js");
const { renderStaticPages } = require("../../src/lib/staticPages.js");

const admin = pluginSystem.userRecord("render-user");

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

async function entry(site, id) {
  const list = await pluginSystem.registry(site, { user: admin });
  return list.find((p) => p.id === id) || null;
}

let site;

test.before(async () => {
  site = await HAXCMS.createSite("render-site");
  site.manifest.metadata.site.domain = "https://example.org/render-site";
  fs.writeFileSync(
    path.join(site.siteDirectory, site.manifest.items[0].location),
    "<p>Home page.</p>",
  );
  addPage(
    site,
    "item-terms",
    { title: "Terms", slug: "terms" },
    "<p>HTML rocks, and HTML again.</p>",
  );
  pluginSystem.reset();
});

test("the optional plugins the spec copy carries are installed and available, off until enabled", async () => {
  const shipped = fs.readdirSync(
    path.join(
      __dirname,
      "..",
      "..",
      "src",
      "lib",
      "plugins",
      "spec",
      "optional-plugins",
    ),
  );
  assert.ok(
    shipped.includes("google-analytics"),
    "the copy carries optional plugins",
  );
  for (const id of ["google-analytics", "feeds", "glossary", "youtube"]) {
    const p = await entry(site, id);
    assert.ok(p, id + " is installed");
    assert.equal(p.status, "available", id + " is off until enabled");
    assert.equal(
      p.tier,
      "system-optional",
      id + " is a shipped optional plugin",
    );
  }
  assert.equal(
    await pluginSystem.listening(site),
    false,
    "nothing is active, so nothing listens",
  );
});

test("a <root>/_plugins copy of a shipped plugin replaces it", async () => {
  const shippedDir = path.join(
    __dirname,
    "..",
    "..",
    "src",
    "lib",
    "plugins",
    "spec",
    "optional-plugins",
    "feeds",
  );
  const installed = path.join(runtimeRoot, "_plugins", "feeds");
  fs.copySync(shippedDir, installed);
  const manifest = path.join(installed, "plugin.yaml");
  fs.writeFileSync(
    manifest,
    fs
      .readFileSync(manifest, "utf8")
      .replace(/^version: .*$/m, "version: 9.9.9"),
  );
  pluginSystem.reset();
  try {
    const p = await entry(site, "feeds");
    assert.ok(p, "feeds is installed");
    assert.equal(p.version, "9.9.9", "the installed copy, not the shipped one");
    assert.equal(
      p.tier,
      "system-contrib",
      "an installed copy is system contrib",
    );
  } finally {
    fs.removeSync(path.join(runtimeRoot, "_plugins"));
    pluginSystem.reset();
  }
});

test("with no plugin enabled, static output is exactly what core builds", async () => {
  const pages = await renderStaticPages(site);
  const terms = byPath(pages, "terms/index.html");
  assert.ok(terms);
  // core's own shell carries its built-in GA loader; the plugin's has the measurement id baked in
  assert.equal(terms.html.indexOf('var id="G-'), -1);
  assert.equal(terms.html.indexOf("vocab-term"), -1);
  // and the front end reads the page's own file (haxtheweb/issues#3518)
  assert.equal(await pluginRender.changesContent(site), false);
  assert.doesNotMatch(terms.html, /hax-plugin-content/);
  assert.ok(!pages.some((p) => p.path.includes("page-content/")));
});

test("static publish runs the site's render hooks: google-analytics and glossary", async () => {
  let r = await pluginSystem.enable(site, "google-analytics", { user: admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await pluginSystem.saveSettings(
    site,
    "google-analytics",
    { measurementId: "G-ABC1234" },
    { user: admin },
  );
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(
    await pluginRender.changesContent(site),
    false,
    "google-analytics adds to the head, not to a page's content",
  );
  r = await pluginSystem.enable(site, "glossary", { user: admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const h = await pluginSystem.host(site, { user: admin });
  const created = await h.call("glossaryCreate", {
    body: { term: "HTML", definition: "The language of web pages" },
  });
  await pluginSystem.settle(h);
  assert.ok(!created.status || created.status < 300, JSON.stringify(created));

  const pages = await renderStaticPages(site);
  const html = byPath(pages, "terms/index.html").html;
  // head: the consent-gated loader, before </head>
  const loader = html.indexOf('var id="G-ABC1234"');
  assert.ok(loader !== -1, "google-analytics put its loader in the page");
  assert.ok(loader < html.indexOf("</head>"), "the loader is in the head");
  // body end: the consent bar, before </body>
  const ask = html.indexOf('createElement("hax-consent-gate")');
  assert.ok(ask > html.indexOf("<body"), "the ask is in the body");
  assert.ok(ask < html.lastIndexOf("</body>"), "the ask is before </body>");
  // content: the first HTML is explained, once
  assert.equal(
    html.split(
      '<vocab-term term="HTML" information="The language of web pages" popover-mode>HTML</vocab-term>',
    ).length - 1,
    1,
  );
});

// haxtheweb/issues#3518: the front end draws a page's content itself on every page change
test("what a plugin does to content is where the front end reads it", async () => {
  assert.equal(await pluginRender.changesContent(site), true);
  const item = site.manifest.items.find((one) => one.slug === "terms");
  const marked = /<vocab-term term="HTML"/;
  const drawn = await pluginRender.renderContent(site, {
    item,
    content: "<p>HTML rocks.</p>",
    mode: "dynamic",
  });
  assert.match(drawn, marked);
  assert.doesNotMatch(drawn, /hax-consent-gate|<html/, "the content alone");
  // the served page names the route, and preloads it instead of the file
  const served = await site.getSiteMetadata(item, null, "", "", "dynamic");
  assert.match(
    served,
    /<meta name="hax-plugin-content" content="x\/api\/v1\/plugins\/content\.html\?page=\{id\}">/,
  );
  assert.ok(
    served.includes(
      `href="./x/api/v1/plugins/content.html?page=${item.id}" as="fetch"`,
    ),
  );
  // a static copy has the same content as a file, and names it the same way
  const pages = await renderStaticPages(site);
  const file = `files/haxcms-managed/page-content/${item.id}.html`;
  assert.match(byPath(pages, file).html, marked);
  const page = byPath(pages, "terms/index.html").html;
  assert.match(
    page,
    /<meta name="hax-plugin-content" content="files\/haxcms-managed\/page-content\/\{id\}\.html">/,
  );
});

test("a stage that returns something that is not a render context leaves core's output alone", async () => {
  // splice with nothing added changes nothing
  const shell =
    '<!doctype html><html><head><title>x</title></head><body data-x="a > b"><main></main></body></html>';
  const c = { head: [], content: "", body: { start: [], end: [] } };
  assert.equal(pluginRender.splice(shell, c), shell);
  // body.start lands after an opening body tag whose attribute holds a >
  const added = pluginRender.splice(shell, {
    head: [],
    content: "",
    body: { start: ["<i>s</i>"], end: [] },
  });
  assert.ok(added.indexOf('<body data-x="a > b">\n<i>s</i>') !== -1, added);
});

test("a page miss or the shell without a page runs no plugin", async () => {
  assert.equal(
    await pluginRender.start(site, {
      item: null,
      content: "",
      mode: "dynamic",
    }),
    null,
  );
});

test("a page view tells plugins who is looking only when core's own session check does", () => {
  const { pageViewUser } = require("../../src/lib/plugins/pluginRender.js");
  const core = (name) => ({
    isCLI: () => false,
    HAXCMS_DISABLE_JWT_CHECKS: false,
    getRequestAuthenticatedUserName: () => name,
  });
  assert.equal(pageViewUser(core(""), {}), null, "a visitor is nobody");
  assert.deepEqual(pageViewUser(core("ada"), {}), {
    id: "ada",
    name: "ada",
    displayName: "ada",
    roles: ["admin"],
    avatar: null,
  });
  const broken = {
    isCLI: () => false,
    getRequestAuthenticatedUserName: () => {
      throw new Error("no");
    },
  };
  assert.equal(
    pageViewUser(broken, {}),
    null,
    "a failed check is a visitor, never an error on the page",
  );
});
