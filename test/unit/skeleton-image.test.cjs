"use strict";

// A skeleton (template, Kit) card shows the skeleton's own picture when it
// supplies one, and its theme's screenshot when it does not
// (haxtheweb/issues#3438). Same rule in haxcms-php.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");

const { skeletonImage } = require("../../src/lib/skeletonSettings.js");

const haxcms = {
  getThemes: () => ({
    "clean-one": {
      thumbnail:
        "@haxtheweb/haxcms-elements/lib/theme-screenshots/theme-clean-one-thumb.jpg",
    },
  }),
};

test("a skeleton's own picture wins", () => {
  assert.equal(
    skeletonImage(
      haxcms,
      { site: { theme: "clean-one" } },
      {
        useCaseImage: " files/kit.png ",
      },
    ),
    "files/kit.png",
  );
});

test("without one, the theme's registry thumbnail is used", () => {
  for (const theme of ["clean-one", { element: "clean-one" }]) {
    assert.equal(
      skeletonImage(haxcms, { site: { theme } }, {}),
      "@haxtheweb/haxcms-elements/lib/theme-screenshots/theme-clean-one-thumb.jpg",
    );
  }
  // blank or not a string counts as not supplied
  assert.match(
    skeletonImage(
      haxcms,
      { site: { theme: "clean-one" } },
      { useCaseImage: "  " },
    ),
    /theme-clean-one-thumb\.jpg$/,
  );
});

test("a theme missing from the registry gets the conventional screenshot path", () => {
  assert.equal(
    skeletonImage(haxcms, { site: { theme: "pocket-theme" } }, {}),
    "@haxtheweb/haxcms-elements/lib/theme-screenshots/theme-pocket-theme-thumb.jpg",
  );
});

test("no theme, or a theme name that is not an element name, gives no picture", () => {
  assert.equal(skeletonImage(haxcms, {}, {}), "");
  assert.equal(
    skeletonImage(haxcms, { site: { theme: "../../etc/passwd" } }, {}),
    "",
  );
});

test("every core skeleton keeps a picture", () => {
  const dir = path.join(__dirname, "../../src/coreConfig/skeletons");
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const skeleton = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    const image = skeletonImage(haxcms, skeleton, skeleton.meta || {});
    assert.notEqual(image, "", file);
  }
});
