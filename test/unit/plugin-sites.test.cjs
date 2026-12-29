"use strict";

// What ctx.sites reads (haxcms-plugins spec/13 section 4a; haxtheweb/issues#1210): which sites a system plugin sees for
// the person asking, in every deployment, and which page files it can reach. Scenario ids match haxcms-php
// tests/Unit/PluginSitesTest.php.
//
// Constraints honored: CommonJS (.cjs), require(), node:test + node:assert/strict.

const { test, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const base = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-plugin-sites-"));
process.env.HAXCMS_ROOT = path.join(base, "hosted") + "/";
fs.mkdirSync(process.env.HAXCMS_ROOT);
const {
  openableSites,
  siteContent,
} = require("../../src/lib/plugins/pluginSites.js");
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const { HAXCMS } = require("../../src/lib/HAXCMS.js");

const SPEC = path.join(__dirname, "../../src/lib/plugins/spec");
const ada = { id: "ada", name: "ada" };
let count = 0;

beforeEach(() => {
  delete process.env.HAXCMS_PUBLIC_URL;
});
after(() => {
  delete process.env.HAXCMS_PLUGIN_DIRS;
  pluginSystem.reset();
  fs.rmSync(base, { recursive: true, force: true });
});

// a HAXcms rooted at a new folder: `iam` for HAXiam, `under` for where the root sits
function haxcms({ iam = false, under = null } = {}) {
  const root = path.join(base, `root${++count}`, under || "");
  fs.mkdirSync(root, { recursive: true });
  return {
    HAXCMS_ROOT: root + "/",
    sitesDirectory: "_sites",
    basePath: "/",
    isIAMEnabled: () => iam,
    generateMachineName: (name) => HAXCMS.generateMachineName(name),
  };
}
function addSite(h, name, extra = {}) {
  const dir = path.join(h.HAXCMS_ROOT, h.sitesDirectory, name);
  fs.mkdirSync(path.join(dir, "pages/p1"), { recursive: true });
  fs.writeFileSync(path.join(dir, "pages/p1/index.html"), `<p>${name}</p>`);
  fs.writeFileSync(
    path.join(dir, "site.json"),
    JSON.stringify({
      id: "same-id",
      title: name,
      metadata: { site: { name, ...extra } },
      items: [
        { id: "p1", title: "Home", location: "pages/p1/index.html" },
        ...(extra.items || []),
      ],
    }),
  );
  return dir;
}
const names = (list) => list.map((s) => s.name).sort();

test("SIT-01 multi-site: a signed-in person sees every site by folder name", () => {
  const h = haxcms();
  addSite(h, "biology");
  addSite(h, "biology-copy", { domain: "https://bio.example.org" });
  fs.mkdirSync(path.join(h.HAXCMS_ROOT, "_sites/not-a-site"));
  addSite(h, ".hidden");
  const all = openableSites(h, ada);
  assert.deepEqual(names(all), ["biology", "biology-copy"]);
  const [copy] = openableSites(h, ada, "biology-copy");
  assert.equal(copy.path, "/_sites/biology-copy/");
  assert.equal(copy.url, "https://bio.example.org/");
  assert.equal(copy.remixedFrom, null);
  assert.equal(openableSites(h, ada, "biology")[0].url, null);
  process.env.HAXCMS_PUBLIC_URL = "https://hax.example.org/";
  assert.equal(
    openableSites(h, ada, "biology")[0].url,
    "https://hax.example.org/sites/biology/",
  );
});

test("SIT-02 a visitor sees none", () => {
  const h = haxcms();
  addSite(h, "biology");
  assert.deepEqual(openableSites(h, null), []);
  assert.deepEqual(openableSites(h, { id: "" }, "biology"), []);
});

test("SIT-03 a single site has nothing to read across, and no folder is made", () => {
  const h = haxcms();
  assert.deepEqual(openableSites(h, ada), []);
  assert.deepEqual(openableSites(h, ada, "biology"), []);
  assert.equal(fs.existsSync(path.join(h.HAXCMS_ROOT, "_sites")), false);
});

test("SIT-04 HAXiam: a person sees their own sites and those shared with them, in their own folder only", () => {
  const theirs = haxcms({ iam: true, under: "users/ada" });
  addSite(theirs, "mine");
  const other = haxcms({ iam: true, under: "users/grace" });
  const shared = addSite(other, "shared");
  addSite(other, "private");
  fs.symlinkSync(
    shared,
    path.join(theirs.HAXCMS_ROOT, "_sites/shared"),
    "junction",
  );
  assert.deepEqual(names(openableSites(theirs, ada)), ["mine", "shared"]);
  const [s] = openableSites(theirs, ada, "shared");
  assert.equal(siteContent(s, s.site.items[0]), "<p>shared</p>");
  assert.deepEqual(openableSites(theirs, ada, "private"), []);
  // someone else's folder, and a root that is nobody's
  assert.deepEqual(openableSites(other, ada), []);
  assert.deepEqual(openableSites(other, ada, "shared"), []);
  const nobody = haxcms({ iam: true });
  addSite(nobody, "mine");
  assert.deepEqual(openableSites(nobody, ada), []);
});

test("SIT-05 a name is one folder, never a path", () => {
  const h = haxcms();
  addSite(h, "biology");
  fs.writeFileSync(
    path.join(h.HAXCMS_ROOT, "site.json"),
    JSON.stringify({ title: "outside", items: [] }),
  );
  for (const name of ["..", ".", "", "../_sites/biology", "a\\b", "a\0b"]) {
    assert.deepEqual(openableSites(h, ada, name), [], JSON.stringify(name));
  }
});

test("SIT-06 only page files inside the site's pages folder are read", () => {
  const h = haxcms();
  const dir = addSite(h, "biology");
  fs.mkdirSync(path.join(dir, "files"));
  fs.writeFileSync(path.join(dir, "files/a.html"), "not a page");
  fs.writeFileSync(path.join(dir, "pages/p1/notes.txt"), "not a page");
  fs.writeFileSync(path.join(h.HAXCMS_ROOT, "secret.html"), "secret");
  fs.symlinkSync(
    path.join(h.HAXCMS_ROOT, "secret.html"),
    path.join(dir, "pages/link.html"),
  );
  const [s] = openableSites(h, ada, "biology");
  assert.equal(siteContent(s, s.site.items[0]), "<p>biology</p>");
  for (const location of [
    "files/a.html",
    "pages/p1/notes.txt",
    "pages/../files/a.html",
    "../../secret.html",
    "pages/link.html",
    "pages/missing.html",
    "",
    undefined,
  ]) {
    assert.equal(siteContent(s, { location }), null, String(location));
  }
});

const carries = fs.existsSync(
  path.join(SPEC, "optional-plugins/compare-sites/plugin.yaml"),
);
test(
  "SIT-07 the system engine answers a plugin from the real sites folder",
  {
    skip: carries ? false : "the spec copy does not carry compare-sites yet",
  },
  async () => {
    const h = {
      HAXCMS_ROOT: HAXCMS.HAXCMS_ROOT,
      sitesDirectory: HAXCMS.sitesDirectory,
    };
    addSite(h, "one", { created: 1700000000 });
    addSite(h, "two", { created: 1710000000 });
    process.env.HAXCMS_PLUGIN_DIRS = path.join(
      SPEC,
      "optional-plugins/compare-sites",
    );
    pluginSystem.reset();
    const engine = await pluginSystem.systemHost({ user: ada });
    const r = await engine.call(
      "compareSitesScreen",
      { query: { sites: "one,two", show: "all" } },
      { credentials: "both" },
    );
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const table = r.body.blocks[r.body.blocks.length - 1];
    assert.equal(table.rows.length, 1);
    assert.equal(table.rows[0].status, "Changed");
    assert.equal(table.rows[0].differences, "Content");
  },
);
