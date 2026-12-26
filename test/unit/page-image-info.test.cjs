"use strict";

// A page image's size and small copy (metadata.imageInfo,
// haxtheweb/issues#3578). Same cases, sizes and file names as haxcms-php
// tests/Unit/PageImageInfoTest.php.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const sharp = require("sharp");

const {
  describePageImage,
  describePageImages,
  maybeTransparent,
} = require("../../src/lib/pageImageInfo.js");
const {
  cleanSimpleImgVariants,
  cutSimpleImgVariants,
} = require("../../src/lib/simpleImgVariants.js");

// golden: both backends name the copy of files/big.jpg this
const SMALL = "files/haxcms-managed/simple-img/big-e997466c.jpg";

// noise, so the original is heavier than its copy as a photo is
async function photo(site, name, width, height, { alpha, orientation } = {}) {
  let image = sharp({
    create: {
      width,
      height,
      channels: alpha ? 4 : 3,
      background: { r: 0, g: 0, b: 0, alpha: alpha ? 0.5 : 1 },
      noise: { type: "gaussian", mean: 128, sigma: 40 },
    },
  });
  if (orientation) image = image.withMetadata({ orientation });
  const file = path.join(site, "files", name);
  await image.toFormat(path.extname(name).slice(1)).toFile(file);
  return file;
}

async function makeSite(t) {
  const site = fs.mkdtempSync(path.join(os.tmpdir(), "page-image-info-"));
  t.after(() => fs.removeSync(site));
  fs.ensureDirSync(path.join(site, "files"));
  fs.ensureDirSync(path.join(site, "pages", "home"));
  await photo(site, "big.jpg", 2400, 1600);
  return site;
}
const sizeOf = async (site, location) => {
  const { width, height } = await sharp(
    fs.readFileSync(path.join(site, location)),
  ).metadata();
  return [width, height];
};

test("records the size, and a small copy that is there", async (t) => {
  const site = await makeSite(t);
  const metadata = { image: "files/big.jpg" };
  assert.equal(await describePageImage(site, metadata), true);
  assert.deepEqual(metadata.imageInfo, {
    image: "files/big.jpg",
    width: 2400,
    height: 1600,
    small: SMALL,
  });
  assert.deepEqual(await sizeOf(site, SMALL), [1200, 800]);
  // saving again changes nothing
  assert.equal(await describePageImage(site, metadata), false);
});

test("a small image gets no copy", async (t) => {
  const site = await makeSite(t);
  await photo(site, "little.jpg", 600, 400);
  const metadata = { image: "files/little.jpg" };
  await describePageImage(site, metadata);
  assert.deepEqual(metadata.imageInfo, {
    image: "files/little.jpg",
    width: 600,
    height: 400,
  });
});

test("a turned photo is measured as it displays", async (t) => {
  const site = await makeSite(t);
  await photo(site, "phone.jpg", 600, 400, { orientation: 6 });
  const metadata = { image: "files/phone.jpg" };
  await describePageImage(site, metadata);
  assert.equal(metadata.imageInfo.width, 400);
  assert.equal(metadata.imageInfo.height, 600);
});

test("an image that may be see-through gets no copy", async (t) => {
  const site = await makeSite(t);
  await photo(site, "clear.png", 2000, 1000, { alpha: true });
  const solid = await photo(site, "solid.webp", 2000, 1000);
  const metadata = { image: "files/clear.png" };
  await describePageImage(site, metadata);
  assert.deepEqual(metadata.imageInfo, {
    image: "files/clear.png",
    width: 2000,
    height: 1000,
  });
  assert.equal(maybeTransparent(solid, "webp"), false);
  assert.equal(maybeTransparent(path.join(site, "files/no.png"), "png"), true);
  assert.equal(maybeTransparent(path.join(site, "files/any.gif"), "gif"), true);
});

test("anything else loses an old record and keeps the image", async (t) => {
  const site = await makeSite(t);
  for (const image of [
    null,
    "https://example.com/a.jpg",
    "files/gone.jpg",
    "files/../../etc/passwd.jpg",
    "files/haxcms-managed/simple-img/a.jpg",
    "files/big.jpg?v=2",
    ["files/big.jpg"],
  ]) {
    const metadata = {
      image,
      imageInfo: {
        image: "files/old.jpg",
        width: 1,
        height: 1,
        small: "https://example.com/x.jpg",
      },
    };
    assert.equal(await describePageImage(site, metadata), true);
    assert.deepEqual(metadata, { image }, String(image));
  }
});

test("a file that is not the image it says is not described", async (t) => {
  const site = await makeSite(t);
  fs.writeFileSync(path.join(site, "files/fake.jpg"), "<?php echo 1;");
  const metadata = { image: "files/fake.jpg" };
  assert.equal(await describePageImage(site, metadata), false);
  assert.deepEqual(metadata, { image: "files/fake.jpg" });
});

test("a photo replaced under its name gets a new copy", async (t) => {
  const site = await makeSite(t);
  const metadata = { image: "files/big.jpg" };
  await describePageImage(site, metadata);
  const old = Date.now() / 1000 - 100;
  fs.utimesSync(path.join(site, SMALL), old, old);
  await photo(site, "big.jpg", 1600, 2400);
  await describePageImage(site, metadata);
  assert.equal(metadata.imageInfo.height, 2400);
  assert.deepEqual(await sizeOf(site, SMALL), [533, 800]);
});

test("no time left still records the size", async (t) => {
  const site = await makeSite(t);
  const items = [{ metadata: { image: "files/big.jpg" } }, { metadata: {} }];
  assert.equal(await describePageImages(site, [...items, null], 0), 1);
  assert.deepEqual(items[0].metadata.imageInfo, {
    image: "files/big.jpg",
    width: 2400,
    height: 1600,
  });
});

// the cleanup after a page's own simple-img copies must not take these
test("cleaning keeps a copy a page image uses", async (t) => {
  const site = await makeSite(t);
  const metadata = { image: "files/big.jpg" };
  const manifest = path.join(site, "site.json");
  const has = () => fs.pathExistsSync(path.join(site, SMALL));
  await describePageImage(site, metadata);
  fs.writeJsonSync(manifest, { items: [{ metadata }] });
  const html =
    '<simple-img src="files/big.jpg" width="300" height="200"></simple-img>';
  fs.writeFileSync(path.join(site, "pages/home/index.html"), html);
  assert.equal((await cutSimpleImgVariants(site, html)).length, 1);
  assert.equal(has(), true);
  // once no page uses it, it goes
  fs.writeJsonSync(manifest, { items: [] });
  assert.deepEqual(cleanSimpleImgVariants(site, ["big"]), [SMALL]);
  // and with a site.json that can't be read, nothing is removed
  await describePageImage(site, metadata);
  fs.writeFileSync(manifest, "{broken");
  assert.deepEqual(cleanSimpleImgVariants(site, ["big"]), []);
  assert.equal(has(), true);
});
