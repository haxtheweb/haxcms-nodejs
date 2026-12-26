"use strict";

// Framed photos outside page content (haxtheweb/issues#2976,
// haxtheweb/issues#3408):
// - a ddd-hero in a site-scope record (a region) is cut when the record is
//   saved, and by site:rebuild, like one in a page;
// - a page image framed by hand (page-break image-framing, stored as
//   metadata.imageFraming and shown by site-active-media-banner) is cut by
//   saveNode and site:rebuild;
// - reframing a photo never removes cuts a region record or a page image
//   still uses.
// haxcms-php tests the same cases in tests/Unit/PageImageFramingTest.php.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const sharp = require("sharp");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const EntityRegistry = require("../../src/lib/EntityRegistry.js");
const JosIndexStorage = require("../../src/lib/JosIndexStorage.js");
const FileContentScanner = require("../../src/lib/FileContentScanner.js");
const saveNode = require("../../src/siteRoutes/v1/routes/saveNode.js");
const {
  framingFullUrl,
  framingCutUrl,
  framingPhotosOfPage,
  serializeFraming,
  cutFramings,
} = require("../../src/lib/imageFraming.js");
const {
  cutPageImageFraming,
  rebuildPageImages,
} = require("../../src/lib/pageImageCuts.js");

const RECT = { x: 0.12, y: 0, w: 0.763, h: 1 };
const NEXT = { x: 0.2, y: 0, w: 0.6, h: 1 };
const FRAMING = JSON.stringify({ sm: RECT });
const SM_600 = framingCutUrl("files/hero.jpg", "sm", RECT, 600);
const FULL_1920 = framingFullUrl("files/hero.jpg", 1920);
const hero = (framing) =>
  `<ddd-hero source="files/hero.jpg" framing='${JSON.stringify(framing)}'></ddd-hero>`;

async function makeSite(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "page-image-framing-"));
  const siteDirectory = path.join(base, "sites", "demo");
  const system = path.join(base, "_config");
  fs.ensureDirSync(path.join(siteDirectory, "files"));
  fs.ensureDirSync(path.join(siteDirectory, "pages", "home"));
  fs.ensureDirSync(system);
  await sharp({
    create: { width: 1600, height: 900, channels: 3, background: "#336699" },
  })
    .jpeg()
    .toFile(path.join(siteDirectory, "files", "hero.jpg"));
  const manifest = {
    id: "3c2f6a1e-8b7d-4e55-9f0a-5d1b2c3e4f60",
    metadata: { site: {}, theme: {} },
    items: [],
  };
  fs.writeJsonSync(path.join(siteDirectory, "site.json"), manifest);
  t.after(() => fs.removeSync(base));
  const site = { siteDirectory, manifest };
  return {
    site,
    siteDirectory,
    system,
    has: (location) => fs.pathExistsSync(path.join(siteDirectory, location)),
    regions: () =>
      new JosIndexStorage(new EntityRegistry(site).getDefinition("region"), {
        site,
        systemDirectory: system,
      }),
  };
}

const region = (id, content) => ({
  id,
  title: "Hero",
  content,
  metadata: { region: "contentTop", visibility: "everywhere" },
});

test("page image framing: only a still image under files/ with a well-formed framing", () => {
  assert.deepEqual(
    framingPhotosOfPage({ image: "files/hero.jpg", imageFraming: FRAMING }),
    [{ source: "files/hero.jpg", framing: FRAMING }],
  );
  assert.deepEqual(framingPhotosOfPage({ image: "files/hero.jpg" }), []);
  assert.deepEqual(
    framingPhotosOfPage({
      image: "https://example.com/a.jpg",
      imageFraming: FRAMING,
    }),
    [],
  );
  assert.deepEqual(
    framingPhotosOfPage({ image: "files/hero.jpg", imageFraming: "{bad" }),
    [],
  );
  assert.deepEqual(framingPhotosOfPage(null), []);
  // sizes in order, unknown sizes and rects outside the photo dropped
  assert.equal(
    serializeFraming(
      JSON.stringify({
        xl: RECT,
        sm: RECT,
        zz: RECT,
        md: { x: 0.9, y: 0, w: 0.5, h: 1 },
      }),
    ),
    JSON.stringify({ sm: RECT, xl: RECT }),
  );
  assert.equal(serializeFraming(""), "");
  assert.equal(serializeFraming(undefined), "");
});

test("cutPageImageFraming cuts the page image's framing and its width variants", async (t) => {
  const fx = await makeSite(t);
  const written = await cutPageImageFraming(fx.siteDirectory, {
    image: "files/hero.jpg",
    imageFraming: FRAMING,
  });
  assert.ok(written.includes(SM_600), written.join());
  assert.ok(written.includes(FULL_1920));
  assert.equal(fx.has(SM_600), true);
  // nothing framed, nothing cut
  assert.deepEqual(
    await cutPageImageFraming(fx.siteDirectory, { image: "files/hero.jpg" }),
    [],
  );
  assert.deepEqual(await cutPageImageFraming(null, {}), []);
});

test("saving a region record at site scope cuts its framed photos", async (t) => {
  const fx = await makeSite(t);
  await fx.regions().put(region("hero", hero({ sm: RECT })), {
    scope: "site",
  });
  assert.equal(fx.has(SM_600), true);
  assert.equal(fx.has(FULL_1920), true);
});

test("a region record whose photo can't be cut is still saved", async (t) => {
  const fx = await makeSite(t);
  const saved = await fx
    .regions()
    .put(
      region(
        "hero",
        '<ddd-hero source="files/missing.jpg" framing=\'{"sm":{"x":0,"y":0,"w":0.5,"h":1}}\'></ddd-hero>',
      ),
      { scope: "site" },
    );
  assert.equal(saved.id, "hero");
  assert.equal(
    fs.pathExistsSync(
      path.join(fx.siteDirectory, "files", "haxcms-managed", "framing"),
    ),
    false,
  );
});

test("rebuildPageImages cuts region records and page images framed in metadata", async (t) => {
  const fx = await makeSite(t);
  // written by hand: nothing was cut for them
  const dir = path.join(fx.siteDirectory, "_config", "regions");
  fs.ensureDirSync(dir);
  fs.writeFileSync(path.join(dir, "hero.html"), hero({ md: NEXT }));
  fx.site.manifest.items.push({
    id: "item-1",
    location: "pages/home/index.html",
    metadata: { image: "files/hero.jpg", imageFraming: FRAMING },
  });
  fs.writeFileSync(path.join(fx.siteDirectory, "pages/home/index.html"), "");
  fs.writeJsonSync(path.join(fx.siteDirectory, "site.json"), fx.site.manifest);
  const result = await rebuildPageImages(fx.site);
  assert.equal(result.records, 1);
  assert.equal(fx.has(SM_600), true, "page image cut");
  assert.equal(
    fx.has(framingCutUrl("files/hero.jpg", "md", NEXT, 900)),
    true,
    "region record cut",
  );
});

test("reframing a page keeps the cuts a region record or a page image still uses", async (t) => {
  const fx = await makeSite(t);
  const REGION = { x: 0, y: 0, w: 0.5, h: 1 };
  const IMAGE = { x: 0.3, y: 0, w: 0.5, h: 1 };
  await fx.regions().put(region("hero", hero({ md: REGION })), {
    scope: "site",
  });
  const regionCut = framingCutUrl("files/hero.jpg", "md", REGION, 900);
  fx.site.manifest.items.push({
    id: "item-1",
    location: "pages/home/index.html",
    metadata: {
      image: "files/hero.jpg",
      imageFraming: JSON.stringify({ lg: IMAGE }),
    },
  });
  fs.writeJsonSync(path.join(fx.siteDirectory, "site.json"), fx.site.manifest);
  await cutPageImageFraming(
    fx.siteDirectory,
    fx.site.manifest.items[0].metadata,
  );
  const imageCut = framingCutUrl("files/hero.jpg", "lg", IMAGE, 1440);
  assert.equal(fx.has(regionCut), true);
  assert.equal(fx.has(imageCut), true);
  // a page frames the same photo, then reframes it
  const page = path.join(fx.siteDirectory, "pages", "home", "index.html");
  fs.writeFileSync(page, hero({ sm: RECT }));
  await cutFramings(fx.siteDirectory, hero({ sm: RECT }));
  fs.writeFileSync(page, hero({ sm: NEXT }));
  await cutFramings(fx.siteDirectory, hero({ sm: NEXT }));
  assert.equal(fx.has(SM_600), false, "the page's old cut is removed");
  assert.equal(fx.has(regionCut), true, "the region record's cut stays");
  assert.equal(fx.has(imageCut), true, "the page image's cut stays");
});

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

async function saveWith(t, fx, page, attributes) {
  const site = {
    siteDirectory: fx.siteDirectory,
    loadNode: () => page,
    updateNode: async () => {},
    writePageAlternateFormats: async () => {},
    gitCommit: async () => {},
    updateAlternateFormats: async () => {},
    getUniqueSlugName: (s) => s,
    manifest: { metadata: { site: {} }, save: async () => {} },
  };
  t.mock.method(HAXCMS, "validateRequestToken", () => true);
  t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
  t.mock.method(HAXCMS, "loadSite", async () => site);
  t.mock.method(FileContentScanner, "rebuildPageFilesUuids", async () => {});
  // the editor writes attribute values entity-encoded, in double quotes
  const attrs = Object.entries(attributes)
    .map(([k, v]) => ` ${k}="${String(v).split('"').join("&quot;")}"`)
    .join("");
  const res = stubRes();
  await saveNode(
    {
      headers: { "x-haxcms-site-token": "token" },
      haxcmsSiteApiAuth: {
        authenticated: true,
        securityLevel: "authenticated-site",
        userName: "tester",
        siteName: "demo",
      },
      body: {
        site: { name: "demo" },
        node: {
          id: "item-1",
          body: `<page-break title="Home" item-id="item-1"${attrs}></page-break><p>Body</p>`,
        },
      },
    },
    res,
  );
  t.mock.restoreAll();
  return res;
}

test("saveNode stores the page image's framing and cuts it", async (t) => {
  const fx = await makeSite(t);
  const page = {
    id: "item-1",
    title: "Home",
    metadata: {},
    writeLocation: async () => 1,
  };
  let res = await saveWith(t, fx, page, {
    image: "files/hero.jpg",
    "image-framing": JSON.stringify({ zz: RECT, sm: RECT }),
  });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(page.metadata.imageFraming, FRAMING, "cleaned and kept");
  assert.equal(fx.has(SM_600), true);
  // the same save records the image's size (haxtheweb/issues#3578)
  assert.equal(page.metadata.imageInfo.image, "files/hero.jpg");
  assert.equal(page.metadata.imageInfo.width, 1600);
  assert.equal(page.metadata.imageInfo.height, 900);
  // a framing that frames nothing is dropped
  res = await saveWith(t, fx, page, {
    image: "files/hero.jpg",
    "image-framing": "{nope",
  });
  assert.equal(res.statusCode, 200);
  assert.equal(
    Object.prototype.hasOwnProperty.call(page.metadata, "imageFraming"),
    false,
  );
  // no image, no framing
  page.metadata.imageFraming = FRAMING;
  res = await saveWith(t, fx, page, { "image-framing": FRAMING });
  assert.equal(res.statusCode, 200);
  assert.equal(page.metadata.image, undefined);
  assert.equal(page.metadata.imageInfo, undefined);
  assert.equal(
    Object.prototype.hasOwnProperty.call(page.metadata, "imageFraming"),
    false,
  );
});
