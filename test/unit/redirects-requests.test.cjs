"use strict";

// Answers for old page addresses (haxtheweb/issues#3580): the Location of a
// request, and what a save of site.json records. haxcms-php runs the same
// fixture in tests/Unit/RedirectsRequestsTest.php.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const JSONOutlineSchema = require("../../src/lib/JSONOutlineSchema.js");
const siteRedirects = require("../../src/lib/siteRedirects.js");

const fixture = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "../fixtures/redirect-requests.json"),
    "utf8",
  ),
);

for (const c of fixture.requests) {
  test("request: " + c.title, () => {
    const location = siteRedirects.locationFor(
      fixture.items,
      fixture.redirects,
      c.path,
      c.query,
    );
    assert.equal(location, c.location);
    if (location === null || location.startsWith("https:")) {
      return;
    }
    // the same page wherever the site is served from
    const inside = location.replace(/^(\.\.?\/)+/, "");
    for (const root of ["https://a.edu/", "https://a.edu/sites/x/"]) {
      assert.equal(
        new URL(location, root + c.path.slice(1)).href,
        new URL(root + inside).href,
      );
    }
  });
}

function page(id, slug, metadata = {}) {
  return {
    id,
    slug,
    title: id,
    location: "pages/" + id + "/index.html",
    order: 0,
    parent: null,
    indent: 0,
    description: "",
    metadata,
  };
}

async function siteWith(t, items) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-moves-"));
  t.after(() => fs.removeSync(dir));
  fs.writeFileSync(
    path.join(dir, "site.json"),
    JSON.stringify({ id: "s", title: "S", metadata: {}, items }),
  );
  const site = { name: "s", siteDirectory: dir, manifest: null };
  site.manifest = new JSONOutlineSchema();
  site.manifest.onPagesMoved((before, after) =>
    siteRedirects.remember(site, before, after),
  );
  await site.manifest.load(path.join(dir, "site.json"));
  return site;
}

const file = (site) =>
  path.join(site.siteDirectory, "_config/settings/redirects.json");

test("a save that moves a page keeps its old address", async (t) => {
  const site = await siteWith(t, [page("a", "one"), page("b", "two")]);
  site.manifest.items[0].slug = "uno";
  await site.manifest.save(false);
  assert.deepEqual(siteRedirects.redirectsOf(site), [
    { from: "one", item: "a", source: "auto" },
  ]);
  // moved again by the same outline: both old addresses lead to the page
  site.manifest.items[0].slug = "eins";
  await site.manifest.save(false);
  assert.deepEqual(
    siteRedirects.redirectsOf(site).map((r) => r.from),
    ["one", "uno"],
  );
  // and nothing of it is in site.json
  assert.doesNotMatch(
    fs.readFileSync(path.join(site.siteDirectory, "site.json"), "utf8"),
    /listener|pages"|redirects|"one"/,
  );
});

test("a save that moves nothing, a new page, a deleted page and an unpublished page make no file", async (t) => {
  const site = await siteWith(t, [
    page("a", "one"),
    page("b", "two"),
    page("c", "draft", { published: false }),
  ]);
  await site.manifest.save(false);
  site.manifest.items.push(page("n", "brand-new"));
  await site.manifest.save(false);
  site.manifest.items = site.manifest.items.filter((i) => i.id !== "b");
  await site.manifest.save(false);
  site.manifest.items.find((i) => i.id === "c").slug = "draft-two";
  await site.manifest.save(false);
  assert.equal(fs.existsSync(file(site)), false);
});

for (const setting of [true, "true"]) {
  test(`a private site (${typeof setting}) records nothing until it is public`, async (t) => {
    const site = await siteWith(t, [page("a", "one")]);
    const move = async (slug) => {
      site.manifest.items[0].slug = slug;
      await site.manifest.save(false);
      return siteRedirects.redirectsOf(site).map((r) => r.from);
    };
    site.manifest.metadata.site = { settings: { private: setting } };
    assert.deepEqual(await move("two"), []);
    assert.equal(fs.existsSync(file(site)), false);
    // public: from here on, and nothing from before
    site.manifest.metadata.site.settings.private = false;
    assert.deepEqual(await move("three"), ["two"]);
    // private again: what is kept stays, nothing is added
    site.manifest.metadata.site.settings.private = setting;
    assert.deepEqual(await move("four"), ["two"]);
  });
}

test("site.json that could not be written records nothing", async (t) => {
  const site = await siteWith(t, [page("a", "one")]);
  const write = JSONOutlineSchema.writeFileAtomic;
  JSONOutlineSchema.writeFileAtomic = () => {
    throw new Error("disk full");
  };
  t.after(() => {
    JSONOutlineSchema.writeFileAtomic = write;
  });
  site.manifest.items[0].slug = "uno";
  await assert.rejects(site.manifest.save(false), /disk full/);
  JSONOutlineSchema.writeFileAtomic = write;
  assert.equal(fs.existsSync(file(site)), false);
  // the move is still known, so the save that works records it
  await site.manifest.save(false);
  assert.equal(siteRedirects.redirectsOf(site).length, 1);
});

test("a redirect that cannot be kept never fails the save", async (t) => {
  const site = await siteWith(t, [page("a", "one")]);
  // a file where the folder should be
  fs.ensureDirSync(path.join(site.siteDirectory, "_config"));
  fs.writeFileSync(path.join(site.siteDirectory, "_config/settings"), "");
  site.manifest.items[0].slug = "uno";
  await site.manifest.save(false);
  assert.equal(
    fs.readJsonSync(path.join(site.siteDirectory, "site.json")).items[0].slug,
    "uno",
  );
});

test("an outline read again for the same site reports its moves too", async (t) => {
  const site = await siteWith(t, [page("a", "one")]);
  const again = new JSONOutlineSchema();
  again.reportMovesLike(site.manifest);
  await again.load(path.join(site.siteDirectory, "site.json"));
  again.items[0].slug = "uno";
  await again.save(false);
  assert.equal(siteRedirects.redirectsOf(site).length, 1);
});

test("a site with recording off records no move, and keeps what it has", async (t) => {
  const site = await siteWith(t, [page("a", "one")]);
  site.manifest.items[0].slug = "uno";
  await site.manifest.save(false);
  site.manifest.metadata.site = { settings: { recordRedirects: false } };
  site.manifest.items[0].slug = "eins";
  await site.manifest.save(false);
  assert.deepEqual(
    siteRedirects.redirectsOf(site).map((r) => r.from),
    ["one"],
  );
  // on again: only moves from now on
  site.manifest.metadata.site.settings.recordRedirects = true;
  site.manifest.items[0].slug = "un";
  await site.manifest.save(false);
  assert.deepEqual(
    siteRedirects.redirectsOf(site).map((r) => r.from),
    ["one", "eins"],
  );
});
