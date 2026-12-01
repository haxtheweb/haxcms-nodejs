"use strict";

// Pages written without saveNode still get the files their content asks for
// (haxtheweb/issues#3439): createNode (single node and the items batch),
// addPage (items import, skeletons, the CLI) and site:rebuild's
// rebuildPageImages() make the ddd-hero framing cuts and simple-img
// variants, best effort. haxcms-php tests the same cases in
// tests/Unit/OperationsCreateNodeContentTest.php.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const sharp = require("sharp");

const { HAXCMS, HAXCMSSite } = require("../../src/lib/HAXCMS.js");
const createNode = require("../../src/siteRoutes/v1/routes/createNode.js");
const { framingFullUrl } = require("../../src/lib/imageFraming.js");
const imageFraming = require("../../src/lib/imageFraming.js");
const simpleImgVariants = require("../../src/lib/simpleImgVariants.js");
const {
  cutPageImages,
  rebuildPageImages,
} = require("../../src/lib/pageImageCuts.js");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const HERO = '<ddd-hero source="files/hero.jpg"></ddd-hero>';
const IMG = '<simple-img src="files/hero.jpg"></simple-img>';
const HERO_FULL = framingFullUrl("files/hero.jpg", 1920);
const IMG_VARIANT = simpleImgVariants.simpleImgVariantUrl({
  src: "files/hero.jpg",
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

async function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-page-cuts-"));
  const sitesDir = path.join(root, "sites");
  const siteDir = path.join(sitesDir, "mysite");
  fs.ensureDirSync(path.join(siteDir, "pages"));
  fs.ensureDirSync(path.join(siteDir, "files"));
  const manifest = fs.readJsonSync(
    path.join(REPO_ROOT, "src", "boilerplate", "site", "site.json"),
  );
  manifest.metadata = { site: { name: "mysite" }, theme: {} };
  fs.writeJsonSync(path.join(siteDir, "site.json"), manifest);
  await sharp({
    create: { width: 1600, height: 900, channels: 3, background: "#cc3300" },
  })
    .jpeg()
    .toFile(path.join(siteDir, "files", "hero.jpg"));
  const site = new HAXCMSSite();
  await site.load(sitesDir, "/", "mysite");
  // keep side effects (git, feed regeneration) out of these unit tests
  site.gitCommit = async () => true;
  site.updateAlternateFormats = async () => true;
  t.after(() => fs.removeSync(root));
  return {
    site,
    siteDir,
    has(location) {
      return fs.pathExistsSync(path.join(siteDir, location));
    },
  };
}

function mockAuth(t, site) {
  t.mock.method(HAXCMS, "validateRequestToken", () => true);
  t.mock.method(HAXCMS, "loadSite", async () => site);
}

function createReq(body) {
  return {
    headers: { "x-haxcms-site-token": "token" },
    haxcmsSiteApiAuth: {
      authenticated: true,
      securityLevel: "authenticated-site",
      userName: "tester",
      siteName: "mysite",
    },
    body: Object.assign({ site: { name: "mysite" } }, body),
  };
}

test("createNode with node.contents makes the hero and simple-img files", async (t) => {
  const fx = await makeFixture(t);
  mockAuth(t, fx.site);
  assert.equal(fx.has(HERO_FULL), false);
  const res = stubRes();
  await createNode(
    createReq({ node: { title: "Home", contents: HERO + IMG } }),
    res,
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(fx.has(HERO_FULL), true, HERO_FULL);
  assert.equal(fx.has(IMG_VARIANT), true, IMG_VARIANT);
});

test("createNode with an items batch makes the files for every page", async (t) => {
  const fx = await makeFixture(t);
  mockAuth(t, fx.site);
  const res = stubRes();
  await createNode(
    createReq({
      items: [
        { id: "home", title: "Home", contents: HERO },
        { id: "menu", title: "Menu", content: IMG },
      ],
    }),
    res,
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(fx.has(HERO_FULL), true, HERO_FULL);
  assert.equal(fx.has(IMG_VARIANT), true, IMG_VARIANT);
});

test("addPage with html content makes the files (items import, skeletons, CLI)", async (t) => {
  const fx = await makeFixture(t);
  await fx.site.addPage(null, "Home", "html", "home", "home", 0, HERO);
  assert.equal(fx.has(HERO_FULL), true, HERO_FULL);
});

test("a photo that can't be cut never fails the create", async (t) => {
  const fx = await makeFixture(t);
  mockAuth(t, fx.site);
  // a broken photo: present but not an image, so nothing can be cut
  fs.writeFileSync(path.join(fx.siteDir, "files", "hero.jpg"), "not a jpeg");
  const res = stubRes();
  await createNode(createReq({ node: { title: "Home", contents: HERO } }), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(fx.has(HERO_FULL), false);
  const page = fx.site.manifest.items.find((i) => i.title === "Home");
  assert.ok(page, "the page was created");
});

test("cutPageImages swallows errors from either cutter", async (t) => {
  const fx = await makeFixture(t);
  t.mock.method(imageFraming, "cutFramings", async () => {
    throw new Error("framing boom");
  });
  // the framing failure does not stop the simple-img variant
  const written = await cutPageImages(fx.siteDir, HERO + IMG);
  assert.deepEqual(written.framings, []);
  assert.ok(written.variants.indexOf(IMG_VARIANT) !== -1);
  t.mock.method(simpleImgVariants, "cutSimpleImgVariants", async () => {
    throw new Error("variant boom");
  });
  assert.deepEqual(await cutPageImages(fx.siteDir, HERO + IMG), {
    framings: [],
    variants: [],
  });
  assert.deepEqual(await cutPageImages(fx.siteDir, ""), {
    framings: [],
    variants: [],
  });
});

test("rebuildPageImages cuts for pages written by hand, and keeps what is there", async (t) => {
  const fx = await makeFixture(t);
  const page = await fx.site.addPage(null, "Home", "html", "home", "home", 0);
  // content copied in by hand: no cuts were made for it
  fs.writeFileSync(path.join(fx.siteDir, page.location), HERO + IMG);
  assert.equal(fx.has(HERO_FULL), false);
  const first = await fx.site.rebuildPageImages();
  assert.ok(first.pages >= 1);
  assert.ok(first.framings.indexOf(HERO_FULL) !== -1);
  assert.ok(first.variants.indexOf(IMG_VARIANT) !== -1);
  assert.equal(fx.has(HERO_FULL), true);
  assert.equal(fx.has(IMG_VARIANT), true);
  // a second run writes nothing new
  const second = await rebuildPageImages(fx.site);
  assert.deepEqual(second.framings, []);
  assert.deepEqual(second.variants, []);
});

test("rebuildPageImages skips a page location outside the site", async (t) => {
  const fx = await makeFixture(t);
  fx.site.manifest.items.push({
    id: "evil",
    title: "Evil",
    location: "../outside/index.html",
  });
  const result = await rebuildPageImages(fx.site);
  assert.equal(
    result.framings.length + result.variants.length,
    0,
    "nothing cut from outside the site",
  );
});
