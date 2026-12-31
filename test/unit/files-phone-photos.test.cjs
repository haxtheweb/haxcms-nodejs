"use strict";

// A phone photo stays the right way up through every image operation, and a
// JPG can be converted to JPG (haxtheweb/issues#3596). The upload itself is
// in haxcms-file-save.test.cjs. Same cases as haxcms-php ImageOrientationTest.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const sharp = require("sharp");
const { performFileOperation } = require("../../src/siteRoutes/v1/files.js");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxfiles-phone-"));
test.after(() => fs.removeSync(root));

/** 60x40 as stored, red on the left; shown 40x60 with the red on top */
async function phonePhoto(name) {
  fs.ensureDirSync(path.join(root, "files"));
  await sharp({
    create: { width: 60, height: 40, channels: 3, background: "#0000dc" },
  })
    .composite([
      {
        input: {
          create: { width: 30, height: 40, channels: 3, background: "#dc0000" },
        },
        gravity: "west",
      },
    ])
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 95 })
    .toFile(path.join(root, "files", name));
}

async function redSide(name) {
  const { data, info } = await sharp(
    fs.readFileSync(path.join(root, "files", name)),
  )
    .autoOrient()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const red = (x, y) => {
    const at = (y * info.width + x) * info.channels;
    return data[at] > data[at + 2];
  };
  if (info.width > info.height) return red(3, 10) ? "left" : "right";
  return red(10, 3) ? "top" : "bottom";
}

for (const [operation, side] of [
  ["compress", "top"],
  ["convert-jpg", "top"],
  // a quarter turn clockwise from the way it is shown
  ["rotate-90", "right"],
]) {
  test(`${operation} starts from the way a phone photo is shown`, async () => {
    const name = `${operation}.jpg`;
    await phonePhoto(name);
    const site = {
      siteDirectory: root,
      manifest: { metadata: { site: { name: "phone" } } },
    };
    await performFileOperation(site, `files/${name}`, { operation }, 60);
    assert.equal(await redSide(name), side);
  });
}
