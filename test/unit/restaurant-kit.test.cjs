"use strict";

// The restaurant Kit (haxtheweb/issues#2599): a small business site whose
// hours, phone and address are one block in the footer region, never site
// metadata. Same Kit file and same cases as haxcms-php
// tests/Unit/RestaurantKitTest.php.
//
// Its theme and blocks reach the backend with the release build that syncs
// webcomponents, so that is not asserted here.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const { applyKitConfig } = require("../../src/lib/kitConfig.js");
const kit = require("../../src/coreConfig/skeletons/restaurant.json");

const items = kit.build.items;
const slugs = new Set(items.map((item) => item.slug));

describe("restaurant Kit", () => {
  test("is a Kit on Main Street, with its own picture", () => {
    assert.equal(kit.meta.name, "restaurant");
    assert.equal(kit.meta.type, "skeleton");
    assert.equal(kit.site.theme, "main-street-theme");
    assert.ok(
      kit.meta.useCaseImage.endsWith(
        "kit-screenshots/kit-restaurant-thumb.jpg",
      ),
    );
  });

  test("ids and slugs are unique, and every page has content", () => {
    assert.equal(new Set(items.map((item) => item.id)).size, items.length);
    assert.equal(slugs.size, items.length);
    for (const item of items) {
      assert.ok(item.content.trim() !== "", item.slug);
      assert.equal(item.metadata.published, true, item.slug);
    }
  });

  test("every link inside the site goes to one of its pages or files", () => {
    for (const item of items) {
      for (const m of item.content.matchAll(/(?:href|link)="([^"]*)"/g)) {
        if (!/^(https?:|mailto:|#)/.test(m[1])) {
          assert.ok(
            slugs.has(m[1]) || m[1] in kit.build.files,
            `${item.slug} links to ${m[1]}`,
          );
        }
      }
    }
  });

  test("build.files holds exactly the files its pages use", () => {
    const used = new Set();
    for (const item of items) {
      for (const m of item.content.matchAll(
        /(?:source="|link="(?=files\/))([^"]*)"/g,
      )) {
        used.add(m[1]);
      }
    }
    assert.deepEqual([...used].sort(), Object.keys(kit.build.files).sort());
  });

  test("keeps the business details in one footer block, on every page", () => {
    const regions = kit.build.config.regions;
    assert.equal(regions.length, 1);
    assert.deepEqual(regions[0].metadata, {
      region: "footerPrimary",
      visibility: "everywhere",
      page: null,
    });
    assert.match(regions[0].content, /^<business-details /);
    // and nowhere else
    const elsewhere = JSON.stringify([kit.site, items]);
    assert.ok(!elsewhere.includes("<business-details"));
    assert.ok(!elsewhere.includes("555-0142"));
  });

  test("links to reviews and quotes nobody", () => {
    const home = items.find((item) => item.slug === "home");
    assert.match(home.content, /<business-reviews heading="[^"]+">\s*<\/bus/);
    assert.ok(!JSON.stringify(items).includes("person-testimonial"));
  });

  test("a site made from it gets that block, nothing refused", async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "restaurant-kit-"));
    t.after(() => fs.removeSync(base));
    const siteDirectory = path.join(base, "site");
    const systemDirectory = path.join(base, "system");
    fs.ensureDirSync(siteDirectory);
    fs.ensureDirSync(systemDirectory);
    const site = {
      siteDirectory,
      manifest: {
        id: "0f35730f-2599-4a10-9c1e-0f35730f2599",
        items,
        metadata: { theme: { element: "main-street-theme" } },
      },
    };
    const warnings = await applyKitConfig(site, kit.build.config, {
      systemDirectory,
    });
    assert.deepEqual(warnings, []);
    const saved = fs.readFileSync(
      path.join(
        siteDirectory,
        "_config/regions",
        `${kit.build.config.regions[0].id}.html`,
      ),
      "utf8",
    );
    assert.match(saved, /hours="Mon-Thu 11am-9pm; Fri-Sat 11am-11pm; Sun/);
    assert.match(saved, /phone="\(814\) 555-0142"/);
    assert.match(saved, /review-link="https:\/\/example\.com\/reviews"/);
    assert.match(saved, /order-link="https:\/\/example\.com\/order"/);
  });
});
