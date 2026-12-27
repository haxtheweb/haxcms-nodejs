"use strict";

// The ten Kits of haxtheweb/issues#3573, each for a kind of site HAX had no
// starting point for. Same Kit files and same cases as haxcms-php
// tests/Unit/HomageKitsTest.php.
//
// Their themes reach coreConfig/themes.json with the release build that
// syncs themes from webcomponents, so that is not asserted here.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const SKELETONS = path.join(__dirname, "../../src/coreConfig/skeletons");
const KITS = {
  shop: "loud-theme",
  band: "loud-theme",
  "game-press-kit": "pixel-theme",
  webcomic: "sketchbook-theme",
  podcast: "front-page-theme",
  cause: "front-page-theme",
  cookbook: "photo-wall-theme",
  wedding: "photo-wall-theme",
  "travel-map": "scroll-story-theme",
  collection: "garden-theme",
};

for (const [name, theme] of Object.entries(KITS)) {
  describe(`${name} Kit`, () => {
    const kit = require(path.join(SKELETONS, `${name}.json`));
    const items = kit.build.items;
    const slugs = new Set(items.map((item) => item.slug));

    test("is a Kit on its theme, with its own picture", () => {
      assert.equal(kit.meta.name, name);
      assert.equal(kit.meta.type, "skeleton");
      assert.equal(kit.site.theme, theme);
      assert.equal(kit.build.structure, "from-skeleton");
      assert.ok(
        kit.meta.useCaseImage.endsWith(`kit-screenshots/kit-${name}-thumb.jpg`),
      );
    });

    test("ids and slugs are unique, parents exist, every page has content", () => {
      const ids = new Set(items.map((item) => item.id));
      assert.equal(ids.size, items.length);
      assert.equal(slugs.size, items.length);
      for (const item of items) {
        assert.ok(item.parent === null || ids.has(item.parent), item.slug);
        assert.ok(item.content.trim() !== "", item.slug);
        assert.equal(item.metadata.published, true, item.slug);
      }
    });

    test("every link inside the site goes to one of its pages", () => {
      for (const item of items) {
        for (const m of item.content.matchAll(/(?:href|link)="([^"]*)"/g)) {
          if (!/^(https?:|mailto:|#)/.test(m[1])) {
            assert.ok(slugs.has(m[1]), `${item.slug} links to ${m[1]}`);
          }
        }
      }
    });

    test("build.files holds exactly the files its pages use", () => {
      const used = new Set();
      for (const item of items) {
        for (const m of item.content.matchAll(/(?:source|src)="([^"]*)"/g)) {
          used.add(m[1]);
        }
        if (item.metadata.image) {
          used.add(item.metadata.image);
        }
      }
      assert.deepEqual([...used].sort(), Object.keys(kit.build.files).sort());
      for (const [file, url] of Object.entries(kit.build.files)) {
        assert.ok(file.startsWith(`files/${name}/`), file);
        assert.match(
          url,
          /^https:\/\/webcomponents\.hax\.cloud\/elements\/[a-z-]+\/demo\//,
        );
        assert.equal(path.basename(url), path.basename(file));
      }
    });

    test("Privacy is out of the menu and Contact links to it", () => {
      const page = (slug) => items.find((item) => item.slug === slug);
      assert.equal(page("privacy").metadata.hideInMenu, true);
      assert.ok(page("contact").content.includes('href="privacy"'));
    });

    test("needs no plugin", () => {
      assert.equal(kit.build.plugins, undefined);
      assert.equal(kit.meta.plugins, undefined);
    });
  });
}
