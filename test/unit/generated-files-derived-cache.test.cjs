"use strict";

// haxtheweb/issues#3293: the search index and llms.txt take each page's
// derived text (search words, summary text) from contentDerivedCache instead
// of deriving it again for every page on every save. These tests hold the
// generated files to what deriving everything fresh writes:
//   1. a seeded property test: random edits to a site (page bodies, edits
//      that keep a file's size, descriptions, titles, publishing, missing
//      markdown files), then after every edit lunrSearchIndex.json and
//      llms.txt as written with a warm cache must be byte-identical to a
//      rebuild with an empty cache, and the search index to a verbatim copy
//      of the code before the cache (read and clean every page in turn)
//   2. the cache itself: one derivation per distinct content and kind, and
//      its size bound
// Fuzz convention: https://github.com/haxtheweb/issues/issues/3272
// (HAX_FUZZ_SEED / HAX_FUZZ_RUNS / HAX_FUZZ_PATH).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const fc = require("fast-check");
const { fuzzConfig } = require("../_helpers/fuzz-config.cjs");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "derived-cache-"));
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const contentDerivedCache = require("../../src/lib/contentDerivedCache.js");
const canonicalFormat = require("../../src/lib/canonicalFormat.js");
const { stripAngleTags } = require("../../src/lib/linearText.js");
const {
  isItemPublished,
} = require("../../src/siteRoutes/v1/siteRouteUtils.js");

test.after(() => {
  fs.removeSync(testRoot);
});

// the search index exactly as HAXCMSSite.lunrSearchIndex built it before the
// cache: every page read and cleaned in turn
function referenceLunrSearchIndex(site, items) {
  let data = [];
  for (var key in items) {
    let item = items[key];
    if (!item || typeof item !== "object") {
      continue;
    }
    if (!isItemPublished(item)) {
      continue;
    }
    let created = Math.floor(Date.now() / 1000);
    if (item.metadata && item.metadata.created) {
      created = item.metadata.created;
    }
    let slug = String(item.location || "")
      .split("/index.html")
      .join("")
      .split("pages/")
      .join("");
    if (typeof item.slug !== "undefined" && item.slug !== null) {
      slug = item.slug;
    }
    const entry = {
      id: String(item.id || "")
        .split("item-")
        .join("")
        .split("-")
        .join("")
        .substring(0, 29),
      title: typeof item.title !== "undefined" ? item.title : null,
      created: created,
      location: slug,
      description: stripAngleTags(
        typeof item.description === "string" ? item.description : "",
        "",
      ),
      text: "",
    };
    try {
      const resolvedLocation = site.resolvePageLocationRealPath(item.location);
      if (resolvedLocation !== false) {
        entry.text = site.cleanSearchData(
          fs.readFileSync(resolvedLocation, { encoding: "utf8", flag: "r" }),
        );
      }
    } catch {
      // a page whose file cannot be read is still found by its title
    }
    data.push(entry);
  }
  return data;
}

const WORDS = [
  "atom",
  "Brücke",
  "café",
  "cell",
  "δέλτα",
  "energy",
  "force",
  "gravity",
  "日本語",
  "lesson",
  "mass",
  "of",
  "photosynthesis",
  "Quantum",
  "rate",
  "система",
  "vector",
  "42",
];

const PAGES = 8;

function pageBody(words) {
  return (
    "<h2>" +
    words.slice(0, 2).join(" ") +
    "</h2><p>" +
    words.join(" ") +
    ".</p><ul><li>" +
    words.slice(-3).join(", ") +
    "</li></ul>"
  );
}

async function buildSite(name) {
  const items = [];
  for (let i = 0; i < PAGES; i++) {
    items.push({
      id: "item-derived-" + i,
      parent: i % 3 === 2 ? "item-derived-" + (i - 1) : null,
      title: "Page " + i,
      slug: "page-" + i,
      indent: i % 3 === 2 ? 1 : 0,
      order: i,
      contents: pageBody(WORDS.slice(i, i + 6)),
    });
  }
  const site = await HAXCMS.createSite(name, null, null, {
    structure: "import",
    items: items,
  });
  assert.ok(site, "site is created");
  return site;
}

function readGenerated(site) {
  return {
    lunr: fs.readFileSync(
      path.join(site.siteDirectory, "lunrSearchIndex.json"),
      "utf8",
    ),
    llms: fs.readFileSync(path.join(site.siteDirectory, "llms.txt"), "utf8"),
  };
}

const edit = fc.record({
  page: fc.nat(PAGES - 1),
  kind: fc.constantFrom(
    "body",
    "sameSizeBody",
    "description",
    "sentenceDescription",
    "title",
    "unpublish",
    "publish",
    "dropMarkdown",
    "sameContentAsOtherPage",
  ),
  words: fc.array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 12 }),
});

async function applyEdit(site, e) {
  const item = site.manifest.items[e.page];
  const file = site.resolvePageLocationRealPath(item.location);
  switch (e.kind) {
    case "body":
      fs.writeFileSync(file, pageBody(e.words));
      break;
    case "sameSizeBody": {
      // same length, different words: a cache keyed on size or time would
      // hand back the old words
      const before = fs.readFileSync(file, "utf8");
      const swapped = before.replace(/[a-z]/g, (c) =>
        c === "z" ? "a" : String.fromCharCode(c.charCodeAt(0) + 1),
      );
      fs.writeFileSync(file, swapped);
      break;
    }
    case "description":
      item.description = e.words.join(" ");
      break;
    case "sentenceDescription":
      item.description = e.words.join(" ") + ".";
      break;
    case "title":
      item.title = e.words.slice(0, 3).join(" ");
      break;
    case "unpublish":
      item.metadata.published = false;
      break;
    case "publish":
      item.metadata.published = true;
      break;
    case "dropMarkdown": {
      const md = path.join(
        site.siteDirectory,
        site.getPageAlternateLocation(item.location, "md"),
      );
      fs.removeSync(md);
      break;
    }
    case "sameContentAsOtherPage": {
      const other = site.manifest.items[(e.page + 1) % PAGES];
      fs.copyFileSync(site.resolvePageLocationRealPath(other.location), file);
      break;
    }
  }
}

test("generated files match a fresh derivation after any edits", async (t) => {
  t.mock.method(Date, "now", () => 1760000000000);
  const name = "derived-property";
  const site = await buildSite(name);
  const snapshot = path.join(testRoot, "snapshot-" + name);
  fs.copySync(site.siteDirectory, snapshot);
  const manifest = JSON.stringify(site.manifest.items);
  await fc.assert(
    fc.asyncProperty(
      fc.array(edit, { minLength: 1, maxLength: 6 }),
      async (edits) => {
        // every run starts from the same site, so a failure replays
        fs.removeSync(site.siteDirectory);
        fs.copySync(snapshot, site.siteDirectory);
        site.manifest.items = JSON.parse(manifest);
        for (const e of edits) {
          await applyEdit(site, e);
          // warm: whatever earlier rebuilds left in the cache
          await site.updateAlternateFormats();
          const warm = readGenerated(site);
          assert.equal(
            warm.lunr,
            canonicalFormat.json(
              referenceLunrSearchIndex(site, site.manifest.items),
            ),
            "search index matches reading and cleaning every page",
          );
          // cold: nothing derived yet
          contentDerivedCache.clear();
          await site.updateAlternateFormats();
          const cold = readGenerated(site);
          assert.equal(warm.lunr, cold.lunr, "search index");
          assert.equal(warm.llms, cold.llms, "llms.txt");
        }
      },
    ),
    fuzzConfig({ defaultSeed: 3293, defaultRuns: 40 }),
  );
});

test("each distinct content is derived once per kind", () => {
  contentDerivedCache.clear();
  let calls = 0;
  const compute = (content) => {
    calls++;
    return content.toUpperCase();
  };
  assert.equal(contentDerivedCache.derive("search", "abc", compute), "ABC");
  assert.equal(contentDerivedCache.derive("search", "abc", compute), "ABC");
  assert.equal(calls, 1);
  // another kind of value from the same content is its own entry
  contentDerivedCache.derive("llms-md", "abc", compute);
  assert.equal(calls, 2);
  // a one-letter change is a different content
  assert.equal(contentDerivedCache.derive("search", "abd", compute), "ABD");
  assert.equal(calls, 3);
});

test("only strings are kept", () => {
  contentDerivedCache.clear();
  let calls = 0;
  const compute = () => {
    calls++;
    return null;
  };
  contentDerivedCache.derive("search", "x", compute);
  contentDerivedCache.derive("search", "x", compute);
  assert.equal(calls, 2);
  assert.equal(contentDerivedCache.stats().entries, 0);
});

test("the cache stays within its budget, dropping the least recently used", () => {
  contentDerivedCache.clear();
  const big = "x".repeat(Math.floor(contentDerivedCache.BUDGET_CHARS / 3));
  const keep = (n) => () => big + n;
  contentDerivedCache.derive("search", "a", keep("a"));
  contentDerivedCache.derive("search", "b", keep("b"));
  // a is used again, so b is now the oldest
  contentDerivedCache.derive("search", "a", keep("a"));
  contentDerivedCache.derive("search", "c", keep("c"));
  assert.ok(
    contentDerivedCache.stats().chars <= contentDerivedCache.BUDGET_CHARS,
  );
  let recomputed = [];
  const track = (n) => () => {
    recomputed.push(n);
    return big + n;
  };
  contentDerivedCache.derive("search", "a", track("a"));
  assert.deepEqual(recomputed, [], "a was kept");
  contentDerivedCache.derive("search", "b", track("b"));
  assert.deepEqual(recomputed, ["b"], "b was dropped");
  contentDerivedCache.clear();
});
