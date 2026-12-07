"use strict";

// Archived sites for the workbench (haxtheweb/issues#3455):
// GET archived-sites, POST archived-sites/{archivedName}/restore and
// POST archived-sites/{archivedName}/download
// (src/systemRoutes/v1/routes/archivedSites.js). Downloads leave the archive
// where it is. Restores go back under the
// site's own name, never overwrite a live site, and a crafted name cannot
// move anything outside the archive. Mirrors haxcms-php
// tests/Unit/ArchivedSitesTest.php.
//
// Constraints honored: CommonJS (.cjs), require(), NO optional chaining,
// node:test + node:assert/strict.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const pageCheckStatus = require("../../src/lib/pageCheckStatus.js");
const {
  listArchivedSites,
  restoreArchivedSite,
  downloadArchivedSite,
} = require("../../src/systemRoutes/v1/routes/archivedSites.js");

function stubRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      return this;
    },
    send(obj) {
      this.body = obj;
      return this;
    },
  };
}

function useRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-archived-"));
  fs.mkdirSync(path.join(root, "_config"));
  const prev = {
    root: HAXCMS.HAXCMS_ROOT,
    sites: HAXCMS.sitesDirectory,
    archived: HAXCMS.archivedDirectory,
    published: HAXCMS.publishedDirectory,
    config: HAXCMS.configDirectory,
  };
  HAXCMS.HAXCMS_ROOT = root + "/";
  HAXCMS.sitesDirectory = "_sites";
  HAXCMS.archivedDirectory = "_archived";
  HAXCMS.publishedDirectory = "_published";
  HAXCMS.configDirectory = path.join(root, "_config");
  t.after(() => {
    HAXCMS.HAXCMS_ROOT = prev.root;
    HAXCMS.sitesDirectory = prev.sites;
    HAXCMS.archivedDirectory = prev.archived;
    HAXCMS.publishedDirectory = prev.published;
    HAXCMS.configDirectory = prev.config;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function writeSite(dir, name, id) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "site.json"),
    JSON.stringify({
      id: id,
      title: name,
      metadata: { site: { name: name } },
      items: [{ id: "item-1" }],
    }),
  );
}

describe("archived sites", () => {
  test("lists archived sites with their folder name and status", async (t) => {
    const root = useRoot(t);
    writeSite(path.join(root, "_archived", "old-1"), "old", "uuid-old");
    fs.mkdirSync(path.join(root, "_archived", "not-a-site"));
    pageCheckStatus.writeReport(
      HAXCMS.configDirectory,
      "uuid-old",
      { source: "save", pages: { "item-1": { fix: 1, check: 0 } } },
      7,
    );
    const res = stubRes();
    await listArchivedSites({ body: {}, query: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.items.length, 1);
    const site = res.body.data.items[0];
    assert.equal(site.archivedName, "old-1");
    assert.equal(site.metadata.site.status.archived, true);
    assert.equal(site.metadata.site.status.pageCheck.state, "fix");
    assert.equal(site.items, undefined);
  });

  test("an empty or missing archive lists nothing", async (t) => {
    useRoot(t);
    const res = stubRes();
    await listArchivedSites({ body: {}, query: {} }, res);
    assert.deepEqual(res.body.data.items, []);
  });

  test("restores under the site's own name", async (t) => {
    const root = useRoot(t);
    writeSite(path.join(root, "_archived", "old-1"), "old", "uuid-old");
    const res = stubRes();
    await restoreArchivedSite({ params: { archivedName: "old-1" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.name, "old");
    assert.ok(fs.existsSync(path.join(root, "_sites", "old", "site.json")));
    assert.equal(fs.existsSync(path.join(root, "_archived", "old-1")), false);
  });

  test("409 and nothing moves when a live site has that name", async (t) => {
    const root = useRoot(t);
    writeSite(path.join(root, "_archived", "old"), "old", "uuid-old");
    writeSite(path.join(root, "_sites", "old"), "old", "uuid-live");
    const res = stubRes();
    await restoreArchivedSite({ params: { archivedName: "old" } }, res);
    assert.equal(res.statusCode, 409);
    assert.ok(fs.existsSync(path.join(root, "_archived", "old", "site.json")));
    assert.equal(
      JSON.parse(
        fs.readFileSync(path.join(root, "_sites", "old", "site.json"), "utf8"),
      ).id,
      "uuid-live",
    );
  });

  test("404 for a name that is not an archived site, including traversal", async (t) => {
    const root = useRoot(t);
    writeSite(path.join(root, "_sites", "live"), "live", "uuid-live");
    for (const name of ["missing", "../_sites/live", "..", "%2e%2e", ""]) {
      const res = stubRes();
      await restoreArchivedSite({ params: { archivedName: name } }, res);
      assert.equal(res.statusCode, 404, name);
    }
    assert.ok(fs.existsSync(path.join(root, "_sites", "live", "site.json")));
  });

  test("downloads an archived site as a zip and leaves it archived", async (t) => {
    const root = useRoot(t);
    writeSite(path.join(root, "_archived", "old-1"), "old", "uuid-old");
    const res = stubRes();
    await downloadArchivedSite({ params: { archivedName: "old-1" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.name, "old-1.zip");
    assert.match(res.body.data.link, /_published\/old-1-[0-9a-f]{32}\.zip$/);
    const zip = path.join(
      root,
      "_published",
      path.basename(res.body.data.link),
    );
    assert.ok(fs.statSync(zip).size > 0);
    assert.ok(
      fs.existsSync(path.join(root, "_archived", "old-1", "site.json")),
    );
    assert.equal(fs.existsSync(path.join(root, "_sites", "old")), false);
  });

  test("download answers 404 for a name that is not an archived site", async (t) => {
    const root = useRoot(t);
    writeSite(path.join(root, "_sites", "live"), "live", "uuid-live");
    for (const name of ["missing", "../_sites/live", "..", "%2e%2e", ""]) {
      const res = stubRes();
      await downloadArchivedSite({ params: { archivedName: name } }, res);
      assert.equal(res.statusCode, 404, name);
    }
    assert.equal(fs.existsSync(path.join(root, "_published")), false);
  });
});

test("archived-sites routes are dashboard-only, like the site lifecycle routes", () => {
  // Security (SEC-ROUTE): they act on whole sites, so the same
  // site-scoped-referer gate applies (haxcms-php getSystemV1AdminRoutes too)
  const {
    SystemV1AdminRoutes,
    SystemV1OpenRoutes,
  } = require("../../src/lib/SystemRoutesMap.js");
  for (const route of [
    "archived-sites",
    "archived-sites/:archivedName/restore",
    "archived-sites/:archivedName/download",
  ]) {
    assert.ok(SystemV1AdminRoutes.includes(route), route);
    assert.ok(!SystemV1OpenRoutes.includes(route), route);
  }
});
