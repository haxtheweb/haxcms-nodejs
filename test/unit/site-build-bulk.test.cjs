"use strict";

// haxtheweb/issues#3293: a site created from an import, a skeleton or a
// course outline adds its pages with addPage's bulk argument, so site.json is
// written and the generated files rebuilt once, not once per page (an N-page
// import cost O(N^2)). These tests replay the old page-by-page flow (addPage
// called without bulk) and hold the new one to the same site on disk, and
// check that a failure part-way keeps the pages added before it.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "site-build-bulk-"));
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS, HAXCMSSite } = require("../../src/lib/HAXCMS.js");

test.after(() => {
  fs.removeSync(testRoot);
});

const GENERATED = [
  "rss.xml",
  "atom.xml",
  "sitemap.xml",
  "llms.txt",
  "lunrSearchIndex.json",
];

function importBuild(count) {
  const items = [];
  for (let i = 0; i < count; i++) {
    items.push({
      id: "item-bulk-" + i,
      parent: i > 0 && i % 4 === 0 ? "item-bulk-" + (i - 1) : null,
      title: "Imported page " + i,
      slug: i === 3 ? "imported-page-2" : "imported-page-" + i,
      indent: i > 0 && i % 4 === 0 ? 1 : 0,
      order: i,
      contents: "<p>Body of page " + i + " about vectors and forces.</p>",
    });
  }
  return { structure: "import", items: items };
}

function onDisk(siteName) {
  const dir = path.join(testRoot, "_sites", siteName);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(dir, "site.json"), "utf8"),
  );
  // the site's own name and the ids generated for pages that came without
  // one differ between two sites; compare without them
  const generatedIds = manifest.items
    .map((item) => item.id)
    .filter((id) => id.indexOf("item-bulk-") !== 0);
  const neutral = (text) => {
    let out = text.split(siteName).join("SITE");
    generatedIds.forEach((id, index) => {
      out = out.split(id).join("GENERATED-" + index);
      // the search index keeps a shortened id
      const short = id
        .split("item-")
        .join("")
        .split("-")
        .join("")
        .substring(0, 29);
      out = out.split(short).join("GENERATED-" + index);
    });
    return out;
  };
  const out = {
    items: neutral(JSON.stringify(manifest.items)),
    pages: {},
  };
  GENERATED.forEach((file) => {
    const p = path.join(dir, file);
    out[file] = fs.existsSync(p) ? neutral(fs.readFileSync(p, "utf8")) : null;
  });
  for (const item of manifest.items) {
    const folder = path.join(dir, path.dirname(item.location));
    for (const file of fs.readdirSync(folder).sort()) {
      out.pages[neutral(item.id) + "/" + file] = neutral(
        fs.readFileSync(path.join(folder, file), "utf8"),
      );
    }
  }
  return out;
}

// pre-#3293: every page wrote site.json and rebuilt the generated files
function replayPerPage(t) {
  const addPage = HAXCMSSite.prototype.addPage;
  t.mock.method(HAXCMSSite.prototype, "addPage", function (...args) {
    args[9] = null;
    return addPage.apply(this, args);
  });
}

for (const [label, build] of [
  ["an import", () => importBuild(9)],
  [
    "a docx course import",
    () => ({
      structure: "course",
      type: "docx import",
      items: importBuild(5).items,
    }),
  ],
  ["a 6 week course", () => ({ structure: "course", type: "6w" })],
]) {
  test(label + " builds the same site as adding page by page", async (t) => {
    t.mock.method(Date, "now", () => 1760000000000);
    let rebuilds = 0;
    const rebuild = HAXCMSSite.prototype.updateAlternateFormats;
    t.mock.method(
      HAXCMSSite.prototype,
      "updateAlternateFormats",
      function (...args) {
        rebuilds++;
        return rebuild.apply(this, args);
      },
    );
    const bulkName = "bulk-" + label.replace(/\W+/g, "-");
    assert.ok(await HAXCMS.createSite(bulkName, null, null, build()));
    const bulkRebuilds = rebuilds;

    replayPerPage(t);
    rebuilds = 0;
    const legacyName = "legacy-" + label.replace(/\W+/g, "-");
    assert.ok(await HAXCMS.createSite(legacyName, null, null, build()));
    const legacyRebuilds = rebuilds;

    const bulk = onDisk(bulkName);
    const legacy = onDisk(legacyName);
    assert.equal(bulk.items, legacy.items, "site.json items");
    GENERATED.forEach((file) => {
      assert.equal(bulk[file], legacy[file], file);
    });
    assert.deepEqual(bulk.pages, legacy.pages, "page folders");
    assert.ok(
      bulkRebuilds < legacyRebuilds,
      "fewer rebuilds: " + bulkRebuilds + " < " + legacyRebuilds,
    );
  });
}

test("an import's rebuilds do not grow with its page count", async (t) => {
  let rebuilds = 0;
  const rebuild = HAXCMSSite.prototype.updateAlternateFormats;
  t.mock.method(
    HAXCMSSite.prototype,
    "updateAlternateFormats",
    function (...args) {
      rebuilds++;
      return rebuild.apply(this, args);
    },
  );
  const counts = {};
  for (const size of [3, 15]) {
    rebuilds = 0;
    assert.ok(
      await HAXCMS.createSite(
        "bulk-count-" + size,
        null,
        null,
        importBuild(size),
      ),
    );
    counts[size] = rebuilds;
  }
  assert.equal(counts[15], counts[3]);
});

test("a page that fails part way keeps the pages added before it", async (t) => {
  const name = "bulk-fail";
  // a site to add to: created empty, then pages added from a schema
  assert.ok(await HAXCMS.createSite(name));
  const loaded = await HAXCMS.loadSite(name);
  const before = loaded.manifest.items.length;
  const addPage = HAXCMSSite.prototype.addPage;
  let calls = 0;
  t.mock.method(loaded, "addPage", function (...args) {
    calls++;
    if (calls === 3) {
      throw new Error("disk failure");
    }
    return addPage.apply(this, args);
  });
  const schema = importBuild(5).items.map((item) => ({
    ...item,
    template: "html",
  }));
  await assert.rejects(loaded.addPagesFromSchema(schema), /disk failure/);
  const saved = JSON.parse(
    fs.readFileSync(path.join(loaded.siteDirectory, "site.json"), "utf8"),
  );
  assert.equal(saved.items.length, before + 2, "the two pages before it");
  assert.deepEqual(
    saved.items.slice(-2).map((i) => i.id),
    ["item-bulk-0", "item-bulk-1"],
  );
});

// haxtheweb/issues#3540: a Kit's pages start with their descriptions, kept as
// plain text (same in haxcms-php)
test("a starting page keeps its description, as plain text", async () => {
  const name = "bulk-description";
  assert.ok(await HAXCMS.createSite(name));
  const loaded = await HAXCMS.loadSite(name);
  await loaded.addPagesFromSchema([
    {
      id: "item-described",
      parent: null,
      title: "Described",
      slug: "described",
      indent: 0,
      order: 9,
      contents: "<p>Body</p>",
      template: "html",
      description: "  A <b>short</b>\n summary  ",
    },
  ]);
  const saved = JSON.parse(
    fs.readFileSync(path.join(loaded.siteDirectory, "site.json"), "utf8"),
  );
  const page = saved.items.find((i) => i.id === "item-described");
  assert.equal(page.description, "A short summary");
});

// haxtheweb/issues#3293: with autoPush on, the branch checkout stays inside
// the save and the push to the remote runs once the site write lock is free
test("an auto-push runs after the site write lock is released", async (t) => {
  const GitPlus = require("../../src/lib/GitPlus.js");
  const { withSiteWriteLock } = require("../../src/lib/siteWriteLock.js");
  assert.ok(await HAXCMS.createSite("bulk-autopush"));
  const site = await HAXCMS.loadSite("bulk-autopush");
  site.manifest.metadata.site.git = { autoPush: true, branch: "main" };
  const log = [];
  t.mock.method(GitPlus.prototype, "checkout", async () => {
    log.push("checkout");
  });
  t.mock.method(GitPlus.prototype, "push", async () => {
    log.push("push");
  });
  const change = (n) =>
    fs.writeFileSync(path.join(site.siteDirectory, "change.txt"), String(n));
  await withSiteWriteLock("bulk-autopush", async () => {
    change(1);
    await site.gitCommit("Page details updated: test");
    log.push("save answered");
  });
  assert.deepEqual(log, ["checkout", "save answered", "push"]);
  // outside a locked request (the CLI) it pushes before gitCommit returns
  log.length = 0;
  change(2);
  await site.gitCommit("Page details updated: again");
  assert.deepEqual(log, ["checkout", "push"]);
});
