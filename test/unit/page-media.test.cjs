"use strict";

// The image and video lists in site.json (haxtheweb/issues#3574):
// src/lib/pageMedia.js and POST x/api/v1/site/media-index. Mirrors haxcms-php
// tests/Unit/PageMediaTest.php.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const {
  extractPageMedia,
  rebuildPageMedia,
} = require("../../src/lib/pageMedia.js");
const {
  rebuildSiteMediaIndex,
} = require("../../src/siteRoutes/v1/mediaIndex.js");

const HTML = `<p>Text <img src="files/a.png?x=1&amp;y=2" alt=""></p>
<grid-plate><div slot="col-1"><media-image source="files/b.jpg"></media-image></div>
<div slot="col-2"><video-player source="https://v.example/1"></video-player></div></grid-plate>
<pre><img src="files/é.png"></pre>
<a11y-gif-player src=" files/c.gif "></a11y-gif-player>
<img src="files/a.png?x=1&amp;y=2"><img><img src=""><img src="data:image/png;base64,AAAA">
<video src="files/v.mp4"></video><media-image src="files/wrong.png"></media-image>
<video-player></video-player><code>&lt;img src="files/shown.png"&gt;</code>
<!-- <img src="files/comment.png"> -->`;
const IMAGES = [
  "files/a.png?x=1&y=2",
  "files/b.jpg",
  "files/é.png",
  "files/c.gif",
  "files/a.png?x=1&y=2",
];
const VIDEOS = ["https://v.example/1"];

describe("pageMedia", () => {
  test("media in page order, inside other blocks too", () => {
    assert.deepEqual(extractPageMedia(HTML), {
      images: IMAGES,
      videos: VIDEOS,
    });
    assert.deepEqual(extractPageMedia(undefined), { images: [], videos: [] });
  });

  test("a page's lists change only when its media did", () => {
    const page = { metadata: { images: ["old.png"], tags: "a" } };
    assert.equal(rebuildPageMedia(page, HTML), true);
    assert.deepEqual(page.metadata, {
      images: IMAGES,
      tags: "a",
      videos: VIDEOS,
    });
    assert.equal(rebuildPageMedia(page, HTML), false);
    assert.equal(rebuildPageMedia(page, "<p>none</p>"), true);
    assert.deepEqual(page.metadata.images, []);
    const plain = { metadata: {} };
    assert.equal(rebuildPageMedia(plain, "<p>none</p>"), false);
    assert.deepEqual(plain, { metadata: {} });
  });
});

describe("POST x/api/v1/site/media-index", () => {
  function setup(t, html) {
    const calls = [];
    const site = {
      siteDirectory: "/demo",
      manifest: {
        items: [
          { id: "one", order: 1, metadata: { updated: 5 } },
          { id: "two", order: 0, metadata: { updated: 6, images: ["kept"] } },
          { id: "three", order: 2, metadata: { updated: 7 } },
        ],
        metadata: { site: { name: "demo", updated: 9 } },
        save: async (reorder) => calls.push(`save ${reorder}`),
      },
      getPageContent: async (page) => html[page.id],
      updateAlternateFormats: async () => calls.push("formats"),
      gitCommit: async (message) => calls.push(message),
    };
    t.mock.method(HAXCMS, "loadSite", async () => site);
    return { site, calls };
  }

  async function run() {
    const res = { statusCode: 200 };
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = res.send = (body) => {
      res.body = body;
      return res;
    };
    res.set = res.setHeader = res.type = () => res;
    await rebuildSiteMediaIndex(
      {
        method: "POST",
        headers: { accept: "application/json" },
        query: {},
        params: {},
        originalUrl: "/_sites/demo/x/api/v1/site/media-index",
      },
      res,
    );
    return res;
  }

  test("one save and one commit; dates, order and unread pages stay", async (t) => {
    const { site, calls } = setup(t, { one: HTML, two: "", three: "<p>x</p>" });
    const res = await run();
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data, {
      pages: 3,
      changed: 1,
      images: 5,
      videos: 1,
    });
    assert.deepEqual(calls, [
      "save false",
      "formats",
      "Media index rebuilt: 1 of 3 pages changed",
    ]);
    assert.deepEqual(site.manifest.items, [
      {
        id: "one",
        order: 1,
        metadata: { updated: 5, images: IMAGES, videos: VIDEOS },
      },
      { id: "two", order: 0, metadata: { updated: 6, images: ["kept"] } },
      { id: "three", order: 2, metadata: { updated: 7 } },
    ]);
    // a second run has nothing to write
    calls.length = 0;
    assert.equal((await run()).body.data.changed, 0);
    assert.deepEqual(calls, []);
  });

  test("404 when the site cannot be resolved", async (t) => {
    t.mock.method(HAXCMS, "loadSite", async () => null);
    assert.equal((await run()).statusCode, 404);
  });
});
