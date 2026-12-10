"use strict";

// haxtheweb/issues#3293: saveOutline looks pages up by id and checks slug
// uniqueness from an OutlineIndex instead of scanning the whole outline. The
// index must never change what is saved. Each case replays one seeded, messy
// outline edit twice from the same starting site, once with the index and
// once with HAXCMS_OUTLINE_INDEX=off (every lookup a scan), and requires
// site.json, every generated file and the response to come out byte for
// byte the same.
//
// The edits aim at slugs: many pages share a title, renames land on titles
// other pages already use, pages move between parents, new pages (some
// under new pages) take taken titles, some pages carry custom slugs that
// collide, pathauto is on or off, and some pages are deleted. Under node
// --test the index also runs in check mode (HAXCMS_OUTLINE_INDEX_CHECK):
// every answer it gives is compared with the scan's, and a difference
// throws.
//
// HAX_FUZZ_SEED (integer or "random") and HAX_FUZZ_RUNS widen the hunt.
//
// CommonJS, node:test + node:assert/strict.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "outline-index-eq-"));
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const saveOutline = require("../../src/siteRoutes/v1/routes/saveOutline.js");
const { OutlineIndex } = require("../../src/lib/outlineIndex.js");

test.after(() => {
  fs.removeSync(testRoot);
});

const GENERATED = [
  "site.json",
  "rss.xml",
  "atom.xml",
  "sitemap.xml",
  "llms.txt",
  "lunrSearchIndex.json",
];

const BASE_SEED =
  process.env.HAX_FUZZ_SEED === "random"
    ? Math.floor(Math.random() * 1e9)
    : parseInt(process.env.HAX_FUZZ_SEED || "3293", 10);
const RUNS = parseInt(process.env.HAX_FUZZ_RUNS || "8", 10);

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
  };
}

function makeReq(siteName, items) {
  return {
    headers: { "x-haxcms-site-token": "token" },
    haxcmsSiteApiAuth: {
      authenticated: true,
      securityLevel: "authenticated-site",
      userName: "tester",
      siteName: siteName,
    },
    body: { site: { name: siteName }, items: items },
  };
}

function prng(seed) {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

function siteDir(siteName) {
  return path.join(testRoot, "_sites", siteName);
}

function useTempConfigDirectory(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "outline-index-cfg-"));
  const originalConfigDirectory = HAXCMS.configDirectory;
  HAXCMS.configDirectory = tmpDir;
  t.after(() => {
    HAXCMS.configDirectory = originalConfigDirectory;
    fs.removeSync(tmpDir);
  });
}

function mockAuth(t) {
  t.mock.method(HAXCMS, "validateRequestToken", () => true);
  t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
}

// a few titles shared by many pages, so slugs collide everywhere
const TITLES = ["Intro", "Lesson", "Quiz", "Intro 2", "Lesson-1", "x", "Wrap"];

function pick(random, list) {
  return list[Math.floor(random() * list.length)];
}

async function buildSite(t, siteName, count, random) {
  assert.ok(await HAXCMS.createSite(siteName), "site is created");
  const items = [];
  for (let i = 0; i < count; i++) {
    let parent = null;
    let indent = 0;
    if (i > 0 && random() < 0.6) {
      const candidate = pick(random, items);
      if (candidate.indent < 4) {
        parent = candidate.id;
        indent = candidate.indent + 1;
      }
    }
    items.push({
      id: "init-" + i,
      title: pick(random, TITLES),
      parent: parent,
      indent: indent,
      order: items.filter((x) => x.parent === parent).length,
      metadata: {},
      contents: "<p>Page " + i + " body</p>",
      new: true,
    });
  }
  const res = stubRes();
  await saveOutline(makeReq(siteName, items), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
}

async function setPathauto(siteName, on) {
  const site = await HAXCMS.loadSite(siteName);
  site.manifest.metadata.site.settings =
    site.manifest.metadata.site.settings || {};
  site.manifest.metadata.site.settings.pathauto = on;
  await site.manifest.save(false);
}

// the outline designer's request for a messy, slug-heavy edit
function slugHeavyRequest(site, random, pathautoOn) {
  const items = site.manifest.items.map((i) => ({
    id: i.id,
    title: i.title,
    parent: i.parent,
    indent: i.indent,
    order: i.order,
    slug: i.slug,
    metadata: {},
  }));
  const byId = {};
  items.forEach((i) => {
    byId[i.id] = i;
  });
  const isDescendant = (ancestor, id) => {
    let current = byId[id];
    const seen = new Set();
    while (current && current.parent && !seen.has(current.id)) {
      seen.add(current.id);
      if (current.parent === ancestor) {
        return true;
      }
      current = byId[current.parent];
    }
    return false;
  };
  items.forEach((i) => {
    if (random() < 0.35) {
      i.title = pick(random, TITLES);
    }
    if (random() < 0.2) {
      const target = pick(random, items);
      if (target.id !== i.id && !isDescendant(i.id, target.id)) {
        i.parent = random() < 0.3 ? null : target.id;
      }
    }
    if (random() < 0.15) {
      // custom slugs that collide with each other and with generated ones
      i.slug = pick(random, ["intro", "lesson", "quiz-1", "custom", "x"]);
      if (pathautoOn) {
        i.metadata.overridePathauto = true;
      }
    }
    if (random() < 0.08) {
      i.delete = true;
    }
  });
  const added = [];
  for (let k = 0; k < 8; k++) {
    let parent = null;
    if (k % 3 === 2 && added.length) {
      parent = added[added.length - 1].id;
    } else if (random() < 0.5) {
      parent = pick(random, items).id;
    }
    added.push({
      id: "client-new-" + k,
      title: pick(random, TITLES),
      parent: parent,
      indent: 0,
      order: 0,
      metadata: {},
      contents: k % 2 ? "<p>new " + k + "</p>" : "",
      new: true,
    });
  }
  const all = items.concat(added);
  const allById = {};
  all.forEach((i) => {
    allById[i.id] = i;
  });
  // outlines past the menu depth cap are refused (400): a page that would
  // sit too deep moves to the top level instead
  const depthOf = (i) => {
    let depth = 0;
    let current = i;
    const seen = new Set();
    while (current.parent && allById[current.parent] && !seen.has(current.id)) {
      seen.add(current.id);
      depth++;
      current = allById[current.parent];
    }
    return depth;
  };
  all.forEach((i) => {
    if (depthOf(i) > 6) {
      i.parent = null;
    }
  });
  all.forEach((i) => {
    i.indent = depthOf(i);
  });
  const groups = {};
  all.forEach((i) => {
    const key = i.parent || "ROOT";
    (groups[key] = groups[key] || []).push(i);
  });
  Object.keys(groups).forEach((key) => {
    groups[key].sort(() => random() - 0.5);
    groups[key].forEach((i, k) => {
      i.order = k;
    });
  });
  // sometimes tree order (as the designer sends it), sometimes children
  // before their parents, so the re-slug pass after the loop runs too
  const sent = [];
  const walk = (parent) =>
    all
      .filter((i) => (i.parent || null) === parent)
      .sort((a, b) => a.order - b.order)
      .forEach((i) => {
        sent.push(i);
        walk(i.id);
      });
  walk(null);
  if (random() < 0.4) {
    sent.reverse();
  }
  return sent;
}

// generated files with every page id replaced by its position in site.json,
// so new pages (fresh server ids on each replay) compare equal
function snapshot(siteName, body) {
  const dir = siteDir(siteName);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(dir, "site.json"), "utf8"),
  );
  const replacements = [];
  manifest.items.forEach((item, k) => {
    replacements.push([item.id, "ID{" + k + "}"]);
    replacements.push([
      item.id.split("item-").join("").split("-").join("").substring(0, 29),
      "LUNR{" + k + "}",
    ]);
  });
  replacements.sort((a, b) => b[0].length - a[0].length);
  const swap = (text) => {
    replacements.forEach((pair) => {
      text = text.split(pair[0]).join(pair[1]);
    });
    return text;
  };
  const out = {};
  GENERATED.forEach((file) => {
    const p = path.join(dir, file);
    out[file] = fs.existsSync(p) ? swap(fs.readFileSync(p, "utf8")) : null;
  });
  // the response's pages; trash entry ids are fresh on every run, so only
  // which pages were trashed and which client ids were mapped compare
  const data = (body && body.data) || {};
  out.response = swap(
    JSON.stringify({
      status: body && body.status,
      items: data.items,
      mapped: Object.keys(data.idMap || {}).sort(),
      trashed: Object.keys(data.trashed || {}).sort(),
    }),
  );
  return out;
}

async function replay(t, siteName, items, indexOn) {
  const previous = process.env.HAXCMS_OUTLINE_INDEX;
  process.env.HAXCMS_OUTLINE_INDEX = indexOn ? "on" : "off";
  try {
    const res = stubRes();
    await saveOutline(makeReq(siteName, items), res);
    return res;
  } finally {
    if (previous === undefined) {
      delete process.env.HAXCMS_OUTLINE_INDEX;
    } else {
      process.env.HAXCMS_OUTLINE_INDEX = previous;
    }
  }
}

test("check mode is on under node --test", () => {
  assert.equal(OutlineIndex.checking(), true);
});

for (let run = 0; run < RUNS; run++) {
  const seed = BASE_SEED + run;
  test(
    "saveOutline with and without the index writes the same site (seed " +
      seed +
      ")",
    async (t) => {
      useTempConfigDirectory(t);
      mockAuth(t);
      t.mock.method(Date, "now", () => 1760000000000);
      const random = prng(seed);
      const siteName = "eq-" + seed;
      const pathautoOn = run % 2 === 0;
      await buildSite(t, siteName, 40 + Math.floor(random() * 40), random);
      await setPathauto(siteName, pathautoOn);
      const before = path.join(testRoot, "before-" + seed);
      fs.copySync(siteDir(siteName), before);
      const items = slugHeavyRequest(
        await HAXCMS.loadSite(siteName),
        random,
        pathautoOn,
      );

      const withIndex = await replay(
        t,
        siteName,
        JSON.parse(JSON.stringify(items)),
        true,
      );
      const indexed = snapshot(siteName, withIndex.body);

      fs.removeSync(siteDir(siteName));
      fs.copySync(before, siteDir(siteName));
      const scanned = await replay(
        t,
        siteName,
        JSON.parse(JSON.stringify(items)),
        false,
      );
      const plain = snapshot(siteName, scanned.body);

      assert.equal(
        withIndex.statusCode,
        scanned.statusCode,
        "replay: HAX_FUZZ_SEED=" + seed + " HAX_FUZZ_RUNS=1",
      );
      assert.equal(
        withIndex.statusCode,
        200,
        JSON.stringify(withIndex.body && withIndex.body.data),
      );
      Object.keys(plain).forEach((file) => {
        assert.equal(
          indexed[file],
          plain[file],
          file + " differs; replay: HAX_FUZZ_SEED=" + seed + " HAX_FUZZ_RUNS=1",
        );
      });
      // the edit collided: some saved slug got a number
      const slugs = JSON.parse(indexed["site.json"]).items.map((i) => i.slug);
      assert.ok(
        slugs.some((s) => /-\d+$/.test(s)),
        "the edit produced numbered slugs",
      );
    },
  );
}
