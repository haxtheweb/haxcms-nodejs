"use strict";

// /x/api/v1/themes/{themeName}/settings (haxtheweb/issues#3467): direct
// handler tests for themeSettings / saveThemeSettings in
// src/siteRoutes/v1/themes.js. Sites resolve through HAXCMS.loadSite
// (mocked per test) from a /_sites/<name>/ address; registry themes come
// from HAXCMS.getThemes and the site's localBuildFile (a temp build
// folder). The save rules themselves are the shared conformance cases
// (THS-*, entity-conformance.test.cjs); these cover where a form is read
// from and what the routes answer.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const {
  themeSettings,
  saveThemeSettings,
} = require("../../src/siteRoutes/v1/themes.js");

const FORM = {
  configure: [
    { property: "tagline", title: "Tagline", inputMethod: "textfield" },
    { property: "counter", title: "Counter", inputMethod: "boolean" },
    { property: "secret", inputMethod: "textfield", "x-secret": true },
  ],
};

function stubRes() {
  return {
    statusCode: null,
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

function makeReq(themeName, body) {
  return {
    headers: {},
    query: {},
    params: { themeName },
    body: body || {},
    originalUrl: `/_sites/demo/x/api/v1/themes/${themeName}/settings`,
  };
}

// a temp HAXcms: a site folder, a system config and a build with a theme
// package that names a form
function setup(t, theme) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "theme-settings-"));
  const siteDirectory = path.join(base, "sites", "demo");
  const build = path.join(base, "build", "es6", "node_modules");
  const system = path.join(base, "_config");
  fs.mkdirSync(siteDirectory, { recursive: true });
  fs.mkdirSync(system, { recursive: true });
  const pkg = path.join(build, "@haxtheweb", "clean-one", "lib");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "settings.json"), JSON.stringify(FORM));
  fs.writeFileSync(
    path.join(pkg, "settings.defaults.json"),
    JSON.stringify({ tagline: "Hello", counter: true }),
  );
  const site = {
    siteDirectory,
    manifest: {
      // an id no other test file uses: site ids are claimed per system folder
      id: "7d1e0c55-4a2b-4f8e-9c3d-2b6a8e1f0a47",
      metadata: { theme: theme || { element: "clean-one" } },
      items: [],
    },
    localBuildFile(rel) {
      const file = path.join(build, rel);
      return fs.existsSync(file) ? file : null;
    },
  };
  const originalConfig = HAXCMS.configDirectory;
  HAXCMS.configDirectory = system;
  t.mock.method(HAXCMS, "loadSite", async () => site);
  t.mock.method(HAXCMS, "getThemes", () => ({
    "clean-one": {
      element: "clean-one",
      path: "@haxtheweb/clean-one/clean-one.js",
      settings: "lib/settings.json",
    },
    "plain-theme": {
      element: "plain-theme",
      path: "@haxtheweb/plain-theme/plain-theme.js",
    },
  }));
  t.after(() => {
    HAXCMS.configDirectory = originalConfig;
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { base, siteDirectory, build };
}

describe("theme settings routes", () => {
  test("a registry theme's form and defaults, with no document yet", async (t) => {
    setup(t);
    const res = stubRes();
    await themeSettings(makeReq("clean-one"), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.theme, "clean-one");
    assert.deepEqual(
      res.body.data.fields.map((f) => f.property),
      ["tagline", "counter"],
    );
    assert.deepEqual(res.body.data.values, { tagline: "Hello", counter: true });
    assert.equal(res.body.data.saved, false);
  });

  test("a save writes _config/themes/<element>.json with the values in effect", async (t) => {
    const { siteDirectory } = setup(t);
    const res = stubRes();
    await saveThemeSettings(
      makeReq("clean-one", { values: { counter: "off" } }),
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data.values, {
      tagline: "Hello",
      counter: false,
    });
    assert.equal(res.body.data.saved, true);
    assert.equal(
      fs.readFileSync(
        path.join(siteDirectory, "_config", "themes", "clean-one.json"),
        "utf8",
      ),
      `${JSON.stringify(
        { values: { tagline: "Hello", counter: false }, schemaVersion: 1 },
        null,
        2,
      )}\n`,
    );
    // read back
    const again = stubRes();
    await themeSettings(makeReq("clean-one"), again);
    assert.deepEqual(again.body.data.values, {
      tagline: "Hello",
      counter: false,
    });
  });

  test("a refused save is 400 with the reason and writes nothing", async (t) => {
    const { siteDirectory } = setup(t);
    const res = stubRes();
    await saveThemeSettings(
      makeReq("clean-one", { values: { secret: "k" } }),
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.reason, "unknown-setting");
    assert.equal(
      fs.existsSync(path.join(siteDirectory, "_config", "themes")),
      false,
    );
  });

  // haxtheweb/issues#3542 E6: a site on a theme with no settings read them
  // on every load and logged a 404 each time
  test("a theme without a form reads as an empty form; nothing can be saved for it", async (t) => {
    setup(t);
    const res = stubRes();
    await themeSettings(makeReq("plain-theme"), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data, {
      theme: "plain-theme",
      fields: [],
      values: {},
      saved: false,
    });
    const saved = stubRes();
    await saveThemeSettings(
      makeReq("plain-theme", { values: { tagline: "x" } }),
      saved,
    );
    assert.equal(saved.statusCode, 404);
  });

  test("an unknown theme and a bad name are 404", async (t) => {
    setup(t);
    for (const name of ["not-a-theme", "../clean-one", ""]) {
      const res = stubRes();
      await themeSettings(makeReq(name), res);
      assert.equal(res.statusCode, 404, name);
    }
  });

  test("a site's own theme names its form in site.json", async (t) => {
    const { siteDirectory } = setup(t, {
      element: "custom-geo-theme",
      path: "./custom/build/custom.es6.js",
      settings: "./custom/theme-settings.json",
    });
    fs.mkdirSync(path.join(siteDirectory, "custom"), { recursive: true });
    fs.writeFileSync(
      path.join(siteDirectory, "custom", "theme-settings.json"),
      JSON.stringify(FORM),
    );
    const res = stubRes();
    await themeSettings(makeReq("custom-geo-theme"), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data.values, {});
    // only the active theme's site.json entry counts
    const other = stubRes();
    await themeSettings(makeReq("custom-other-theme"), other);
    assert.equal(other.statusCode, 404);
  });

  test("site.json cannot give a registry theme a different form", async (t) => {
    const { siteDirectory } = setup(t, {
      element: "plain-theme",
      path: "@haxtheweb/plain-theme/plain-theme.js",
      settings: "custom/theme-settings.json",
    });
    fs.mkdirSync(path.join(siteDirectory, "custom"), { recursive: true });
    fs.writeFileSync(
      path.join(siteDirectory, "custom", "theme-settings.json"),
      JSON.stringify(FORM),
    );
    // the registry's entry (no form) is what counts: an empty form, not
    // the one site.json names
    const res = stubRes();
    await themeSettings(makeReq("plain-theme"), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data.fields, []);
  });

  test("a form reached through a link out of the site folder is no form", async (t) => {
    const { base, siteDirectory } = setup(t, {
      element: "custom-geo-theme",
      path: "./custom/build/custom.es6.js",
      settings: "custom/theme-settings.json",
    });
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(
      path.join(outside, "theme-settings.json"),
      JSON.stringify(FORM),
    );
    fs.symlinkSync(outside, path.join(siteDirectory, "custom"));
    // the site's own theme with no readable form: an empty form
    const res = stubRes();
    await themeSettings(makeReq("custom-geo-theme"), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data.fields, []);
    const saved = stubRes();
    await saveThemeSettings(
      makeReq("custom-geo-theme", { values: { tagline: "x" } }),
      saved,
    );
    assert.equal(saved.statusCode, 404);
  });
});
