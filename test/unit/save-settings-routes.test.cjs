"use strict";

// Parameterized unit-test harness for the nine save/settings route handlers:
//
// site routes (src/siteRoutes/v1/routes/):
//   saveManifest, saveSeoSettings, saveNode, savePlatformSettings,
//   saveAllowedBlocks
// system routes (src/systemRoutes/v1/routes/):
//   saveEnabledBlocks, saveEnabledThemes, saveLocalizationSettings,
//   saveMediaSettings
//
// Each handler is exercised for: valid payload, missing/invalid fields, and a
// simulated filesystem-write failure. HAXCMS auth hooks and site loading are
// mocked per test with t.mock.method (same pattern as
// save-node-page-break.test.cjs). System-route handlers run against a temp
// HAXCMS.configDirectory so their real settings writes hit scratch disk.
//
// Constraints honored: CommonJS (.cjs), require(), globalThis (not window), NO
// optional chaining (explicit && guards), node:test + node:assert/strict.

const test = require("node:test");
const { describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const saveManifest = require("../../src/siteRoutes/v1/routes/saveManifest.js");
const saveSeoSettings = require("../../src/siteRoutes/v1/routes/saveSeoSettings.js");
const saveNode = require("../../src/siteRoutes/v1/routes/saveNode.js");
const savePlatformSettings = require("../../src/siteRoutes/v1/routes/savePlatformSettings.js");
const saveAllowedBlocks = require("../../src/siteRoutes/v1/routes/saveAllowedBlocks.js");
const saveEditorSettings = require("../../src/siteRoutes/v1/routes/saveEditorSettings.js");
const saveEnabledBlocks = require("../../src/systemRoutes/v1/routes/saveEnabledBlocks.js");
const saveEnabledThemes = require("../../src/systemRoutes/v1/routes/saveEnabledThemes.js");
const saveLocalizationSettings = require("../../src/systemRoutes/v1/routes/saveLocalizationSettings.js");
const saveMediaSettings = require("../../src/systemRoutes/v1/routes/saveMediaSettings.js");
const FileContentScanner = require("../../src/lib/FileContentScanner.js");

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
    send(obj) {
      this.body = obj;
      return this;
    },
  };
}

function siteReq(body, headers) {
  return {
    headers: Object.assign({ "x-haxcms-site-token": "token" }, headers || {}),
    body: body,
    haxcmsSiteApiAuth: {
      authenticated: true,
      securityLevel: "authenticated-site",
      userName: "tester",
      siteName: body && body.site && body.site.name ? body.site.name : "demo",
    },
  };
}

function userReq(body, headers) {
  return {
    headers: Object.assign({ "x-haxcms-user-token": "token" }, headers || {}),
    body: body,
  };
}

// site-scoped auth: site token header validates against user:siteName
function mockSiteAuth(t, site, siteName) {
  const expected = "tester:" + (siteName || "demo");
  t.mock.method(
    HAXCMS,
    "validateRequestToken",
    (token, value) => value === expected,
  );
  t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
  t.mock.method(HAXCMS, "loadSite", async () => site);
}

// site-scoped auth that also accepts the form-1 form token
function mockSiteAuthWithForm(t, site) {
  t.mock.method(
    HAXCMS,
    "validateRequestToken",
    (token, value) => value === "tester:demo" || value === "form-1",
  );
  t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
  t.mock.method(HAXCMS, "loadSite", async () => site);
}

// system-scoped auth: user token header validates against user only
function mockUserAuth(t) {
  t.mock.method(
    HAXCMS,
    "validateRequestToken",
    (token, value) => value === "tester",
  );
  t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
}

// point HAXCMS.configDirectory at a scratch dir (restored after the test)
function useTempConfigDirectory(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "save-settings-route-"));
  const originalConfigDirectory = HAXCMS.configDirectory;
  HAXCMS.configDirectory = tmpDir;
  t.after(() => {
    HAXCMS.configDirectory = originalConfigDirectory;
    fs.removeSync(tmpDir);
  });
  return tmpDir;
}

function makeFakeSite(overrides) {
  const calls = {
    gitCommits: [],
    rebuildManagedFiles: 0,
    rebuildPluginFiles: 0,
    updateAlternateFormats: 0,
    updateNode: 0,
    writePageAlternateFormats: 0,
  };
  const site = {
    siteDirectory: null,
    calls: calls,
    manifest: {
      title: "Old title",
      description: "Old description",
      license: "old-license",
      items: [{ id: "item-1", title: "Page One", slug: "page-one" }],
      metadata: {
        site: { name: "demo", settings: {} },
        theme: {},
      },
      saveCalls: [],
      async save(reorganize) {
        this.saveCalls.push(
          typeof reorganize === "boolean" ? reorganize : true,
        );
      },
    },
    async gitCommit(message) {
      calls.gitCommits.push(message);
    },
    async rebuildPluginFiles() {
      calls.rebuildPluginFiles++;
    },
    async rebuildManagedFiles() {
      calls.rebuildManagedFiles++;
    },
    updateAlternateFormats() {
      calls.updateAlternateFormats++;
    },
    async updateNode() {
      calls.updateNode++;
    },
    async writePageAlternateFormats() {
      calls.writePageAlternateFormats++;
    },
  };
  return Object.assign(site, overrides || {});
}

function makeFakePage(overrides) {
  const page = {
    id: "item-1",
    title: "Page One",
    slug: "page-one",
    parent: "item-0",
    description: "",
    metadata: {},
    writeCalls: [],
    async writeLocation(content, dir) {
      page.writeCalls.push({ content, dir });
      return 12;
    },
  };
  return Object.assign(page, overrides || {});
}

// ---------------------------------------------------------------------------
// saveManifest
// ---------------------------------------------------------------------------
describe("saveManifest", () => {
  function mockManifestExtras(t, site) {
    t.mock.method(HAXCMS, "getHAXCMSVersion", async () => "v1.2.3");
    t.mock.method(HAXCMS, "getThemes", async () => ({
      "my-theme": { element: "my-theme", name: "My Theme" },
    }));
    site.siteDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), "savemanifest-"),
    );
    t.after(() => fs.removeSync(site.siteDirectory));
  }

  test("missing site name answers 403 without touching the site", async (t) => {
    mockSiteAuth(t, makeFakeSite());
    const res = stubRes();
    await saveManifest(siteReq({}), res);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.data.message, "invalid site token");
  });

  test("missing site token answers 403", async (t) => {
    mockSiteAuth(t, makeFakeSite());
    const res = stubRes();
    await saveManifest(
      siteReq({ site: { name: "demo" } }, { "x-haxcms-site-token": "" }),
      res,
    );
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.data.message, "invalid site token");
  });

  test("a payload without a valid form token answers 403", async (t) => {
    const site = makeFakeSite();
    mockManifestExtras(t, site);
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveManifest(
      siteReq({
        site: { name: "demo" },
        haxcms_form_id: "form-1",
        haxcms_form_token: "bad-token",
      }),
      res,
    );
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.data.message, "invalid request token");
    assert.equal(site.calls.gitCommits.length, 0);
  });

  test("manifest editing disabled for the site answers 403", async (t) => {
    const site = makeFakeSite();
    site.manifest.metadata.platform = { features: { siteManifest: false } };
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveManifest(siteReq({ site: { name: "demo" }, title: "Nope" }), res);
    assert.equal(res.statusCode, 403);
    assert.equal(
      res.body.data.message,
      "Manifest editing is disabled for this site",
    );
  });

  test("scoped details payload saves title/sw/homePageId without a form token", async (t) => {
    const site = makeFakeSite();
    site.manifest.metadata.site.homePageId = "item-999";
    mockManifestExtras(t, site);
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveManifest(
      siteReq({
        site: { name: "demo" },
        homePageId: "item-999",
        manifest: {
          site: { "manifest-title": "Scoped Title" },
          seo: { "manifest-metadata-site-settings-sw": true },
        },
      }),
      res,
    );
    assert.equal(res.statusCode, null);
    assert.equal(res.body.status, 200);
    assert.equal(site.manifest.title, "Scoped Title");
    assert.equal(site.manifest.metadata.site.settings.sw, true);
    // invalid homePageId (item-999 is not in the outline) is removed
    assert.equal("homePageId" in site.manifest.metadata.site, false);
    // the HAXcms version is never written to the public site.json
    assert.equal("version" in site.manifest.metadata.site, false);
    assert.deepEqual(site.manifest.saveCalls, [false]);
    assert.equal(site.calls.gitCommits.length, 2);
    assert.equal(site.calls.rebuildManagedFiles, 1);
    assert.equal(site.calls.updateAlternateFormats, 1);
  });

  test("generated files finish rebuilding before the managed-files commit", async (t) => {
    const order = [];
    const site = makeFakeSite({
      async gitCommit(message) {
        order.push("commit:" + message);
      },
      async updateAlternateFormats() {
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push("alternate formats written");
      },
    });
    mockManifestExtras(t, site);
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveManifest(
      siteReq({
        site: { name: "demo" },
        manifest: { site: { "manifest-title": "Ordered" } },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.deepEqual(order, [
      "commit:Manifest updated",
      "alternate formats written",
      "commit:Managed files updated",
    ]);
  });

  test("a failed generated-files rebuild is logged and the save still answers 200", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const site = makeFakeSite({
      async updateAlternateFormats() {
        throw new Error("search index exploded");
      },
    });
    mockManifestExtras(t, site);
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveManifest(
      siteReq({
        site: { name: "demo" },
        manifest: { site: { "manifest-title": "Still saved" } },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal(site.calls.gitCommits.length, 2);
    assert.ok(
      warn.mock.calls.some((c) =>
        String(c.arguments[0]).includes("search index exploded"),
      ),
    );
  });

  test("full form payload writes every manifest section and the CNAME file", async (t) => {
    const site = makeFakeSite();
    site.manifest.metadata.platform = { features: { addPage: false } };
    mockManifestExtras(t, site);
    mockSiteAuthWithForm(t, site);
    const res = stubRes();
    await saveManifest(
      siteReq({
        site: { name: "demo" },
        haxcms_form_id: "form-1",
        haxcms_form_token: "token",
        manifest: {
          site: {
            "manifest-title": "My <b>Site</b>",
            "manifest-description": "A description",
            "manifest-metadata-site-domain": "example.com",
            "manifest-metadata-site-logo": "files/logo.png",
            "manifest-metadata-site-tags": "tag1,tag2",
            "manifest-domain": "cdn.example.com",
            "manifest-metadata-site-homePageId": "item-1",
          },
          theme: {
            "manifest-metadata-theme-element": "my-theme",
            "manifest-metadata-theme-variables-image": "files/hero.png",
            "manifest-metadata-theme-variables-imageAlt":
              " Smith & <b>Sons</b> ",
            "manifest-metadata-theme-variables-imageLink":
              "https://example.com",
            "manifest-metadata-theme-variables-cssVariable": "blue",
            "manifest-metadata-theme-variables-palette": "my-palette",
            "manifest-metadata-theme-variables-icon": "icons:account",
            "manifest-metadata-theme-regions-header": ["r-1", "r-2"],
          },
          author: {
            "manifest-license": "CC-BY",
            "manifest-metadata-author-image": "files/author.png",
            "manifest-metadata-author-name": "Author Name",
            "manifest-metadata-author-email": "a@example.com",
            "manifest-metadata-author-phone": "555-1234",
            "manifest-metadata-author-location": "PA",
            "manifest-metadata-author-website": "https://one.example.com",
            "manifest-metadata-author-website2": "https://two.example.com",
            "manifest-metadata-author-socialLink":
              "https://social.example.com/one",
            "manifest-metadata-author-socialLink2":
              "https://social.example.com/two",
          },
          seo: {
            "manifest-metadata-site-settings-private": true,
            "manifest-metadata-site-settings-canonical": false,
            "manifest-metadata-site-settings-lang": "en-US",
            "manifest-metadata-site-settings-pathauto": true,
            "manifest-metadata-site-settings-publishPagesOn": true,
            "manifest-metadata-site-settings-sw": false,
            "manifest-metadata-site-settings-forceUpgrade": true,
            "manifest-metadata-site-settings-gaID": "UA-1",
          },
        },
      }),
      res,
    );

    assert.equal(res.statusCode, null);
    assert.equal(res.body.status, 200);
    const manifest = site.manifest;
    // title/description have html stripped
    assert.equal(manifest.title, "My Site");
    assert.equal(manifest.description, "A description");
    assert.equal(manifest.metadata.site.domain, "cdn.example.com");
    assert.equal(manifest.metadata.site.logo, "files/logo.png");
    assert.equal(manifest.metadata.site.tags, "tag1,tag2");
    assert.equal(manifest.metadata.site.homePageId, "item-1");
    assert.equal("version" in manifest.metadata.site, false);
    // CNAME written because the domain changed
    assert.equal(
      fs.readFileSync(path.join(site.siteDirectory, "CNAME"), "utf8"),
      "cdn.example.com",
    );
    // theme matched from HAXCMS.getThemes()
    assert.equal(manifest.metadata.theme.element, "my-theme");
    assert.equal(
      manifest.metadata.theme.variables.cssVariable,
      "--simple-colors-default-theme-blue-7",
    );
    assert.equal(manifest.metadata.theme.variables.palette, "my-palette");
    assert.equal(manifest.metadata.theme.variables.image, "files/hero.png");
    assert.equal(manifest.metadata.theme.variables.imageAlt, "Smith & Sons");
    assert.equal(
      manifest.metadata.theme.variables.imageLink,
      "https://example.com",
    );
    assert.equal(manifest.metadata.theme.variables.icon, "icons:account");
    // the old page-per-region fields are ignored (haxtheweb/issues#3408)
    assert.ok(
      !manifest.metadata.theme.regions ||
        manifest.metadata.theme.regions.header === undefined,
    );
    // author + license
    // stored as the code on the license list, whatever form it came in
    assert.equal(manifest.license, "by");
    assert.equal(manifest.metadata.author.name, "Author Name");
    assert.equal(manifest.metadata.author.email, "a@example.com");
    assert.equal(manifest.metadata.author.image, "files/author.png");
    assert.equal(manifest.metadata.author.phone, "555-1234");
    assert.equal(manifest.metadata.author.location, "PA");
    assert.equal(manifest.metadata.author.website, "https://one.example.com");
    assert.equal(manifest.metadata.author.website2, "https://two.example.com");
    assert.equal(
      manifest.metadata.author.socialLink,
      "https://social.example.com/one",
    );
    assert.equal(
      manifest.metadata.author.socialLink2,
      "https://social.example.com/two",
    );
    // seo settings
    assert.equal(manifest.metadata.site.settings.private, true);
    assert.equal(manifest.metadata.site.settings.canonical, false);
    assert.equal(manifest.metadata.site.settings.lang, "en-US");
    assert.equal(manifest.metadata.site.settings.pathauto, true);
    assert.equal(manifest.metadata.site.settings.publishPagesOn, true);
    assert.equal(manifest.metadata.site.settings.sw, false);
    assert.equal(manifest.metadata.site.settings.forceUpgrade, true);
    assert.equal(manifest.metadata.site.settings.gaID, "UA-1");
    // platform settings are preserved, not overwritten by the form
    assert.deepEqual(manifest.metadata.platform, {
      features: { addPage: false },
    });
    assert.deepEqual(manifest.saveCalls, [false]);
    assert.equal(site.calls.gitCommits.length, 2);
  });

  test("an empty palette value clears a previously stored palette", async (t) => {
    const site = makeFakeSite();
    site.manifest.metadata.theme = {
      element: "my-theme",
      variables: { palette: "old-palette" },
    };
    mockManifestExtras(t, site);
    mockSiteAuthWithForm(t, site);
    const res = stubRes();
    await saveManifest(
      siteReq({
        site: { name: "demo" },
        haxcms_form_id: "form-1",
        haxcms_form_token: "token",
        manifest: {
          site: { "manifest-title": "P", "manifest-description": "D" },
          theme: { "manifest-metadata-theme-variables-palette": "" },
          author: {},
          seo: {},
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal("palette" in site.manifest.metadata.theme.variables, false);
  });

  test("a non-matching non-empty palette value is ignored", async (t) => {
    const site = makeFakeSite();
    site.manifest.metadata.theme = {
      element: "my-theme",
      variables: { palette: "old-palette" },
    };
    mockManifestExtras(t, site);
    mockSiteAuthWithForm(t, site);
    const res = stubRes();
    await saveManifest(
      siteReq({
        site: { name: "demo" },
        haxcms_form_id: "form-1",
        haxcms_form_token: "token",
        manifest: {
          site: { "manifest-title": "P", "manifest-description": "D" },
          theme: { "manifest-metadata-theme-variables-palette": "has spaces" },
          author: {},
          seo: {},
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal(site.manifest.metadata.theme.variables.palette, "old-palette");
  });

  test("a design system name is stored and kept", async (t) => {
    const site = makeFakeSite();
    site.manifest.metadata.theme = { element: "my-theme", variables: {} };
    mockManifestExtras(t, site);
    mockSiteAuthWithForm(t, site);
    const res = stubRes();
    await saveManifest(
      siteReq({
        site: { name: "demo" },
        haxcms_form_id: "form-1",
        haxcms_form_token: "token",
        manifest: {
          site: { "manifest-title": "P", "manifest-description": "D" },
          theme: { "manifest-metadata-theme-designSystem": "carbon" },
          author: {},
          seo: {},
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal(site.manifest.metadata.theme.designSystem, "carbon");
  });

  test("an empty design system goes back to DDD", async (t) => {
    const site = makeFakeSite();
    site.manifest.metadata.theme = {
      element: "my-theme",
      variables: {},
      designSystem: "carbon",
    };
    mockManifestExtras(t, site);
    mockSiteAuthWithForm(t, site);
    const res = stubRes();
    await saveManifest(
      siteReq({
        site: { name: "demo" },
        haxcms_form_id: "form-1",
        haxcms_form_token: "token",
        manifest: {
          site: { "manifest-title": "P", "manifest-description": "D" },
          theme: { "manifest-metadata-theme-designSystem": "" },
          author: {},
          seo: {},
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal("designSystem" in site.manifest.metadata.theme, false);
  });

  test("an invalid design system is ignored", async (t) => {
    const site = makeFakeSite();
    site.manifest.metadata.theme = {
      element: "my-theme",
      variables: {},
      designSystem: "carbon",
    };
    mockManifestExtras(t, site);
    mockSiteAuthWithForm(t, site);
    const res = stubRes();
    await saveManifest(
      siteReq({
        site: { name: "demo" },
        haxcms_form_id: "form-1",
        haxcms_form_token: "token",
        manifest: {
          site: { "manifest-title": "P", "manifest-description": "D" },
          theme: { "manifest-metadata-theme-designSystem": "../evil" },
          author: {},
          seo: {},
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal(site.manifest.metadata.theme.designSystem, "carbon");
  });

  test("the design system survives a theme change", async (t) => {
    const site = makeFakeSite();
    site.manifest.metadata.theme = {
      element: "old-theme",
      variables: {},
      designSystem: "carbon",
    };
    mockManifestExtras(t, site);
    mockSiteAuthWithForm(t, site);
    const res = stubRes();
    await saveManifest(
      siteReq({
        site: { name: "demo" },
        haxcms_form_id: "form-1",
        haxcms_form_token: "token",
        manifest: {
          site: { "manifest-title": "P", "manifest-description": "D" },
          theme: { "manifest-metadata-theme-element": "my-theme" },
          author: {},
          seo: {},
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal(site.manifest.metadata.theme.designSystem, "carbon");
  });

  test("a manifest.save failure rejects the handler (no catch in route)", async (t) => {
    const site = makeFakeSite();
    mockManifestExtras(t, site);
    mockSiteAuth(t, site);
    site.manifest.save = async () => {
      throw new Error("EACCES: disk on fire");
    };
    const res = stubRes();
    await assert.rejects(
      saveManifest(
        siteReq({
          site: { name: "demo" },
          title: "Nope",
          manifest: { site: { "manifest-title": "Nope" } },
        }),
        res,
      ),
      /disk on fire/,
    );
  });
});

// ---------------------------------------------------------------------------
// saveSeoSettings
// ---------------------------------------------------------------------------
describe("saveSeoSettings", () => {
  test("missing auth answers 403", async (t) => {
    mockSiteAuth(t, makeFakeSite());
    const res = stubRes();
    await saveSeoSettings(
      siteReq({ site: { name: "demo" } }, { "x-haxcms-site-token": "" }),
      res,
    );
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.data.message, "invalid site token");
  });

  test("unresolvable site answers 400 Invalid request", async (t) => {
    mockSiteAuth(t, null, "ghost");
    const res = stubRes();
    await saveSeoSettings(siteReq({ site: { name: "ghost" } }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, "Invalid request");
  });

  test("seo editing disabled for the site answers 403", async (t) => {
    const site = makeFakeSite();
    site.manifest.metadata.platform = { features: { seoManifest: false } };
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveSeoSettings(siteReq({ site: { name: "demo" }, seo: {} }), res);
    assert.equal(res.statusCode, 403);
    assert.equal(
      res.body.data.message,
      "SEO settings are disabled for this site",
    );
  });

  // "Show a login link" is opt in (haxtheweb/issues#2345). Parity:
  // haxcms-php OperationsAppearanceSeoSettingsTest.php
  test("the login link turns on and off, and is left alone when not sent", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    const save = async (form) => {
      await saveSeoSettings(
        siteReq(Object.assign({ site: { name: "demo" } }, form)),
        stubRes(),
      );
      return site.manifest.metadata.site?.settings?.loginLink;
    };
    assert.equal(await save({ seo: { gaID: "" } }), undefined);
    assert.equal(await save({ seo: { loginLink: true } }), true);
    assert.equal(await save({ seo: { gaID: "" } }), true);
    assert.equal(
      await save({
        manifest: {
          seo: { "manifest.metadata.site.settings.loginLink": "false" },
        },
      }),
      false,
    );
    assert.equal(await save({ seo: { loginLink: "maybe" } }), false);
  });

  test("a valid author+seo payload writes every field and saves", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveSeoSettings(
      siteReq({
        site: { name: "demo" },
        author: {
          license: "CC-BY-SA",
          image: "files/author.png",
          name: "Author Name",
          email: "a@example.com",
          phone: "555-1234",
          location: "PA",
          website: "https://one.example.com",
          website2: "https://two.example.com",
          socialLink: "https://social.example.com/one",
          socialLink2: "https://social.example.com/two",
        },
        seo: {
          description: "Seo description",
          logo: "files/logo.png",
          domain: "example.com",
          lang: "en-US",
          gaID: "UA-1",
          private: "true",
          canonical: "false",
          pathauto: true,
          publishPagesOn: "no",
        },
      }),
      res,
    );
    assert.equal(res.statusCode, null);
    assert.equal(res.body.status, 200);
    const manifest = site.manifest;
    assert.equal(manifest.license, "by-sa");
    assert.equal(manifest.description, "Seo description");
    assert.equal(manifest.metadata.author.name, "Author Name");
    assert.equal(manifest.metadata.author.email, "a@example.com");
    assert.equal(manifest.metadata.author.image, "files/author.png");
    assert.equal(manifest.metadata.author.phone, "555-1234");
    assert.equal(manifest.metadata.author.location, "PA");
    assert.equal(manifest.metadata.author.website, "https://one.example.com");
    assert.equal(manifest.metadata.author.website2, "https://two.example.com");
    assert.equal(
      manifest.metadata.author.socialLink,
      "https://social.example.com/one",
    );
    assert.equal(
      manifest.metadata.author.socialLink2,
      "https://social.example.com/two",
    );
    assert.equal(manifest.metadata.site.logo, "files/logo.png");
    assert.equal(manifest.metadata.site.domain, "example.com");
    assert.equal(manifest.metadata.site.settings.lang, "en-US");
    assert.equal(manifest.metadata.site.settings.gaID, "UA-1");
    assert.equal(manifest.metadata.site.settings.private, true);
    assert.equal(manifest.metadata.site.settings.canonical, false);
    assert.equal(manifest.metadata.site.settings.pathauto, true);
    assert.equal(manifest.metadata.site.settings.publishPagesOn, false);
    assert.deepEqual(manifest.saveCalls, [false]);
    assert.equal(site.calls.rebuildManagedFiles, 1);
    // the feeds and the sitemap carry the Domain (haxtheweb/issues#3596);
    // writing them tells the plugins too
    assert.equal(site.calls.updateAlternateFormats, 1);
    assert.equal(site.calls.gitCommits.length, 2);
  });

  test("settings keep accented letters, URL query strings, and do not re-encode on a second save", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    const payload = {
      site: { name: "demo" },
      author: {
        name: "José & Tom",
        website: "https://example.com/?a=1&b=2",
        email: "jose @example.com",
      },
      seo: { description: 'Café "crème"' },
    };
    let res = stubRes();
    await saveSeoSettings(siteReq(payload), res);
    assert.equal(res.body.status, 200);
    const author = site.manifest.metadata.author;
    assert.equal(author.name, "José & Tom");
    assert.equal(author.website, "https://example.com/?a=1&b=2");
    assert.equal(author.email, "jose@example.com");
    assert.equal(site.manifest.description, 'Café "crème"');
    // the editor sends the stored values back: nothing changes
    res = stubRes();
    await saveSeoSettings(
      siteReq({
        site: { name: "demo" },
        author: { name: author.name, website: author.website },
        seo: { description: site.manifest.description },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal(site.manifest.metadata.author.name, "José & Tom");
    assert.equal(
      site.manifest.metadata.author.website,
      "https://example.com/?a=1&b=2",
    );
    assert.equal(site.manifest.description, 'Café "crème"');
  });

  test("seo.sameAs is normalized into metadata.site.sameAs; empty removes it", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    let res = stubRes();
    await saveSeoSettings(
      siteReq({
        site: { name: "demo" },
        seo: {
          sameAs:
            "https://github.com/haxtheweb\njavascript:alert(1)\nhttps://github.com/haxtheweb\nhttps://www.youtube.com/@haxtheweb",
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.deepEqual(site.manifest.metadata.site.sameAs, [
      "https://github.com/haxtheweb",
      "https://www.youtube.com/@haxtheweb",
    ]);
    // the legacy manifest.* key works too, and an empty list removes it
    res = stubRes();
    await saveSeoSettings(
      siteReq({
        site: { name: "demo" },
        manifest: { seo: { "manifest.metadata.site.sameAs": [] } },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal("sameAs" in site.manifest.metadata.site, false);
    // a save that doesn't send sameAs leaves it alone
    site.manifest.metadata.site.sameAs = ["https://github.com/haxtheweb"];
    res = stubRes();
    await saveSeoSettings(
      siteReq({ site: { name: "demo" }, seo: { lang: "en" } }),
      res,
    );
    assert.deepEqual(site.manifest.metadata.site.sameAs, [
      "https://github.com/haxtheweb",
    ]);
  });

  test("seo.keywords and seo.mcp are normalized; empty removes them (#3550)", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    let res = stubRes();
    await saveSeoSettings(
      siteReq({
        site: { name: "demo" },
        seo: {
          keywords: "HAX, web components,  <b>oer</b> , hax, " + "x".repeat(65),
          mcp: "https://mcp.hax.cloud/mcp\nhttp://insecure.example/mcp\njavascript:alert(1)\nhttps://mcp.hax.cloud/mcp",
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.deepEqual(site.manifest.metadata.site.keywords, [
      "HAX",
      "web components",
      "boer/b",
    ]);
    // https only, deduplicated
    assert.deepEqual(site.manifest.metadata.site.mcp, [
      "https://mcp.hax.cloud/mcp",
    ]);
    // the manifest.* keys work too, and empty lists remove them
    res = stubRes();
    await saveSeoSettings(
      siteReq({
        site: { name: "demo" },
        manifest: {
          seo: {
            "manifest.metadata.site.keywords": "",
            "manifest.metadata.site.mcp": [],
          },
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal("keywords" in site.manifest.metadata.site, false);
    assert.equal("mcp" in site.manifest.metadata.site, false);
    // a save that sends neither leaves them alone
    site.manifest.metadata.site.keywords = ["HAX"];
    site.manifest.metadata.site.mcp = ["https://mcp.hax.cloud/mcp"];
    res = stubRes();
    await saveSeoSettings(
      siteReq({ site: { name: "demo" }, seo: { lang: "en" } }),
      res,
    );
    assert.deepEqual(site.manifest.metadata.site.keywords, ["HAX"]);
    assert.deepEqual(site.manifest.metadata.site.mcp, [
      "https://mcp.hax.cloud/mcp",
    ]);
  });

  test("legacy manifest.* keys still write fields", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveSeoSettings(
      siteReq({
        site: { name: "demo" },
        manifest: {
          author: { "manifest.license": "MIT" },
          seo: {
            "manifest.description": "Legacy description",
            "manifest.metadata.site.logo": "files/legacy.png",
          },
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal(site.manifest.license, "mit");
    assert.equal(site.manifest.description, "Legacy description");
    assert.equal(site.manifest.metadata.site.logo, "files/legacy.png");
  });

  test("a manifest.save failure rejects the handler (no catch in route)", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    site.manifest.save = async () => {
      throw new Error("EACCES: read-only filesystem");
    };
    const res = stubRes();
    await assert.rejects(
      saveSeoSettings(
        siteReq({ site: { name: "demo" }, seo: { lang: "en" } }),
        res,
      ),
      /read-only filesystem/,
    );
  });
});

// ---------------------------------------------------------------------------
// saveNode
// ---------------------------------------------------------------------------
describe("saveNode", () => {
  function mockNodeExtras(t, site) {
    t.mock.method(FileContentScanner, "rebuildPageFilesUuids", async () => {});
    t.mock.method(HAXCMS, "recurseCopy", async () => {});
    site.siteDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "savenode-"));
    t.after(() => fs.removeSync(site.siteDirectory));
  }

  test("missing auth answers 403", async (t) => {
    mockSiteAuth(t, makeFakeSite());
    const res = stubRes();
    await saveNode(
      siteReq({ site: { name: "demo" } }, { "x-haxcms-site-token": "" }),
      res,
    );
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.data.message, "invalid site token");
  });

  test("unknown node id answers 500 Server error", async (t) => {
    const site = makeFakeSite();
    site.loadNode = () => null;
    mockNodeExtras(t, site);
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveNode(
      siteReq({
        site: { name: "demo" },
        node: { id: "ghost", body: "<page-break></page-break><p>x</p>" },
      }),
      res,
    );
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.data.message, "Server error");
  });

  test("node without a body answers 500 failed to write", async (t) => {
    const site = makeFakeSite();
    site.loadNode = () => makeFakePage();
    mockNodeExtras(t, site);
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveNode(
      siteReq({ site: { name: "demo" }, node: { id: "item-1" } }),
      res,
    );
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.data.message, "failed to write");
  });

  test("a full page-break save updates page attributes, metadata, and media lists", async (t) => {
    const page = makeFakePage();
    const placeBefore = { indent: page.indent, order: page.order };
    const site = makeFakeSite();
    site.loadNode = (id) => (id === "item-1" ? page : null);
    mockNodeExtras(t, site);
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveNode(
      siteReq({
        site: { name: "demo" },
        node: {
          id: "item-1",
          body:
            '<page-break title="New &amp; Shiny" slug="my-page" parent="" published locked hide-in-menu ' +
            'description="A page" tags="t1" icon="icons:home" accent-color="blue" related-items="r-1" ' +
            'image="files/img.png" link-url="https://x.example.com" link-target="_blank" ' +
            'page-type="two-col" order="2" depth="1" override-pathauto="true"></page-break>' +
            '<p>Hello world <img src="img.png"></p>' +
            '<media-image source="hero.png"></media-image>' +
            '<video-player source="video.mp4"></video-player>',
        },
      }),
      res,
    );
    assert.equal(res.statusCode, null);
    assert.equal(res.body.status, 200);
    assert.equal(res.body.data, page);
    assert.equal(page.writeCalls.length, 1);
    assert.ok(page.writeCalls[0].content.indexOf("Hello world") !== -1);
    assert.equal(page.title, "New & Shiny");
    assert.equal(page.slug, "my-page");
    // every detail applies except the page's place: a content save never
    // moves the page, whatever parent, order or depth the page-break carries
    assert.equal(page.parent, "item-0");
    assert.equal(page.description, "A page");
    assert.equal(page.indent, placeBefore.indent);
    assert.equal(page.order, placeBefore.order);
    assert.equal(page.metadata.published, true);
    assert.equal(page.metadata.locked, true);
    assert.equal(page.metadata.hideInMenu, true);
    assert.equal(page.metadata.overridePathauto, true);
    assert.equal(page.metadata.pageType, "two-col");
    assert.equal(page.metadata.relatedItems, "r-1");
    assert.equal(page.metadata.image, "files/img.png");
    assert.equal(page.metadata.tags, "t1");
    assert.equal(page.metadata.accentColor, "blue");
    assert.equal(page.metadata.icon, "icons:home");
    assert.equal(page.metadata.linkUrl, "https://x.example.com");
    assert.equal(page.metadata.linkTarget, "_blank");
    assert.equal(page.metadata.readtime, 1);
    assert.deepEqual(page.metadata.images, ["img.png", "hero.png"]);
    assert.deepEqual(page.metadata.videos, ["video.mp4"]);
    assert.equal(site.calls.updateNode, 1);
    assert.equal(site.calls.writePageAlternateFormats, 1);
    assert.deepEqual(site.manifest.saveCalls, [true]);
    assert.equal(site.calls.gitCommits.length, 1);
  });

  test("hide-title stores hideTitle, and dropping it clears it", async (t) => {
    const page = makeFakePage();
    const site = makeFakeSite();
    site.loadNode = (id) => (id === "item-1" ? page : null);
    mockNodeExtras(t, site);
    mockSiteAuth(t, site);
    const save = async (attrs) => {
      const res = stubRes();
      await saveNode(
        siteReq({
          site: { name: "demo" },
          node: {
            id: "item-1",
            body: `<page-break title="Page One" published ${attrs}></page-break><p>x</p>`,
          },
        }),
        res,
      );
      assert.equal(res.body.status, 200);
    };
    await save("hide-title");
    assert.equal(page.metadata.hideTitle, true);
    // the title shows by default, so nothing is stored once it is shown again
    await save("");
    assert.equal(
      Object.prototype.hasOwnProperty.call(page.metadata, "hideTitle"),
      false,
    );
  });

  test("a slug of exactly x is forced to x-x", async (t) => {
    const page = makeFakePage();
    const site = makeFakeSite();
    site.loadNode = () => page;
    mockNodeExtras(t, site);
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveNode(
      siteReq({
        site: { name: "demo" },
        node: {
          id: "item-1",
          body: '<page-break title="A" slug="x"></page-break><p>x</p>',
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal(page.slug, "x-x");
  });

  test("a slug starting with x/ is forced to x-x/", async (t) => {
    const page = makeFakePage();
    const site = makeFakeSite();
    site.loadNode = () => page;
    mockNodeExtras(t, site);
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveNode(
      siteReq({
        site: { name: "demo" },
        node: {
          id: "item-1",
          body: '<page-break title="B" slug="x/child"></page-break><p>y</p>',
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal(page.slug, "x-x/child");
  });

  test("writeLocation returning false answers 500 failed to write", async (t) => {
    const site = makeFakeSite();
    site.loadNode = () =>
      makeFakePage({
        writeLocation: async () => false,
      });
    mockNodeExtras(t, site);
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveNode(
      siteReq({
        site: { name: "demo" },
        node: {
          id: "item-1",
          body: '<page-break title="A"></page-break><p>x</p>',
        },
      }),
      res,
    );
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.data.message, "failed to write");
  });

  test("an unknown item-id in the page-break creates the page first", async (t) => {
    const created = makeFakePage({
      id: "item-2",
      title: "Fresh page",
      slug: "fresh-page",
      metadata: {},
    });
    const site = makeFakeSite();
    let addedItem = null;
    // the request targets an existing page (item-1) but the page-break
    // attributes carry a new item-id (item-2): only the post-create
    // loadNode(item-2) finds the created page
    let createdAdded = false;
    site.loadNode = (id) => {
      if (id === "item-1") {
        return makeFakePage();
      }
      return createdAdded ? created : null;
    };
    site.itemFromParams = (nodeParams) => ({
      id: nodeParams.node.id,
      title: nodeParams.node.title,
      location: nodeParams.node.location,
    });
    site.manifest.addItem = (item) => {
      addedItem = item;
      createdAdded = true;
    };
    mockNodeExtras(t, site);
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveNode(
      siteReq({
        site: { name: "demo" },
        node: {
          id: "item-1",
          body: '<page-break title="Fresh page" item-id="item-2" path="fresh"></page-break><p>new</p>',
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal(res.body.data, created);
    assert.equal(addedItem.id, "item-2");
    assert.deepEqual(site.manifest.saveCalls, [true, true]);
    assert.equal(site.calls.gitCommits.length, 2);
    // strict-mode fix: `item` used to be an implicit global here (shared
    // across concurrent requests in src/, a ReferenceError in the strict
    // babel-built dist/); it must stay local to the handler
    assert.equal(
      Object.prototype.hasOwnProperty.call(globalThis, "item"),
      false,
    );
  });

  test("adding pages disabled for the site stops the create branch", async (t) => {
    const site = makeFakeSite();
    site.manifest.metadata.platform = { features: { addPage: false } };
    site.loadNode = (id) => (id === "item-1" ? makeFakePage() : null);
    mockNodeExtras(t, site);
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveNode(
      siteReq({
        site: { name: "demo" },
        node: {
          id: "item-1",
          body: '<page-break title="New" item-id="item-9"></page-break><p>x</p>',
        },
      }),
      res,
    );
    assert.equal(res.statusCode, 403);
    assert.equal(
      res.body.data.message,
      "Adding pages is disabled for this site",
    );
  });
});

// ---------------------------------------------------------------------------
// savePlatformSettings
// ---------------------------------------------------------------------------
describe("savePlatformSettings", () => {
  test("missing auth answers 403", async (t) => {
    mockSiteAuth(t, makeFakeSite());
    const res = stubRes();
    await savePlatformSettings(
      siteReq({ site: { name: "demo" } }, { "x-haxcms-site-token": "" }),
      res,
    );
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.data.message, "invalid site token");
  });

  test("platform settings disabled for the site answers 403", async (t) => {
    const site = makeFakeSite();
    site.manifest.metadata.platform = { features: { siteManifest: false } };
    mockSiteAuth(t, site);
    const res = stubRes();
    await savePlatformSettings(
      siteReq({ site: { name: "demo" }, platform: { features: {} } }),
      res,
    );
    assert.equal(res.statusCode, 403);
    assert.equal(
      res.body.data.message,
      "Platform settings are disabled for this site",
    );
  });

  test("missing platform object answers 400", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    const res = stubRes();
    await savePlatformSettings(siteReq({ site: { name: "demo" } }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, "missing platform settings");
  });

  test("platform without any feature source answers 400", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    const res = stubRes();
    await savePlatformSettings(
      siteReq({ site: { name: "demo" }, platform: { audience: "expert" } }),
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, "invalid features");
  });

  test("a feature value that is not boolean-like answers 400", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    // haxtheweb/issues#3394: refused by both backends (PHP's
    // FILTER_VALIDATE_BOOLEAN with FILTER_NULL_ON_FAILURE)
    for (const value of ["maybe", 2, [], { on: true }]) {
      const res = stubRes();
      await savePlatformSettings(
        siteReq({
          site: { name: "demo" },
          platform: { features: { addPage: value } },
        }),
        res,
      );
      assert.equal(res.statusCode, 400, JSON.stringify(value));
      assert.equal(
        res.body.data.message,
        "invalid feature value for addPage",
        JSON.stringify(value),
      );
    }
    assert.equal(site.manifest.saveCalls.length, 0);
  });

  test("boolean-like feature values are stored as booleans", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    // haxtheweb/issues#3394: the values haxcms-php accepts, stored the same
    const res = stubRes();
    await savePlatformSettings(
      siteReq({
        site: { name: "demo" },
        platform: {
          features: {
            addPage: "yes",
            deletePage: 0,
            insights: "on",
            viewSource: " FALSE ",
            community: 1,
            addBlock: "",
          },
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.deepEqual(site.manifest.metadata.platform.features, {
      addPage: true,
      deletePage: false,
      insights: true,
      addBlock: false,
      viewSource: false,
      community: true,
    });
  });

  test("unknown feature key answers 400", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    const res = stubRes();
    await savePlatformSettings(
      siteReq({
        site: { name: "demo" },
        platform: { features: { bogusFeature: true } },
      }),
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, "invalid feature key");
  });

  test("a valid payload writes only supported feature keys and saves", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    const res = stubRes();
    await savePlatformSettings(
      siteReq({
        site: { name: "demo" },
        platform: {
          features: { addPage: true, saveAndEdit: false },
          cmsFeatures: { insights: true },
        },
      }),
      res,
    );
    assert.equal(res.statusCode, null);
    assert.equal(res.body.status, 200);
    assert.deepEqual(site.manifest.metadata.platform.features, {
      addPage: true,
      saveAndEdit: false,
      insights: true,
    });
    // audience + allowedBlocks managed elsewhere, platform object stays intact
    assert.equal("audience" in site.manifest.metadata.platform, false);
    assert.deepEqual(site.manifest.saveCalls, [false]);
    assert.deepEqual(site.calls.gitCommits, ["Platform settings updated"]);
  });

  test("legacy feature keys expand to their modern equivalents", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    const res = stubRes();
    await savePlatformSettings(
      siteReq({
        site: { name: "demo" },
        platform: {
          features: { manifest: true, onlineSearch: false, delete: false },
        },
      }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.deepEqual(site.manifest.metadata.platform.features, {
      siteManifest: true,
      themeManifest: true,
      authorManifest: true,
      seoManifest: true,
      onlineMedia: false,
      deletePage: false,
    });
  });

  test("a manifest.save failure rejects the handler (no catch in route)", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    site.manifest.save = async () => {
      throw new Error("EACCES: cannot save");
    };
    const res = stubRes();
    await assert.rejects(
      savePlatformSettings(
        siteReq({
          site: { name: "demo" },
          platform: { features: { addPage: true } },
        }),
        res,
      ),
      /cannot save/,
    );
  });
});

// ---------------------------------------------------------------------------
// saveAllowedBlocks
// ---------------------------------------------------------------------------
describe("saveAllowedBlocks", () => {
  test("missing auth answers 403", async (t) => {
    mockSiteAuth(t, makeFakeSite());
    const res = stubRes();
    await saveAllowedBlocks(
      siteReq({ site: { name: "demo" } }, { "x-haxcms-site-token": "" }),
      res,
    );
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.data.message, "invalid site token");
  });

  test("allowed blocks editing disabled for the site answers 403", async (t) => {
    const site = makeFakeSite();
    site.manifest.metadata.platform = { features: { siteManifest: false } };
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveAllowedBlocks(
      siteReq({ site: { name: "demo" }, platform: { allowedBlocks: ["p"] } }),
      res,
    );
    assert.equal(res.statusCode, 403);
    assert.equal(
      res.body.data.message,
      "Allowed blocks settings are disabled for this site",
    );
  });

  test("missing platform object answers 400", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveAllowedBlocks(siteReq({ site: { name: "demo" } }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, "missing platform settings");
  });

  test("non-array, non-null allowedBlocks answers 400", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveAllowedBlocks(
      siteReq({ site: { name: "demo" }, platform: { allowedBlocks: "p,div" } }),
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, "invalid allowedBlocks");
  });

  test("invalid tag entries answer 400", async (t) => {
    const site = makeFakeSite();
    t.mock.method(HAXCMS, "getWCRegistryJson", () => ({}));
    mockSiteAuth(t, site);
    // the same messages as haxcms-php saveAllowedBlocks
    const cases = [
      { blocks: [42], message: "invalid allowedBlocks entry at index 0" },
      {
        blocks: ["p", ""],
        message: "invalid tag name in allowedBlocks at index 1 (empty value)",
      },
      {
        blocks: ["not-a-wc-tag"],
        message: "invalid tag name in allowedBlocks at index 0: not-a-wc-tag",
      },
    ];
    for (let i = 0; i < cases.length; i++) {
      const res = stubRes();
      await saveAllowedBlocks(
        siteReq({
          site: { name: "demo" },
          platform: { allowedBlocks: cases[i].blocks },
        }),
        res,
      );
      assert.equal(res.statusCode, 400, "case " + i);
      assert.equal(res.body.data.message, cases[i].message, "case " + i);
    }
    assert.equal(site.manifest.saveCalls.length, 0);
  });

  test("valid blocks are deduped, sorted, and persisted", async (t) => {
    const site = makeFakeSite();
    t.mock.method(HAXCMS, "getWCRegistryJson", () => ({
      "my-widget": { module: "my-widget.js" },
      "video-player": { module: "video-player.js" },
    }));
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveAllowedBlocks(
      siteReq({
        site: { name: "demo" },
        platform: {
          allowedBlocks: ["p", "p", "my-widget", "video-player", "div"],
        },
      }),
      res,
    );
    assert.equal(res.statusCode, null);
    assert.equal(res.body.status, 200);
    assert.deepEqual(site.manifest.metadata.platform.allowedBlocks, [
      "div",
      "my-widget",
      "p",
      "video-player",
    ]);
    assert.deepEqual(site.manifest.saveCalls, [false]);
    assert.deepEqual(site.calls.gitCommits, ["Allowed blocks updated"]);
  });

  // a block that a plugin of the site adds is on the Blocks screen like any
  // other, so saving that screen sends its tag
  test("blocks of the site's plugins are kept, others are refused", async (t) => {
    const site = makeFakeSite();
    t.mock.method(HAXCMS, "getWCRegistryJson", () => ({}));
    const host = t.mock.method(pluginSystem, "host", async () => ({
      frontEnd: () => ({
        registry: { "plugin-card": "plugin-card/assets/plugin-card.js" },
      }),
    }));
    mockSiteAuth(t, site);
    const save = async (blocks) => {
      const res = stubRes();
      await saveAllowedBlocks(
        siteReq({
          site: { name: "demo" },
          platform: { allowedBlocks: blocks },
        }),
        res,
      );
      return res;
    };
    let res = await save(["p", "plugin-card"]);
    assert.equal(res.body.status, 200);
    assert.deepEqual(site.manifest.metadata.platform.allowedBlocks, [
      "p",
      "plugin-card",
    ]);
    for (const tag of ["other-card", "has-own-property"]) {
      res = await save(["plugin-card", tag]);
      assert.equal(res.statusCode, 400);
      assert.equal(
        res.body.data.message,
        "invalid tag name in allowedBlocks at index 1: " + tag,
      );
    }
    assert.ok(host.mock.callCount() > 0);
    // the plugin is gone; the screen still sends the tag the site has stored
    host.mock.mockImplementation(async () => null);
    res = await save(["a", "plugin-card"]);
    assert.equal(res.body.status, 200);
    res = await save(["a", "other-card"]);
    assert.equal(res.statusCode, 400);
  });

  test("null allowedBlocks clears the restriction", async (t) => {
    const site = makeFakeSite();
    site.manifest.metadata.platform = {
      audience: "expert",
      features: {},
      allowedBlocks: ["p"],
    };
    mockSiteAuth(t, site);
    const res = stubRes();
    await saveAllowedBlocks(
      siteReq({ site: { name: "demo" }, platform: { allowedBlocks: null } }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal(site.manifest.metadata.platform.allowedBlocks, null);
    assert.equal(site.manifest.metadata.platform.audience, "expert");
  });

  test("a manifest.save failure rejects the handler (no catch in route)", async (t) => {
    const site = makeFakeSite();
    t.mock.method(HAXCMS, "getWCRegistryJson", () => ({}));
    mockSiteAuth(t, site);
    site.manifest.save = async () => {
      throw new Error("EACCES: nope");
    };
    const res = stubRes();
    await assert.rejects(
      saveAllowedBlocks(
        siteReq({ site: { name: "demo" }, platform: { allowedBlocks: ["p"] } }),
        res,
      ),
      /nope/,
    );
  });
});

// ---------------------------------------------------------------------------
// saveEnabledBlocks (system route, config-scoped)
// ---------------------------------------------------------------------------
describe("saveEnabledBlocks", () => {
  test("missing user token answers 403 invalid request token", async (t) => {
    mockUserAuth(t);
    const res = stubRes();
    await saveEnabledBlocks(
      { headers: {}, body: { enabledBlocks: ["p"] } },
      res,
    );
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.data.message, "invalid request token");
  });

  test("an invalid user token answers 403", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => false);
    t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
    const res = stubRes();
    await saveEnabledBlocks(userReq({ enabledBlocks: ["p"] }), res);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.data.message, "invalid request token");
  });

  test("missing payload answers 400 Missing enabledBlocks payload", async (t) => {
    mockUserAuth(t);
    const res = stubRes();
    await saveEnabledBlocks(
      { headers: { "x-haxcms-user-token": "token" } },
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, "Missing enabledBlocks payload");
  });

  test("invalid entries answer 400 Invalid enabledBlocks payload", async (t) => {
    mockUserAuth(t);
    const cases = [
      { enabledBlocks: "p" },
      { enabledBlocks: [42] },
      { enabledBlocks: [""] },
      { enabledBlocks: ["has space"] },
      { enabledBlocks: ["9starts-with-digit"] },
    ];
    for (let i = 0; i < cases.length; i++) {
      const res = stubRes();
      await saveEnabledBlocks(userReq(cases[i]), res);
      assert.equal(res.statusCode, 400, "case " + JSON.stringify(cases[i]));
      assert.equal(res.body.data.message, "Invalid enabledBlocks payload");
    }
  });

  // haxtheweb/issues#2818: the choice is the enabledBlocks config entity
  // document, { enabled: [...] }, written through ConfigStorage
  test("a valid payload normalizes and writes settings/enabledBlocks.json", async (t) => {
    useTempConfigDirectory(t);
    mockUserAuth(t);
    const res = stubRes();
    await saveEnabledBlocks(
      userReq({ enabledBlocks: ["video-player", "Grid-Plate", "grid-plate"] }),
      res,
    );
    assert.equal(res.statusCode, null);
    assert.deepEqual(res.body.data.enabledBlocks, [
      "grid-plate",
      "video-player",
    ]);
    const filePath = path.join(
      HAXCMS.configDirectory,
      "settings",
      "enabledBlocks.json",
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")), {
      enabled: ["grid-plate", "video-player"],
    });
  });

  test("a bare array body is accepted as the payload itself", async (t) => {
    useTempConfigDirectory(t);
    mockUserAuth(t);
    const res = stubRes();
    await saveEnabledBlocks(userReq(["video-player"]), res);
    assert.equal(res.statusCode, null);
    assert.deepEqual(res.body.data.enabledBlocks, ["video-player"]);
  });

  test("a block the system doesn't have, or none at all, is refused", async (t) => {
    useTempConfigDirectory(t);
    mockUserAuth(t);
    const unknown = stubRes();
    await saveEnabledBlocks(
      userReq({ enabledBlocks: ["no-such-block"] }),
      unknown,
    );
    assert.equal(unknown.statusCode, 400);
    assert.equal(unknown.body.data.reason, "unknown-block");
    const none = stubRes();
    await saveEnabledBlocks(userReq({ enabledBlocks: [] }), none);
    assert.equal(none.statusCode, 400);
    assert.equal(none.body.data.reason, "no-blocks");
    assert.equal(
      fs.existsSync(
        path.join(HAXCMS.configDirectory, "settings", "enabledBlocks.json"),
      ),
      false,
      "nothing written",
    );
  });

  test("null removes the choice, back to config.json's autoloader", async (t) => {
    useTempConfigDirectory(t);
    mockUserAuth(t);
    await saveEnabledBlocks(
      userReq({ enabledBlocks: ["video-player"] }),
      stubRes(),
    );
    const res = stubRes();
    await saveEnabledBlocks(userReq({ enabledBlocks: null }), res);
    assert.equal(res.statusCode, null);
    assert.equal(res.body.data.enabledBlocks, null);
    assert.equal(
      fs.existsSync(
        path.join(HAXCMS.configDirectory, "settings", "enabledBlocks.json"),
      ),
      false,
    );
  });

  test("a blocked settings path rejects the handler (no catch in route)", async (t) => {
    const tmpDir = useTempConfigDirectory(t);
    // a FILE where the settings directory should be breaks the write
    fs.writeFileSync(path.join(tmpDir, "settings"), "not a dir");
    mockUserAuth(t);
    const res = stubRes();
    await assert.rejects(
      saveEnabledBlocks(userReq({ enabledBlocks: ["grid-plate"] }), res),
    );
  });
});

// ---------------------------------------------------------------------------
// saveEnabledThemes (system route, config-scoped)
// ---------------------------------------------------------------------------
describe("saveEnabledThemes", () => {
  function mockThemes(t) {
    t.mock.method(HAXCMS, "getThemes", () => ({
      "theme-one": { name: "Theme One", element: "theme-one" },
      "theme-two": { name: "Theme Two", element: "theme-two" },
    }));
  }

  test("missing user token answers 403 invalid request token", async (t) => {
    mockUserAuth(t);
    const res = stubRes();
    await saveEnabledThemes(
      { headers: {}, body: { enabledThemes: ["theme-one"] } },
      res,
    );
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.data.message, "invalid request token");
  });

  test("missing payload answers 400 Missing enabledThemes payload", async (t) => {
    mockUserAuth(t);
    const res = stubRes();
    await saveEnabledThemes(
      { headers: { "x-haxcms-user-token": "token" } },
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, "Missing enabledThemes payload");
  });

  test("an unusable payload answers 400 Invalid enabledThemes payload", async (t) => {
    mockUserAuth(t);
    const res = stubRes();
    await saveEnabledThemes(userReq({ enabledThemes: "nope" }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, "Invalid enabledThemes payload");
  });

  test("an array payload persists enabled themes and disables the rest", async (t) => {
    useTempConfigDirectory(t);
    mockThemes(t);
    mockUserAuth(t);
    const res = stubRes();
    await saveEnabledThemes(userReq({ enabledThemes: ["Theme One"] }), res);
    assert.equal(res.statusCode, null);
    assert.deepEqual(res.body.data.enabledThemes, ["theme-one"]);
    assert.deepEqual(res.body.data.settings, {
      "theme-one": true,
      "theme-two": false,
    });
    const filePath = path.join(
      HAXCMS.configDirectory,
      "settings",
      "enabledThemes.json",
    );
    assert.equal(fs.existsSync(filePath), true);
    const stored = JSON.parse(fs.readFileSync(filePath, "utf8"));
    assert.deepEqual(stored.enabledThemes, {
      "theme-one": true,
      "theme-two": false,
    });
  });

  test("an object-map payload keeps only truthy themes enabled", async (t) => {
    useTempConfigDirectory(t);
    mockThemes(t);
    mockUserAuth(t);
    const res = stubRes();
    await saveEnabledThemes(
      userReq({ enabledThemes: { "Theme One": true, "Theme Two": false } }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.deepEqual(res.body.data.enabledThemes, ["theme-one"]);
  });

  test("hidden and terrible themes are force-enabled regardless of payload", async (t) => {
    useTempConfigDirectory(t);
    t.mock.method(HAXCMS, "getThemes", () => ({
      "secret-theme": { name: "Secret", hidden: true },
      "terrible-thing": { name: "Terrible", terrible: true },
    }));
    mockUserAuth(t);
    const res = stubRes();
    await saveEnabledThemes(userReq({ enabledThemes: [] }), res);
    assert.equal(res.body.status, 200);
    assert.deepEqual(res.body.data.enabledThemes, [
      "secret-theme",
      "terrible-thing",
    ]);
  });

  test("a blocked settings path answers 500 Unable to save enabled theme settings", async (t) => {
    const tmpDir = useTempConfigDirectory(t);
    fs.writeFileSync(path.join(tmpDir, "settings"), "not a dir");
    mockThemes(t);
    mockUserAuth(t);
    const res = stubRes();
    await saveEnabledThemes(userReq({ enabledThemes: ["Theme One"] }), res);
    assert.equal(res.statusCode, 500);
    assert.equal(
      res.body.data.message,
      "Unable to save enabled theme settings",
    );
  });
});

// ---------------------------------------------------------------------------
// saveLocalizationSettings (system route, config-scoped)
// ---------------------------------------------------------------------------
describe("saveLocalizationSettings", () => {
  test("missing user token answers 403 invalid request token", async (t) => {
    mockUserAuth(t);
    const res = stubRes();
    await saveLocalizationSettings(
      { headers: {}, body: { defaultLanguage: "en" } },
      res,
    );
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.data.message, "invalid request token");
  });

  test("missing payload answers 400 Missing localization settings payload", async (t) => {
    mockUserAuth(t);
    const res = stubRes();
    await saveLocalizationSettings(
      { headers: { "x-haxcms-user-token": "token" } },
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(
      res.body.data.message,
      "Missing localization settings payload",
    );
  });

  test("a payload with no supported key answers 400 Missing localization settings payload", async (t) => {
    mockUserAuth(t);
    const res = stubRes();
    await saveLocalizationSettings(userReq({ unrelated: true }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(
      res.body.data.message,
      "Missing localization settings payload",
    );
  });

  test("an invalid defaultLanguage answers 400 Invalid defaultLanguage value", async (t) => {
    mockUserAuth(t);
    const res = stubRes();
    await saveLocalizationSettings(
      userReq({ defaultLanguage: "english" }),
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, "Invalid defaultLanguage value");
  });

  test("a valid defaultLanguage is normalized and persisted", async (t) => {
    useTempConfigDirectory(t);
    mockUserAuth(t);
    const res = stubRes();
    await saveLocalizationSettings(userReq({ defaultLanguage: "FR-fr" }), res);
    assert.equal(res.statusCode, null);
    assert.equal(res.body.data.defaultLanguage, "fr-FR");
    const filePath = path.join(HAXCMS.configDirectory, "config.json");
    const stored = JSON.parse(fs.readFileSync(filePath, "utf8"));
    assert.equal(stored.localization.defaultLanguage, "fr-FR");
  });

  test("a wrapped localizationSettings payload is unwrapped before saving", async (t) => {
    useTempConfigDirectory(t);
    mockUserAuth(t);
    const res = stubRes();
    await saveLocalizationSettings(
      userReq({ localizationSettings: { defaultLanguage: "de" } }),
      res,
    );
    assert.equal(res.body.status, 200);
    assert.equal(res.body.data.defaultLanguage, "de");
  });

  test("a blocked config.json path answers 500 Unable to save localization settings", async (t) => {
    const tmpDir = useTempConfigDirectory(t);
    // a DIRECTORY where config.json should be breaks fs.writeFile
    fs.ensureDirSync(path.join(tmpDir, "config.json"));
    mockUserAuth(t);
    const res = stubRes();
    await saveLocalizationSettings(userReq({ defaultLanguage: "en" }), res);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.data.message, "Unable to save localization settings");
  });
});

// ---------------------------------------------------------------------------
// saveMediaSettings (system route, config-scoped)
// ---------------------------------------------------------------------------
describe("saveMediaSettings", () => {
  test("user token is validated against the request's authenticated identity, not the process user", async (t) => {
    // Security: a user token minted for the process-level active user must
    // not validate on a request whose bearer identity is a different user,
    // and the token bound to the request's identity must.
    const seen = [];
    t.mock.method(HAXCMS, "validateRequestToken", (token, value) => {
      seen.push(value);
      return value === "request-user";
    });
    t.mock.method(HAXCMS, "getActiveUserName", () => "process-user");
    t.mock.method(HAXCMS, "getRequestAuthenticatedUserName", (req) =>
      req && req.headers && req.headers.authorization ? "request-user" : "",
    );
    // request carries a bearer for request-user: validated against it
    const resBound = stubRes();
    await saveMediaSettings(
      userReq({}, { authorization: "Bearer jwt" }),
      resBound,
    );
    assert.deepEqual(seen, ["request-user"]);
    assert.notEqual(resBound.statusCode, 403);
    // no credential on the request: falls back to the active user and the
    // token (minted for request-user) is rejected
    const resAnon = stubRes();
    await saveMediaSettings(userReq({}), resAnon);
    assert.deepEqual(seen, ["request-user", "process-user"]);
    assert.equal(resAnon.statusCode, 403);
    assert.equal(resAnon.body.data.message, "invalid request token");
  });

  test("missing user token answers 403 invalid request token", async (t) => {
    mockUserAuth(t);
    const res = stubRes();
    await saveMediaSettings({ headers: {}, body: { jpegQuality: 75 } }, res);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.data.message, "invalid request token");
  });

  test("missing payload answers 400 Missing media settings payload", async (t) => {
    mockUserAuth(t);
    const res = stubRes();
    await saveMediaSettings(
      { headers: { "x-haxcms-user-token": "token" } },
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, "Missing media settings payload");
  });

  test("invalid field values answer 400 with the field named in the message", async (t) => {
    mockUserAuth(t);
    const cases = [
      { jpegQuality: "high" },
      { maxUploadSizeMb: "big" },
      { acceptedFormats: 42 },
    ];
    const expected = [
      "Invalid jpegQuality value",
      "Invalid maxUploadSizeMb value",
      "Invalid acceptedFormats value",
    ];
    for (let i = 0; i < cases.length; i++) {
      const res = stubRes();
      await saveMediaSettings(userReq(cases[i]), res);
      assert.equal(res.statusCode, 400, "case " + JSON.stringify(cases[i]));
      assert.equal(res.body.data.message, expected[i]);
    }
  });

  test("formats HAXcms can never store answer 400 naming them (haxtheweb/issues#3054)", async (t) => {
    useTempConfigDirectory(t);
    mockUserAuth(t);
    const res = stubRes();
    await saveMediaSettings(
      userReq({ acceptedFormats: "png, SVG, pdf, .exe" }),
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(
      res.body.data.message,
      "Invalid acceptedFormats value: unsupported svg, exe",
    );
    // a list within the allowlist saves
    const ok = stubRes();
    await saveMediaSettings(userReq({ acceptedFormats: "png,pdf" }), ok);
    assert.equal(ok.statusCode, null);
    assert.equal(ok.body.data.acceptedFormats, "png,pdf");
  });

  test("a valid payload clamps, normalizes, and persists settings/media.json", async (t) => {
    useTempConfigDirectory(t);
    mockUserAuth(t);
    const res = stubRes();
    await saveMediaSettings(
      userReq({
        mediaSettings: {
          jpegQuality: 200,
          maxUploadSizeMb: 512,
          acceptedFormats: "JPG, jpeg , .webp",
        },
      }),
      res,
    );
    assert.equal(res.statusCode, null);
    assert.deepEqual(res.body.data, {
      jpegQuality: 100,
      maxUploadSizeMb: 512,
      acceptedFormats: "jpg,jpeg,webp",
      // what the server accepts, so the form can warn (haxtheweb/issues#3508)
      serverMaxUploadSizeMb: 1024,
    });
    const filePath = path.join(
      HAXCMS.configDirectory,
      "settings",
      "media.json",
    );
    assert.equal(fs.existsSync(filePath), true);
    const stored = JSON.parse(fs.readFileSync(filePath, "utf8"));
    assert.equal(stored.jpegQuality, 100);
    assert.equal(stored.maxUploadSizeMb, 512);
    assert.equal(stored.acceptedFormats, "jpg,jpeg,webp");
  });

  test("a blocked media.json path answers 500 Unable to save media settings", async (t) => {
    const tmpDir = useTempConfigDirectory(t);
    fs.writeFileSync(path.join(tmpDir, "settings"), "not a dir");
    mockUserAuth(t);
    const res = stubRes();
    await saveMediaSettings(userReq({ jpegQuality: 75 }), res);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.data.message, "Unable to save media settings");
  });
});

test("stripPublicVersion removes HAXcms versions older saves wrote to site.json", () => {
  const manifest = {
    metadata: {
      site: { name: "s", version: "26.8.1" },
      build: { structure: "course", type: "docx import", version: "26.8.1" },
    },
  };
  saveManifest.stripPublicVersion(manifest);
  assert.equal("version" in manifest.metadata.site, false);
  assert.equal("version" in manifest.metadata.build, false);
  // provenance the editor still uses is kept
  assert.equal(manifest.metadata.build.type, "docx import");
  assert.equal(manifest.metadata.site.name, "s");
  // tolerates manifests without those blocks
  saveManifest.stripPublicVersion({ metadata: {} });
  saveManifest.stripPublicVersion(null);
});

// ---------------------------------------------------------------------------
// refused site settings saves write nothing
// ---------------------------------------------------------------------------
// The plugin platform wraps these saves in manifest hooks; a refused save
// answers its status and saves, commits and rebuilds nothing, so after-save
// hooks have nothing to report. Same statuses in haxcms-php
// (OperationsSettingsTest::testRefusedSettingsSaveAnswersItsStatusAndWritesNothing).
describe("refused site settings saves write nothing", () => {
  const routes = {
    editor: saveEditorSettings,
    platform: savePlatformSettings,
    blocks: saveAllowedBlocks,
  };
  const refused = [
    ["editor", "no platform", undefined, 400],
    ["editor", "audience missing", {}, 400],
    ["editor", "audience not a string", { audience: 7 }, 400],
    ["editor", "unknown audience", { audience: "wizard" }, 400],
    [
      "editor",
      "hiddenButtons not a list",
      { audience: "expert", hiddenButtons: "bold" },
      400,
    ],
    [
      "editor",
      "hiddenButtons null",
      { audience: "expert", hiddenButtons: null },
      400,
    ],
    [
      "editor",
      "a button id that is not one",
      { audience: "expert", hiddenButtons: ["bold", "<b>"] },
      400,
    ],
    [
      "editor",
      "a button id with a line break",
      { audience: "expert", hiddenButtons: ["bold\n"] },
      400,
    ],
    [
      "editor",
      "a button id not a string",
      { audience: "expert", hiddenButtons: [1] },
      400,
    ],
    [
      "editor",
      "too many buttons",
      { audience: "expert", hiddenButtons: Array(101).fill("bold") },
      400,
    ],
    ["platform", "no platform", undefined, 400],
    ["platform", "no features", { audience: "expert" }, 400],
    [
      "platform",
      "non-boolean value",
      { features: { insights: "sometimes" } },
      400,
    ],
    ["platform", "unknown feature", { features: { teleport: true } }, 400],
    ["blocks", "no platform", undefined, 400],
    ["blocks", "allowedBlocks missing", { audience: "expert" }, 400],
    ["blocks", "allowedBlocks not a list", { allowedBlocks: "p" }, 400],
    ["blocks", "entry not a string", { allowedBlocks: ["p", 3] }, 400],
    ["blocks", "empty tag", { allowedBlocks: ["  "] }, 400],
    [
      "blocks",
      "unknown element",
      { allowedBlocks: ["not-a-real-element"] },
      400,
    ],
  ];
  for (const [route, label, platform, status] of refused) {
    test(route + ": " + label + " is " + status, async (t) => {
      const site = makeFakeSite();
      const before = JSON.stringify(site.manifest);
      mockSiteAuth(t, site);
      const body = { site: { name: "demo" } };
      if (platform !== undefined) body.platform = platform;
      const res = stubRes();
      await routes[route](siteReq(body), res);
      assert.equal(res.statusCode, status, JSON.stringify(res.body));
      assert.deepEqual(site.manifest.saveCalls, []);
      assert.deepEqual(site.calls.gitCommits, []);
      assert.equal(JSON.stringify(site.manifest), before, "manifest untouched");
    });
  }

  const gated = [
    ["editor", { audience: "expert" }],
    ["platform", { features: { insights: false } }],
    ["blocks", { allowedBlocks: ["p"] }],
  ];
  for (const [route, platform] of gated) {
    test(
      route + ": refused with 403 when the site's siteManifest is off",
      async (t) => {
        const site = makeFakeSite();
        site.manifest.metadata.platform = { features: { siteManifest: false } };
        const before = JSON.stringify(site.manifest);
        mockSiteAuth(t, site);
        const res = stubRes();
        await routes[route](siteReq({ site: { name: "demo" }, platform }), res);
        assert.equal(res.statusCode, 403, JSON.stringify(res.body));
        assert.deepEqual(site.manifest.saveCalls, []);
        assert.deepEqual(site.calls.gitCommits, []);
        assert.equal(JSON.stringify(site.manifest), before);
      },
    );
  }

  // haxtheweb/issues#3574; same steps in haxcms-php OperationsSettingsTest
  test("editor: hidden buttons are kept until they are sent", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site);
    const save = async (platform) => {
      const res = stubRes();
      await saveEditorSettings(
        siteReq({ site: { name: "demo" }, platform }),
        res,
      );
      assert.equal(res.body.status, 200, JSON.stringify(res.body));
      return site.manifest.metadata.platform;
    };
    let stored = await save({
      audience: "expert",
      hiddenButtons: ["keyboardKey", "code", "code"],
    });
    assert.deepEqual(stored.hiddenButtons, ["code", "keyboardKey"]);
    // an older editor sends the level alone
    stored = await save({ audience: "novice" });
    assert.deepEqual(stored.hiddenButtons, ["code", "keyboardKey"]);
    stored = await save({ audience: "novice", hiddenButtons: [] });
    assert.equal("hiddenButtons" in stored, false);
  });

  test("editor: a request without a valid site token is 403 and writes nothing", async (t) => {
    const site = makeFakeSite();
    mockSiteAuth(t, site, "other-site");
    const res = stubRes();
    await saveEditorSettings(
      siteReq({ site: { name: "demo" }, platform: { audience: "expert" } }),
      res,
    );
    assert.equal(res.statusCode, 403);
    assert.deepEqual(site.manifest.saveCalls, []);
  });
});
