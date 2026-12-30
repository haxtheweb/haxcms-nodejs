"use strict";

// Importing a HAXcms site from its address brings what a site zip brings
// (haxtheweb/issues#3552): the files a page lists by url or by files.json id,
// the files/ paths its HTML names and its banner image; the site's title,
// description and theme; and the site's own theme's settings form, with the
// values the site published for it. Mirrors haxcms-php
// ConvertHaxcmsToSiteAddressTest.
//
// Constraints honored: CommonJS (.cjs), require(), node:test +
// node:assert/strict.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs-extra");
const os = require("os");

const TMP_BASE = fs.mkdtempSync(path.join(os.tmpdir(), "haxaddr-"));
const safeFetchMod = require("../../src/lib/safeFetch.js");
const HAXCMSMod = require("../../src/lib/HAXCMS.js");
HAXCMSMod.HAXCMS.configDirectory = path.join(TMP_BASE, "config");

// what the "published site" serves, by path
let served = {};
const fetched = [];
safeFetchMod.safeFetch = async (url) => {
  fetched.push(url);
  const key = url.replace("https://example.com/site/", "");
  const body = served[key];
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: body !== undefined,
    status: body !== undefined ? 200 : 404,
    json: async () => JSON.parse(text),
    text: async () => (body !== undefined ? text : ""),
    arrayBuffer: async () => Buffer.from(body !== undefined ? text : ""),
  };
};

const {
  convertHaxcmsToSite,
  importLimits,
} = require("../../src/systemRoutes/v1/routes/imports/convertHaxcmsToSite.js");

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

async function importAddress() {
  const res = stubRes();
  await convertHaxcmsToSite(
    {
      body: { repoUrl: "https://example.com/site/" },
      params: {},
      headers: {},
      query: {},
    },
    res,
  );
  return res;
}

const ID = "a1b2c3d4-0000-4000-8000-000000000001";

function site(theme) {
  return {
    title: "Geo",
    description: "Under construction",
    metadata: { site: { name: "geo" }, theme },
    items: [
      {
        id: "home",
        title: "Home",
        location: "pages/home/index.html",
        metadata: {
          files: [ID, "not-in-the-index"],
          image: "files/banner.jpg",
        },
      },
    ],
  };
}

test.after(() => fs.removeSync(TMP_BASE));

test("files come by id, by what the HTML names and by the banner; the site's title, description and theme come back", async () => {
  served = {
    "site.json": site({ element: "clean-one" }),
    "pages/home/index.html":
      '<p>Hi</p><media-image source="files/photo.jpg"></media-image>',
    "files/files.json": {
      data: { files: [{ uuid: ID, path: "files/guestbook.gif" }] },
    },
    "files/guestbook.gif": "GIF89a",
    "files/photo.jpg": "photo",
    "files/banner.jpg": "banner",
    "files/unused.jpg": "unused",
  };
  const res = await importAddress();
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const data = res.body.data;
  assert.deepEqual(Object.keys(data.files).sort(), [
    "files/banner.jpg",
    "files/guestbook.gif",
    "files/photo.jpg",
  ]);
  assert.deepEqual(data.site, {
    title: "Geo",
    description: "Under construction",
    theme: "clean-one",
  });
  assert.equal(data.config, null);
  assert.ok(!fetched.some((u) => u.endsWith("files/unused.jpg")));
});

test("a site's own theme brings its settings form, its defaults and the values it published", async () => {
  served = {
    "site.json": site({
      element: "custom-geo-theme",
      path: "./custom/build/custom.es6.js",
      settings: "custom/geo-settings/settings.json",
    }),
    "pages/home/index.html": "<p>Hi</p>",
    "custom/build/custom.es6.js": "export class GeoTheme {}",
    "custom/geo-settings/settings.json": {
      configure: [{ property: "tagline", inputMethod: "textfield" }],
    },
    "custom/geo-settings/settings.defaults.json": { tagline: "Hello" },
    "_config/themes/custom-geo-theme.json": {
      values: { tagline: "Howdy" },
      schemaVersion: 1,
    },
  };
  const res = await importAddress();
  const data = res.body.data;
  assert.deepEqual(data.siteFiles, {
    "custom/build/custom.es6.js":
      "https://example.com/site/custom/build/custom.es6.js",
    "custom/geo-settings/settings.json":
      "https://example.com/site/custom/geo-settings/settings.json",
    "custom/geo-settings/settings.defaults.json":
      "https://example.com/site/custom/geo-settings/settings.defaults.json",
  });
  assert.deepEqual(data.config, {
    themeSettings: {
      "custom-geo-theme": {
        form: "custom/geo-settings/settings.json",
        values: { tagline: "Howdy" },
      },
    },
  });
  assert.equal(data.site.theme, "custom-geo-theme");
});

test("a form the site does not serve, or one outside custom/, does not come", async () => {
  for (const settings of [
    "custom/geo-settings/settings.json",
    "geo-settings.json",
  ]) {
    served = {
      "site.json": site({
        element: "custom-geo-theme",
        path: "./custom/build/custom.es6.js",
        settings,
      }),
      "pages/home/index.html": "<p>Hi</p>",
      "geo-settings.json": {},
    };
    const res = await importAddress();
    assert.deepEqual(res.body.data.siteFiles, {});
    assert.equal(res.body.data.config, null);
  }
});

test("a theme element that is not a machine name brings no form and steers no fetch", async () => {
  for (const element of ["../../private/secrets", "Custom_Theme", "a/b"]) {
    fetched.length = 0;
    served = {
      "site.json": site({
        element,
        path: "./custom/build/custom.es6.js",
        settings: "custom/geo-settings/settings.json",
      }),
      "pages/home/index.html": "<p>Hi</p>",
      "custom/geo-settings/settings.json": {
        configure: [{ property: "tagline", inputMethod: "textfield" }],
      },
    };
    const res = await importAddress();
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.config, null);
    assert.ok(
      !fetched.some((u) => u.includes("_config/themes/")),
      "no _config fetch for " + element,
    );
    assert.ok(
      !fetched.some((u) => u.includes("geo-settings")),
      "no form fetch for " + element,
    );
  }
});

test("an import over the total size or file count stops, removes what it staged and says why", async (t) => {
  const saved = { ...importLimits };
  t.after(() => Object.assign(importLimits, saved));
  const stagingRoot = path.join(
    HAXCMSMod.HAXCMS.configDirectory,
    "tmp",
    "imports",
  );
  const pages = (count) =>
    Array.from({ length: count }, (_, i) => ({
      id: "p" + i,
      title: "P" + i,
      location: `pages/p${i}/index.html`,
      metadata: {},
    }));
  for (const limits of [
    { bytes: 64, entries: 1000 },
    { bytes: 1024 * 1024, entries: 3 },
  ]) {
    Object.assign(importLimits, limits);
    served = {
      "site.json": Object.assign(site({ element: "clean-one" }), {
        items: pages(4),
      }),
    };
    for (let i = 0; i < 4; i++) {
      served[`pages/p${i}/index.html`] = `<img src="files/f${i}.png">`;
      served[`files/f${i}.png`] = "x".repeat(40);
    }
    fetched.length = 0;
    const staged = () =>
      fs.existsSync(stagingRoot) ? fs.readdirSync(stagingRoot).sort() : [];
    const before = staged();
    const res = await importAddress();
    assert.equal(res.statusCode, 400, JSON.stringify(limits));
    assert.equal(res.body.data.error, "File too large or too many files");
    assert.ok(
      !fetched.some((u) => u.endsWith("pages/p3/index.html")),
      "stopped before the last page",
    );
    assert.deepEqual(staged(), before, "nothing left staged");
  }
});

test("a site under the limits imports as before", async (t) => {
  const saved = { ...importLimits };
  t.after(() => Object.assign(importLimits, saved));
  importLimits.entries = 3;
  served = {
    "site.json": site({ element: "clean-one" }),
    "pages/home/index.html": '<img src="files/photo.jpg">',
    "files/photo.jpg": "photo",
    "files/banner.jpg": "banner",
  };
  const res = await importAddress();
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(Object.keys(res.body.data.files).sort(), [
    "files/banner.jpg",
    "files/photo.jpg",
  ]);
});
