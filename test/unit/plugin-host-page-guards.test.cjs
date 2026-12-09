"use strict";

// A plugin's page saves and deletes keep the rules of core's own page saves
// (lib/plugins/HaxcmsPluginHost.mjs): the file is the page's location inside
// this site's pages/ folder, the content is sanitized, and a delete removes
// only that page's own files. Mirrored in haxcms-php
// tests/Unit/PluginHostPageGuardsTest.php; the same cases, the same ids.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const JSONOutlineSchema = require("../../src/lib/JSONOutlineSchema.js");

const page = (id, location) => ({
  id,
  title: id,
  slug: id,
  location,
  order: 0,
  indent: 0,
  parent: null,
  metadata: {},
});

async function setup(t, items) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-host-pages-"));
  t.after(() => fs.removeSync(root));
  const siteDirectory = path.join(root, "_sites", "one");
  const other = path.join(root, "_sites", "other", "pages");
  fs.ensureDirSync(path.join(siteDirectory, "pages"));
  fs.ensureDirSync(other);
  fs.writeFileSync(path.join(other, "keep.html"), "<p>keep</p>");
  for (const item of items) {
    const full = path.join(siteDirectory, item.location);
    if (full.startsWith(siteDirectory + path.sep)) {
      fs.ensureDirSync(path.dirname(full));
      fs.writeFileSync(full, `<p>${item.id}</p>`);
    }
  }
  fs.writeFileSync(
    path.join(siteDirectory, "site.json"),
    JSON.stringify({
      id: "0d2f5a52-8a0b-4cb7-9d1e-7d1d7f0c2a11",
      title: "One",
      metadata: { site: { name: "one" } },
      items,
    }),
  );
  const manifest = new JSONOutlineSchema();
  await manifest.load(path.join(siteDirectory, "site.json"));
  const { HaxcmsPluginHost } = await import(
    "../../src/lib/plugins/HaxcmsPluginHost.mjs"
  );
  const site = {
    manifest,
    siteDirectory,
    name: "one",
    resolvePageLocationRealPath: () => null,
  };
  const host = new HaxcmsPluginHost({ site, root, version: "0.0.0" });
  const keep = path.join(other, "keep.html");
  return { host, siteDirectory, keep, manifest };
}

test("PHG-01 a page save writes sanitized content", async (t) => {
  const { host, siteDirectory } = await setup(t, [
    page("a", "pages/a/index.html"),
  ]);
  await host.saveEntity("page", {
    id: "a",
    title: "a",
    content: '<p onclick="x()">ok</p><script>alert(1)</script>',
  });
  assert.equal(
    fs.readFileSync(path.join(siteDirectory, "pages/a/index.html"), "utf8"),
    "<p>ok</p>",
  );
});

test("PHG-02 a page whose location leaves the site is not written", async (t) => {
  const { host, keep } = await setup(t, [
    page("out", "../other/pages/keep.html"),
  ]);
  await assert.rejects(
    host.saveEntity("page", { id: "out", title: "out", content: "<p>x</p>" }),
    /not a page file inside this site/,
  );
  assert.equal(fs.readFileSync(keep, "utf8"), "<p>keep</p>");
});

test("PHG-03 a page whose location is outside pages/ is not written", async (t) => {
  const { host, siteDirectory } = await setup(t, [page("root", "index.html")]);
  await assert.rejects(
    host.saveEntity("page", { id: "root", title: "root", content: "<p>x</p>" }),
  );
  assert.equal(
    fs.readFileSync(path.join(siteDirectory, "index.html"), "utf8"),
    "<p>root</p>",
  );
});

test("PHG-04 a new page is written under pages/", async (t) => {
  const { host, siteDirectory, manifest } = await setup(t, []);
  await host.saveEntity("page", {
    id: "new-123456",
    title: "Brand New",
    content: "<p>new</p>",
  });
  const item = manifest.items.find((x) => x.id === "new-123456");
  assert.equal(item.location, "pages/brand-new-123456/index.html");
  assert.equal(
    fs.readFileSync(path.join(siteDirectory, item.location), "utf8"),
    "<p>new</p>",
  );
});

test("PHG-05 deleting a page stored flat under pages/ removes only its file", async (t) => {
  const { host, siteDirectory } = await setup(t, [
    page("flat", "pages/flat.html"),
    page("b", "pages/b/index.html"),
  ]);
  assert.deepEqual(await host.deleteEntity("page", "flat"), { deleted: true });
  assert.equal(
    fs.existsSync(path.join(siteDirectory, "pages/flat.html")),
    false,
  );
  assert.equal(
    fs.existsSync(path.join(siteDirectory, "pages/b/index.html")),
    true,
  );
});

test("PHG-06 deleting a page that shares its folder keeps the other page", async (t) => {
  const { host, siteDirectory } = await setup(t, [
    page("one", "pages/shared/one.html"),
    page("two", "pages/shared/two.html"),
  ]);
  await host.deleteEntity("page", "one");
  assert.equal(
    fs.existsSync(path.join(siteDirectory, "pages/shared/one.html")),
    false,
  );
  assert.equal(
    fs.existsSync(path.join(siteDirectory, "pages/shared/two.html")),
    true,
  );
});

test("PHG-07 deleting a page with a folder of its own removes the folder", async (t) => {
  const { host, siteDirectory } = await setup(t, [
    page("a", "pages/a/index.html"),
    page("b", "pages/b/index.html"),
  ]);
  await host.deleteEntity("page", "a");
  assert.equal(fs.existsSync(path.join(siteDirectory, "pages/a")), false);
  assert.equal(fs.existsSync(path.join(siteDirectory, "pages/b")), true);
});

test("PHG-08 deleting a page whose location leaves the site removes no file", async (t) => {
  const { host, keep, manifest } = await setup(t, [
    page("out", "../other/pages/keep.html"),
  ]);
  assert.deepEqual(await host.deleteEntity("page", "out"), { deleted: true });
  assert.equal(fs.readFileSync(keep, "utf8"), "<p>keep</p>");
  assert.equal(manifest.items.length, 0);
});
