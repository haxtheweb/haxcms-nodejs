"use strict";

// Attribution is opt in (haxtheweb/issues#2743): metadata.site.settings.
// attribution. Saving a lineage turns it on and it stays on while the site
// holds a lineage; the SEO settings save and the setAttribution site
// operation turn it on or off otherwise. Mirrors haxcms-php's
// AttributionOptInTest.
//
// Constraints honored: CommonJS (.cjs), require(), node:test + node:assert/strict.

const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const lineage = require("../../src/lib/lineage.js");
const {
  applySiteDetailOperation,
} = require("../../src/lib/siteDetailOperations.js");
const saveSeoSettings = require("../../src/siteRoutes/v1/routes/saveSeoSettings.js");

const ENTRY = {
  title: "Intro to the Web",
  source: "https://course.example.edu/intro/",
  author: { name: "Example University" },
  license: {
    id: "CC-BY-SA-4.0",
    url: "https://creativecommons.org/licenses/by-sa/4.0/",
  },
  modified: false,
  date: "2026-09-01",
};

let base;
let savedConfigDirectory;
before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "hax-attribution-"));
  savedConfigDirectory = HAXCMS.configDirectory;
  HAXCMS.configDirectory = path.join(base, "_config");
  fs.mkdirSync(HAXCMS.configDirectory, { recursive: true });
});
after(() => {
  HAXCMS.configDirectory = savedConfigDirectory;
  fs.rmSync(base, { recursive: true, force: true });
});

// a site on disk (lineage lives in its _config) with the calls a site
// operation makes
function site(settings) {
  const dir = path.join(base, "sites", randomUUID());
  fs.mkdirSync(dir, { recursive: true });
  const saves = [];
  return {
    siteDirectory: dir,
    saves,
    manifest: {
      id: randomUUID(),
      title: "Site",
      license: "by-sa",
      items: [],
      metadata: {
        site: { name: "demo", settings: Object.assign({}, settings || {}) },
        theme: {},
      },
      async save(reorganize) {
        saves.push(reorganize);
      },
    },
    async gitCommit() {},
    async rebuildManagedFiles() {},
    async rebuildPluginFiles() {},
    async updateAlternateFormats() {},
  };
}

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

async function seoSave(t, target, author) {
  t.mock.method(
    HAXCMS,
    "validateRequestToken",
    (token, value) => value === "tester:demo",
  );
  t.mock.method(HAXCMS, "loadSite", async () => target);
  const res = stubRes();
  await saveSeoSettings(
    {
      headers: { "x-haxcms-site-token": "token" },
      body: { site: { name: "demo" }, author },
      haxcmsSiteApiAuth: {
        authenticated: true,
        securityLevel: "authenticated-site",
        userName: "tester",
        siteName: "demo",
      },
    },
    res,
  );
  return res;
}

describe("attribution is opt in", () => {
  test("a site starts with it off", () => {
    assert.equal(lineage.attributionOn(site()), false);
    assert.equal(lineage.attributionRequired(site()), false);
  });

  test("saving a lineage turns it on and saves site.json once", async () => {
    const s = site();
    await lineage.save(s, [ENTRY]);
    assert.equal(s.manifest.metadata.site.settings.attribution, true);
    assert.equal(lineage.attributionRequired(s), true);
    assert.deepEqual(s.saves, [false]);
    // already on: extending it does not save site.json again
    await lineage.save(s, [
      ENTRY,
      Object.assign({}, ENTRY, {
        source: "https://remix.example.com/",
        modified: true,
      }),
    ]);
    assert.deepEqual(s.saves, [false]);
  });

  test("a refused lineage leaves it off", async () => {
    const s = site();
    await assert.rejects(
      lineage.save(s, [Object.assign({}, ENTRY, { modified: true })]),
    );
    assert.equal(lineage.attributionOn(s), false);
    assert.deepEqual(s.saves, []);
  });
});

describe("setAttribution", () => {
  test("turns it on and off on a site with no lineage", async () => {
    const s = site();
    let r = await applySiteDetailOperation(s, {
      operation: "setAttribution",
      attribution: true,
    });
    assert.equal(s.manifest.metadata.site.settings.attribution, true);
    assert.equal(r.site.attribution, true);
    r = await applySiteDetailOperation(s, {
      operation: "setAttribution",
      attribution: false,
    });
    assert.equal(s.manifest.metadata.site.settings.attribution, false);
    assert.equal(r.site.attribution, false);
  });

  test("only true or false", async () => {
    await assert.rejects(
      applySiteDetailOperation(site(), {
        operation: "setAttribution",
        attribution: "yes",
      }),
      (e) => e.status === 400,
    );
  });

  test("can't turn it off while the site holds a lineage", async () => {
    const s = site();
    await lineage.save(s, [ENTRY]);
    await assert.rejects(
      applySiteDetailOperation(s, {
        operation: "setAttribution",
        attribution: false,
      }),
      (e) => e.status === 409,
    );
    assert.equal(s.manifest.metadata.site.settings.attribution, true);
  });

  test("refused when the platform turns author settings off", async () => {
    const s = site();
    s.manifest.metadata.platform = { features: { authorManifest: false } };
    await assert.rejects(
      applySiteDetailOperation(s, {
        operation: "setAttribution",
        attribution: true,
      }),
      (e) => e.status === 403,
    );
  });
});

describe("the SEO settings save", () => {
  test("turns it on and off with the license", async (t) => {
    const s = site();
    let res = await seoSave(t, s, { license: "by-sa", attribution: true });
    assert.equal(res.body && res.body.status, 200, JSON.stringify(res.body));
    assert.equal(s.manifest.metadata.site.settings.attribution, true);
    res = await seoSave(t, s, { license: "by-sa", attribution: "false" });
    assert.equal(s.manifest.metadata.site.settings.attribution, false);
  });

  test("leaves it as it was when it isn't sent", async (t) => {
    const s = site({ attribution: true });
    await seoSave(t, s, { license: "by" });
    assert.equal(s.manifest.metadata.site.settings.attribution, true);
  });

  test("keeps it on while the site holds a lineage", async (t) => {
    const s = site();
    await lineage.save(s, [ENTRY]);
    await seoSave(t, s, { license: "by-sa", attribution: false });
    assert.equal(s.manifest.metadata.site.settings.attribution, true);
  });
});

describe("listSites reports the site a site was remixed from", () => {
  const { readSiteRecord } = require("../../src/lib/siteRecords.js");
  function siteFolder(name, settings, entries) {
    const root = path.join(base, "root-" + name);
    const folder = path.join(root, "_sites", name);
    fs.mkdirSync(folder, { recursive: true });
    const manifest = {
      id: randomUUID(),
      title: name,
      items: [{ id: "a" }],
      metadata: { site: { name, settings: settings || {} } },
    };
    fs.writeFileSync(path.join(folder, "site.json"), JSON.stringify(manifest));
    if (entries) {
      fs.mkdirSync(path.join(folder, "_config"), { recursive: true });
      fs.writeFileSync(
        path.join(folder, "_config", "lineage.json"),
        JSON.stringify({ entries }),
      );
    }
    return {
      HAXCMS_ROOT: root,
      sitesDirectory: "_sites",
      basePath: "/",
      configDirectory: HAXCMS.configDirectory,
    };
  }

  test("a remix with attribution on carries remixedFrom", () => {
    const remix = Object.assign({}, ENTRY, {
      title: "Remixed course",
      source: "https://remix.example.com/",
      author: { name: "A Teacher" },
      modified: true,
    });
    const haxcms = siteFolder("remix", { attribution: true }, [ENTRY, remix]);
    const record = readSiteRecord(haxcms, "remix");
    assert.deepEqual(record.metadata.site.status.remixedFrom, {
      title: "Remixed course",
      source: "https://remix.example.com/",
      author: "A Teacher",
      license: "CC-BY-SA-4.0",
    });
  });

  test("a site without attribution on is not read and has no status", () => {
    const haxcms = siteFolder("own", {}, [ENTRY]);
    const record = readSiteRecord(haxcms, "own");
    assert.equal(record.metadata.site.status, undefined);
  });

  test("attribution on but no lineage: no remixedFrom", () => {
    const haxcms = siteFolder("opted", { attribution: true }, null);
    const record = readSiteRecord(haxcms, "opted");
    assert.equal(record.metadata.site.status, undefined);
  });
});
