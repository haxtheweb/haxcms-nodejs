"use strict";
// The Audio tour skeleton starts a phone-first audio app on pocket-theme:
// tours (pages with stops under them), one recording per stop, and the
// theme's site playlist. Its recordings and images come in through
// build.files, so a new site stores them in its own files/audio-tour folder.
// These checks keep every file a page points at in build.files and show each
// entry lands where the pages expect it. Same skeleton file in haxcms-php
// (AudioTourSkeletonTest).
//
// pocket-theme reaches this repo's coreConfig/themes.json with the release
// build that syncs themes from webcomponents, so it is not asserted here.
//
// Constraints honored: CommonJS (.cjs), require(), NO optional chaining,
// node:test + node:assert/strict.

const { test, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs-extra");
const os = require("os");
const sharp = require("sharp");

const safeFetchMod = require("../../src/lib/safeFetch.js");
const { HAXCMS, HAXCMSSite } = require("../../src/lib/HAXCMS.js");
const createSite = require("../../src/systemRoutes/v1/routes/createSite.js");

const coreConfig = path.join(__dirname, "..", "..", "src", "coreConfig");
const skeleton = require(path.join(coreConfig, "skeletons", "audio-tour.json"));
const items = skeleton.build.items;
const files = skeleton.build.files;
const children = (id) => items.filter((item) => item.parent === id);

// every files/ path a page uses: audio sources in content, page images
function referencedFiles() {
  const refs = new Set();
  for (const item of items) {
    const re = /files\/audio-tour\/[a-z0-9.-]+/g;
    let m;
    while ((m = re.exec(item.content)) !== null) {
      refs.add(m[0]);
    }
    if (item.metadata && item.metadata.image) {
      refs.add(item.metadata.image);
    }
  }
  return refs;
}

describe("Audio tour skeleton", () => {
  test("is a core App skeleton on pocket-theme", () => {
    assert.equal(skeleton.meta.name, "audio-tour");
    assert.equal(skeleton.meta.type, "skeleton");
    assert.equal(skeleton.meta.useCaseTitle, "Audio tour");
    assert.deepEqual(skeleton.meta.category, ["App"]);
    assert.equal(skeleton.site.theme, "pocket-theme");
    assert.equal(skeleton.build.structure, "from-skeleton");
  });

  test("has a home page, a tours section and tours made of stops", () => {
    const top = children(null).map((item) => item.slug);
    assert.deepEqual(top, ["welcome", "tours", "about"]);
    const tours = children(children(null)[1].id);
    assert.ok(tours.length >= 2, "at least two tours");
    for (const tour of tours) {
      const stops = children(tour.id);
      assert.ok(stops.length >= 2, tour.slug + " has stops");
      for (const stop of stops) {
        const players = stop.content.match(
          /<audio-player [^>]*source="files\/audio-tour\/[a-z0-9-]+\.mp3"/g,
        );
        assert.equal(
          players ? players.length : 0,
          1,
          stop.slug + " has one recording",
        );
        assert.ok(
          stop.content.indexOf("<a11y-collapse") !== -1,
          stop.slug + " writes its recording out",
        );
      }
    }
  });

  test("build.files holds exactly the files the pages use", () => {
    assert.deepEqual([...referencedFiles()].sort(), Object.keys(files).sort());
    for (const [name, url] of Object.entries(files)) {
      assert.match(
        url,
        /^https:\/\/webcomponents\.hax\.cloud\/elements\/pocket-theme\/demo\//,
      );
      assert.equal(path.basename(url), path.basename(name));
      assert.match(name, /\.(mp3|jpg)$/);
    }
  });
});

describe("Audio tour skeleton build.files import", () => {
  const MP3 = Buffer.from(
    "SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjYwLjE2LjEwMAAAAAAAAAAAAAAA/+M4wAAAAAAAAAAAAEluZm8AAAAPAAAABAAAAfgAkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKStra2tra2tra2tra2tra2tra2tra2tra2ttvb29vb29vb29vb29vb29vb29vb29vb29v/////////////////////////////////AAAAAExhdmM2MC4zMQAAAAAAAAAAAAAAACQDoAAAAAAAAAH4QRrVIQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+MYxAAAAANIAAAAAExBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV/+MYxDsAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV/+MYxHYAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV/+MYxLEAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV",
    "base64",
  );
  const realSafeFetch = safeFetchMod.safeFetch;
  const realConfigDirectory = HAXCMS.configDirectory;
  let tmpRoot;
  let site;
  let JPG;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hax-test-"));
    HAXCMS.configDirectory = path.join(tmpRoot, "config");
    await fs.ensureDir(path.join(HAXCMS.configDirectory, "tmp", "imports"));
    site = new HAXCMSSite();
    site.name = "audio-tour";
    site.siteDirectory = path.join(tmpRoot, "audio-tour");
    await fs.ensureDir(path.join(site.siteDirectory, "files"));
    site.manifest = {
      metadata: { site: { name: "audio-tour" } },
      items: [],
      save: async function () {
        return true;
      },
    };
    JPG = await sharp({
      create: { width: 8, height: 5, channels: 3, background: "#4a9032" },
    })
      .jpeg()
      .toBuffer();
    safeFetchMod.safeFetch = async function (url) {
      return {
        ok: true,
        status: 200,
        headers: {
          get: function () {
            return null;
          },
        },
        arrayBuffer: async function () {
          return url.endsWith(".mp3") ? MP3 : JPG;
        },
      };
    };
  });

  afterEach(async () => {
    safeFetchMod.safeFetch = realSafeFetch;
    HAXCMS.configDirectory = realConfigDirectory;
    try {
      await fs.remove(tmpRoot);
    } catch {
      // intentionally ignored
    }
  });

  test("every entry lands at the path its pages point to", async () => {
    let index = 0;
    const warnings = [];
    for (const [name, url] of Object.entries(files)) {
      assert.equal(
        await createSite.importBuildFile(site, name, url, index++, warnings),
        true,
        name,
      );
    }
    assert.deepEqual(warnings, []);
    for (const name of Object.keys(files)) {
      assert.ok(
        fs.existsSync(path.join(site.siteDirectory, name)),
        name + " is in the site",
      );
    }
  });
});
