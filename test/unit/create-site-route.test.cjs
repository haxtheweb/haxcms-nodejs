"use strict";

// Direct handler tests for src/systemRoutes/v1/routes/createSite.js.
//
// The main createSite handler runs the REAL site-creation pipeline
// (HAXCMS.loadSite(create) -> HAXCMSSite.newSite -> boilerplate copy, pages,
// managed files, git init) against an isolated root: process.env.HAXCMS_ROOT
// is pointed at a temp directory BEFORE src/lib/HAXCMS.js is required,
// because createSite() writes through the module-level HAXCMS_ROOT captured
// at require time. Per-test temp HAXCMS.configDirectory isolates skeleton
// fixtures, the bulk-import staging root, and settings from the user config.
//
// safeFetch is stubbed at the module boundary BEFORE createSite.js is
// required (same mutate-before-require pattern as
// appstore-blocks-discovery.test.cjs) so build.siteFiles download responses
// are fixture-controlled; importBuildFile/linkImportedPageFiles have their
// own direct suites elsewhere.
//
// Constraints honored: CommonJS (.cjs), require(), globalThis (not window),
// NO optional chaining (explicit && guards), node:test + node:assert/strict.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

// createSite() writes sites under the module-level HAXCMS_ROOT resolved at
// require time, so redirect it to a temp root BEFORE HAXCMS.js loads.
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "createsite-routes-"));
process.env.HAXCMS_ROOT = testRoot + "/";

// 1x1 transparent PNG so bulk-imported media passes content validation
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const safeFetchMod = require("../../src/lib/safeFetch.js");
// fixture response (or url => response function) returned by the stubbed fetch
let safeFetchFixture = null;
safeFetchMod.safeFetch = async (url) =>
  typeof safeFetchFixture === "function"
    ? safeFetchFixture(url)
    : safeFetchFixture;

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const createSiteRoute = require("../../src/systemRoutes/v1/routes/createSite.js");

test.after(() => {
  fs.removeSync(testRoot);
});

function stubRes() {
  return {
    statusCode: null,
    body: null,
    sent: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      return this;
    },
    send(obj) {
      this.sent = obj;
      return this;
    },
  };
}

function makeReq(body) {
  return { headers: {}, body: body };
}

// temp HAXCMS.configDirectory (restored after the test)
function useTempConfigDirectory(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "createsite-config-"));
  const originalConfigDirectory = HAXCMS.configDirectory;
  HAXCMS.configDirectory = tmpDir;
  t.after(() => {
    HAXCMS.configDirectory = originalConfigDirectory;
    fs.removeSync(tmpDir);
  });
  return tmpDir;
}

// site zip import on or off for one test (HAXCMS_SITE_ZIP_IMPORT), restored after
function withSiteZipImport(t, on) {
  const before = process.env.HAXCMS_SITE_ZIP_IMPORT;
  if (on) {
    process.env.HAXCMS_SITE_ZIP_IMPORT = "true";
  } else {
    delete process.env.HAXCMS_SITE_ZIP_IMPORT;
  }
  t.after(() => {
    if (typeof before === "undefined") {
      delete process.env.HAXCMS_SITE_ZIP_IMPORT;
    } else {
      process.env.HAXCMS_SITE_ZIP_IMPORT = before;
    }
  });
}

function siteDirectoryFor(machineName) {
  return path.join(testRoot, "_sites", machineName);
}

function readSiteJson(machineName) {
  return JSON.parse(
    fs.readFileSync(
      path.join(siteDirectoryFor(machineName), "site.json"),
      "utf8",
    ),
  );
}

function writeSkeletonFixture(configDir, fileName, skeleton) {
  fs.ensureDirSync(path.join(configDir, "skeletons"));
  fs.writeFileSync(
    path.join(configDir, "skeletons", fileName),
    JSON.stringify(skeleton),
  );
}

const COURSE_START_SKELETON = {
  meta: { machineName: "course-start", name: "Course Start" },
  site: {
    theme: "my-theme",
    license: "by",
    description: "Skeleton <em>description</em>",
    logo: "files/skel-logo.png",
    settings: { lang: "es-ES" },
    platform: { audience: "novice", features: { addPage: false } },
  },
  build: {
    type: "skeleton",
    structure: "from-skeleton",
    items: [
      {
        parent: null,
        title: "Page A",
        template: "html",
        slug: "page-a",
        id: "item-a",
        indent: 0,
        order: 0,
        contents: "<p>custom-element-tag</p>",
      },
    ],
    files: {},
  },
};

function mockThemes(t) {
  t.mock.method(HAXCMS, "getThemes", () => ({
    "my-theme": {
      element: "my-theme",
      name: "My Theme",
      variables: { hexCode: "#112233" },
    },
  }));
}

describe("createSite route handler", () => {
  test("creates a basic site with defaults, git scaffold, and response shape", async (t) => {
    useTempConfigDirectory(t);
    // pin the publishing git config so assertions do not depend on the
    // machine's real config.site.git settings
    const originalGit = HAXCMS.config.site.git;
    HAXCMS.config.site.git = {};
    t.after(() => {
      HAXCMS.config.site.git = originalGit;
    });
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Basic Site", description: "Plain <b>desc</b>" },
      }),
      res,
    );
    assert.equal(res.statusCode, null);
    assert.equal(res.sent.status, 200);
    assert.equal(res.sent.data.metadata.site.name, "basic-site");
    // lang defaults to the system-configured localization default
    const expectedLang =
      (HAXCMS.config.localization &&
        HAXCMS.config.localization.defaultLanguage) ||
      "en-US";
    assert.equal(res.sent.data.metadata.site.settings.lang, expectedLang);
    assert.equal(res.sent.data.metadata.site.settings.publishPagesOn, true);
    assert.equal(res.sent.data.metadata.site.settings.canonical, true);
    assert.equal(res.sent.data.metadata.site.settings.pathauto, true);
    assert.equal(
      res.sent.data.metadata.site.logo,
      "assets/future-traveler.png",
    );
    assert.equal(res.sent.data.metadata.platform.audience, "expert");
    assert.equal(res.sent.data.description, "Plain desc");
    assert.equal(res.sent.link, "/_sites/basic-site/");
    assert.equal(res.sent.id, res.sent.data.id);
    // the real site was created under the isolated root with a saved manifest
    const manifest = readSiteJson("basic-site");
    assert.equal(manifest.metadata.site.settings.lang, expectedLang);
    assert.equal(manifest.metadata.site.logo, "assets/future-traveler.png");
    assert.equal(typeof manifest.metadata.theme.element, "string");
    // no configured git vendor -> an empty publishing scaffold on the manifest
    assert.deepEqual(manifest.metadata.site.git, {});
  });

  test("the answer carries the new site's token, which is stored nowhere", async (t) => {
    useTempConfigDirectory(t);
    const res = stubRes();
    await createSiteRoute(makeReq({ site: { name: "Token Site" } }), res);
    assert.equal(res.sent.status, 200);
    const token = res.sent.data.siteToken;
    const user = HAXCMS.getActiveUserName();
    assert.equal(
      HAXCMS.validateRequestToken(token, `${user}:token-site`),
      true,
    );
    // no other site's token, and no other person's
    assert.equal(
      HAXCMS.validateRequestToken(token, `${user}:basic-site`),
      false,
    );
    assert.equal(
      HAXCMS.validateRequestToken(token, "someone-else:token-site"),
      false,
    );
    assert.equal(
      fs
        .readFileSync(
          path.join(siteDirectoryFor("token-site"), "site.json"),
          "utf8",
        )
        .includes(token),
      false,
    );
  });

  test("the Waypoints the install locks are set on a new site, a bad name reported", async (t) => {
    const configDir = useTempConfigDirectory(t);
    fs.ensureDirSync(path.join(configDir, "settings"));
    fs.writeFileSync(
      path.join(configDir, "settings", "lockedWaypoints.json"),
      JSON.stringify({
        lockedWaypoints: ["gitlab.example.edu#backup", "Not A Name"],
      }),
    );
    const res = stubRes();
    await createSiteRoute(makeReq({ site: { name: "Locked Site" } }), res);
    assert.equal(res.sent.status, 200);
    assert.deepEqual(res.sent.data.warnings, [
      { type: "waypoint", id: "Not A Name", reason: "invalid-name" },
    ]);
    const stored = JSON.parse(
      fs.readFileSync(
        path.join(configDir, "siteData", res.sent.data.id, "publishing.json"),
        "utf8",
      ),
    );
    assert.equal(stored.waypoints.length, 1);
    assert.equal(stored.waypoints[0].waypoint, "gitlab.example.edu#backup");
    assert.equal(stored.waypoints[0].mode, "locked");
    assert.equal(stored.waypoints[0].setBy, "install");
  });

  test("a site domain is written to CNAME and stored on the manifest", async (t) => {
    useTempConfigDirectory(t);
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Vanity Domain", domain: "https://vanity.example.com" },
      }),
      res,
    );
    assert.equal(res.sent.status, 200);
    const siteDirectory = siteDirectoryFor("vanity-domain");
    assert.equal(
      fs.readFileSync(path.join(siteDirectory, "CNAME"), "utf8"),
      "https://vanity.example.com",
    );
    // the schema site block replaces the manifest site metadata, so the
    // domain lives on disk in CNAME, not in the saved site.json
    assert.equal(readSiteJson("vanity-domain").metadata.site.domain, undefined);
  });

  test("an invalid theme answers 400 and creates nothing", async (t) => {
    useTempConfigDirectory(t);
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Theme Rejected", theme: "not-a-real-theme-xyz" },
      }),
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(
      res.body.data.message,
      "Invalid theme supplied for site creation",
    );
  });

  test("a site or build that is not an object answers 400 and creates nothing", async (t) => {
    useTempConfigDirectory(t);
    const before = fs.existsSync(path.join(testRoot, HAXCMS.sitesDirectory))
      ? fs.readdirSync(path.join(testRoot, HAXCMS.sitesDirectory)).sort()
      : [];
    const cases = [
      [{}, "Invalid site payload"],
      [{ site: null }, "Invalid site payload"],
      [{ site: "a-site" }, "Invalid site payload"],
      [{ site: ["a", 1] }, "Invalid site payload"],
      [{ site: { name: "Shape" }, build: "course" }, "Invalid build payload"],
      [{ site: { name: "Shape" }, build: 5 }, "Invalid build payload"],
      [{ site: { name: "Shape" }, build: ["x"] }, "Invalid build payload"],
    ];
    for (const [body, message] of cases) {
      const res = stubRes();
      await createSiteRoute(makeReq(body), res);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.equal(res.body.data.message, message, JSON.stringify(body));
    }
    const after = fs.existsSync(path.join(testRoot, HAXCMS.sitesDirectory))
      ? fs.readdirSync(path.join(testRoot, HAXCMS.sitesDirectory)).sort()
      : [];
    assert.deepEqual(after, before, "no site folder was made");
  });

  test("licenses normalize from codes and creativecommons URLs", async (t) => {
    useTempConfigDirectory(t);
    const res1 = stubRes();
    await createSiteRoute(
      makeReq({ site: { name: "Licensed Site", license: "by-sa" } }),
      res1,
    );
    assert.equal(res1.sent.status, 200);
    assert.equal(res1.sent.data.metadata.site.license, "by-sa");
    assert.equal(readSiteJson("licensed-site").license, "by-sa");
    const res2 = stubRes();
    await createSiteRoute(
      makeReq({
        site: {
          name: "Url Licensed Site",
          license: "https://creativecommons.org/licenses/by-nc/4.0/",
        },
      }),
      res2,
    );
    // URL licenses match the LONGEST supported code whose /licenses/<code>
    // path is a substring, so a by-nc URL is not shadowed by the by prefix
    assert.equal(res2.sent.data.metadata.site.license, "by-nc");
    // an unrecognized license is simply dropped
    const res3 = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Bad Licensed Site", license: "made-up-license" },
      }),
      res3,
    );
    assert.equal(res3.sent.status, 200);
    assert.equal(res3.sent.data.metadata.site.license, undefined);
  });

  test("configured git publishing settings mirror into the site manifest", async (t) => {
    useTempConfigDirectory(t);
    const originalGit = HAXCMS.config.site.git;
    HAXCMS.config.site.git = {
      vendor: "github",
      keySet: "secret-key",
      email: "secret@example.com",
      user: "secret-user",
      branch: "site-branch",
      staticBranch: "site-static",
    };
    t.after(() => {
      HAXCMS.config.site.git = originalGit;
    });
    const res = stubRes();
    await createSiteRoute(
      makeReq({ site: { name: "Git Settings Site" } }),
      res,
    );
    assert.equal(res.sent.status, 200);
    // git publishing details stay on the site manifest, never the response
    const siteGit = readSiteJson("git-settings-site").metadata.site.git;
    assert.equal(siteGit.vendor, "github");
    assert.equal(siteGit.branch, "site-branch");
    assert.equal(siteGit.staticBranch, "site-static");
    assert.equal(siteGit.keySet, undefined);
    assert.equal(siteGit.email, undefined);
    assert.equal(siteGit.user, undefined);
    assert.equal(res.sent.data.metadata.site.git, undefined);
  });

  test("a from-skeleton build resolves by machine name and merges trusted settings", async (t) => {
    const configDir = useTempConfigDirectory(t);
    writeSkeletonFixture(configDir, "course-start.json", COURSE_START_SKELETON);
    mockThemes(t);
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Skeleton Site", license: "made-up-license" },
        build: {
          structure: "from-skeleton",
          skeletonMachineName: "course-start",
        },
      }),
      res,
    );
    assert.equal(res.statusCode, null);
    assert.equal(res.sent.status, 200);
    const manifest = readSiteJson("skeleton-site");
    // trusted settings, platform, logo, description, and license fallback
    assert.equal(manifest.metadata.site.settings.lang, "es-ES");
    assert.equal(manifest.metadata.platform.audience, "novice");
    assert.deepEqual(manifest.metadata.platform.features, { addPage: false });
    assert.equal(manifest.metadata.site.logo, "files/skel-logo.png");
    assert.equal(manifest.description, "Skeleton description");
    assert.equal(manifest.license, "by");
    assert.equal(manifest.metadata.theme.element, "my-theme");
    // the skeleton page was created with its content
    const pagePath = path.join(
      siteDirectoryFor("skeleton-site"),
      "pages",
      "item-a",
      "index.html",
    );
    assert.ok(fs.pathExistsSync(pagePath));
    assert.ok(
      fs.readFileSync(pagePath, "utf8").indexOf("custom-element-tag") !== -1,
    );
    // build provenance is not retained for trusted skeletons
    assert.equal(res.sent.data.metadata.build, undefined);
  });

  // haxtheweb/issues#3542 B3: page history compares the page's .json file,
  // so the site's first commit must carry a Kit page's description there
  // too, or the first edit shows it as newly added. D11: a Kit page has the
  // published, locked and hideInMenu keys.
  test("a Kit page's description is in its .json file from the start", async (t) => {
    const configDir = useTempConfigDirectory(t);
    const skeleton = JSON.parse(JSON.stringify(COURSE_START_SKELETON));
    skeleton.meta.machineName = "described-start";
    skeleton.build.items[0].description =
      "Who writes this <b>blog</b> and why.";
    writeSkeletonFixture(configDir, "described-start.json", skeleton);
    mockThemes(t);
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Described Site" },
        build: {
          structure: "from-skeleton",
          skeletonMachineName: "described-start",
        },
      }),
      res,
    );
    assert.equal(res.sent.status, 200);
    const manifest = readSiteJson("described-site");
    const item = manifest.items.find((i) => i.id === "item-a");
    assert.equal(item.description, "Who writes this blog and why.");
    assert.equal(item.metadata.published, true);
    assert.equal(item.metadata.locked, false);
    assert.equal(item.metadata.hideInMenu, false);
    const sidecar = JSON.parse(
      fs.readFileSync(
        path.join(
          siteDirectoryFor("described-site"),
          "pages",
          "item-a",
          "index.json",
        ),
        "utf8",
      ),
    );
    assert.equal(sidecar.description, "Who writes this blog and why.");
  });

  test("a from-skeleton build falls back to matching a theme machine name", async (t) => {
    useTempConfigDirectory(t);
    mockThemes(t);
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Theme Skeleton Site" },
        build: {
          structure: "from-skeleton",
          skeletonMachineName: "my-theme",
        },
      }),
      res,
    );
    assert.equal(res.statusCode, null);
    assert.equal(res.sent.status, 200);
    const manifest = readSiteJson("theme-skeleton-site");
    assert.equal(manifest.metadata.theme.element, "my-theme");
  });

  test("a from-skeleton build resolves by build.items signature when no machine name is given", async (t) => {
    const configDir = useTempConfigDirectory(t);
    writeSkeletonFixture(configDir, "items-matched.json", {
      meta: { machineName: "items-matched", name: "Items Matched" },
      build: {
        type: "skeleton",
        structure: "from-skeleton",
        items: [
          {
            parent: null,
            title: "Signature Page",
            template: "html",
            slug: "signature-page",
            id: "item-a",
            indent: 0,
            order: 0,
            contents: "<p>from signature skeleton</p>",
          },
        ],
        files: {},
      },
    });
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Signature Site" },
        build: {
          structure: "from-skeleton",
          items: [{ id: "item-a", title: "Request Page" }],
        },
      }),
      res,
    );
    assert.equal(res.statusCode, null);
    assert.equal(res.sent.status, 200);
    const pagePath = path.join(
      siteDirectoryFor("signature-site"),
      "pages",
      "item-a",
      "index.html",
    );
    assert.ok(fs.pathExistsSync(pagePath));
    assert.ok(
      fs.readFileSync(pagePath, "utf8").indexOf("from signature skeleton") !==
        -1,
      "skeleton item content wins over the request items",
    );
  });

  test("an unresolvable skeletonMachineName answers 400", async (t) => {
    useTempConfigDirectory(t);
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Ghost Skeleton Site" },
        build: {
          structure: "from-skeleton",
          skeletonMachineName: "ghost-skeleton",
        },
      }),
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(
      res.body.data.message,
      "Unable to resolve skeletonMachineName for from-skeleton build",
    );
    assert.equal(res.body.data.skeletonMachineName, "ghost-skeleton");
    assert.equal(
      fs.pathExistsSync(siteDirectoryFor("ghost-skeleton-site")),
      false,
    );
  });

  // Kit answers (haxtheweb/issues#3434)
  const KIT_SKELETON = {
    meta: { machineName: "kit-start", name: "Kit Start" },
    site: { theme: "my-theme", description: "A site for {{choices.team}}" },
    build: {
      type: "skeleton",
      structure: "from-skeleton",
      items: [
        {
          id: "home",
          parent: null,
          title: "{{choices.team}} home",
          slug: "home",
          indent: 0,
          order: 0,
          contents: "<p>Welcome, {{choices.team}}</p>",
        },
        {
          id: "news",
          parent: null,
          title: "News",
          slug: "news",
          indent: 0,
          order: 1,
          contents: "<p>News</p>",
        },
      ],
      files: {},
    },
    choices: [
      { id: "team", label: "Team name", type: "text", required: true },
      {
        id: "pages",
        label: "Pages",
        type: "pages",
        options: [{ value: "news", label: "News" }],
        default: ["news"],
      },
    ],
  };

  test("Kit answers fill the skeleton and drop unpicked pages", async (t) => {
    const configDir = useTempConfigDirectory(t);
    writeSkeletonFixture(configDir, "kit-start.json", KIT_SKELETON);
    mockThemes(t);
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Kit Answer Site" },
        build: {
          structure: "from-skeleton",
          skeletonMachineName: "kit-start",
          choices: { team: "R&D <Lab>", pages: [] },
        },
      }),
      res,
    );
    assert.equal(res.statusCode, null);
    assert.equal(res.sent.status, 200);
    const manifest = readSiteJson("kit-answer-site");
    // the description keeps its usual tag stripping
    assert.equal(manifest.description.trim(), "A site for R&D");
    // the news page was left out; the home page title carries the answer
    assert.equal(manifest.items.length, 1);
    assert.equal(manifest.items[0].title.indexOf("{{choices"), -1);
    assert.ok(
      manifest.items[0].title.indexOf("R&D") === 0,
      manifest.items[0].title,
    );
    const page = fs.readFileSync(
      path.join(
        siteDirectoryFor("kit-answer-site"),
        manifest.items[0].location,
      ),
      "utf8",
    );
    assert.ok(page.indexOf("Welcome, R&amp;D &lt;Lab&gt;") !== -1, page);
    assert.ok(page.indexOf("{{choices") === -1);
  });

  test("a missing required Kit answer answers 400 before anything is written", async (t) => {
    const configDir = useTempConfigDirectory(t);
    writeSkeletonFixture(configDir, "kit-start.json", KIT_SKELETON);
    mockThemes(t);
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Kit Missing Site" },
        build: { structure: "from-skeleton", skeletonMachineName: "kit-start" },
      }),
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, 'Choice "team" is required');
    assert.equal(res.body.data.choice, "team");
    assert.equal(
      fs.pathExistsSync(siteDirectoryFor("kit-missing-site")),
      false,
    );
  });

  test("build.files entries are ingested, linked to pages, and skipped entries warn", async (t) => {
    const configDir = useTempConfigDirectory(t);
    // stage a real PNG inside the bulk-import staging root
    const stagingRoot = path.join(configDir, "tmp", "imports");
    fs.ensureDirSync(stagingRoot);
    const stagedPath = path.join(stagingRoot, "staged-hero.png");
    fs.writeFileSync(stagedPath, PNG_1X1);
    // remote download that fails to fetch -> skipped with a warning
    safeFetchFixture = { ok: false };
    t.after(() => {
      safeFetchFixture = null;
    });
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Files Site" },
        build: {
          structure: "import",
          items: [
            {
              parent: null,
              title: "Page",
              template: "html",
              slug: "page",
              id: "item-a",
              indent: 0,
              order: 0,
              contents: '<p>text</p><img src="files/hero.png">',
            },
          ],
          files: {
            "../escape.png": "https://down.example.com/escape.png",
            "files/evil.exe": "https://down.example.com/evil.exe",
            "files/remote.png": "https://down.example.com/remote.png",
            "files/hero.png": stagedPath,
          },
        },
      }),
      res,
    );
    assert.equal(res.statusCode, null);
    assert.equal(res.sent.status, 200);
    const siteDirectory = siteDirectoryFor("files-site");
    // the staged file was moved into the site and registered
    assert.ok(fs.pathExistsSync(path.join(siteDirectory, "files", "hero.png")));
    // skipped entries are surfaced as warnings, never fatal
    assert.deepEqual(
      res.sent.data.warnings.map((warning) => warning.reason).sort(),
      [
        "Disallowed file extension in build.files",
        "Invalid file name in build.files",
        "Remote file could not be downloaded",
      ].sort(),
    );
    // the referencing page is linked to the file entity by uuid
    const manifest = readSiteJson("files-site");
    const page = manifest.items.filter((item) => item.id === "item-a")[0];
    assert.equal(page.metadata.files.length, 1);
    assert.equal(typeof page.metadata.files[0], "string");
  });

  test("build.siteFiles downloads are extension/path/content-type gated", async (t) => {
    useTempConfigDirectory(t);
    withSiteZipImport(t, false);
    let fetchCount = 0;
    safeFetchFixture = (url) => {
      fetchCount++;
      if (url === "https://cdn.example.com/bad.png") {
        return {
          ok: true,
          headers: new Map([["content-type", "text/html"]]),
          text: async () => "not really a png",
        };
      }
      if (url === "https://cdn.example.com/not-ok.css") {
        return { ok: false };
      }
      if (url === "https://cdn.example.com/good.js") {
        return {
          ok: true,
          headers: new Map([["content-type", "text/plain"]]),
          text: async () => "console.log(1)",
        };
      }
      return {
        ok: true,
        headers: new Map([["content-type", "text/css"]]),
        text: async () => "body { color: red; }",
      };
    };
    t.after(() => {
      safeFetchFixture = null;
    });
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Site Files Site" },
        build: {
          siteFiles: {
            "custom/build/custom.css": "https://cdn.example.com/theme.css",
            "custom/bad.png": "https://cdn.example.com/bad.png",
            "custom/good.js": "https://cdn.example.com/good.js",
            "custom/not-ok.css": "https://cdn.example.com/not-ok.css",
            "custom/../escape.css": "https://cdn.example.com/escape.css",
            "custom/nonstring.css": 42,
            // theme/ is not a siteFiles target (haxtheweb/issues#3337)
            "theme/theme.css": "https://cdn.example.com/theme.css",
            // browser-renderable markup is never fetched into the site tree
            "custom/page.html": "https://cdn.example.com/page.html",
            "custom/page.htm": "https://cdn.example.com/page.htm",
            "custom/logo.svg": "https://cdn.example.com/logo.svg",
            "custom/feed.xml": "https://cdn.example.com/feed.xml",
          },
        },
      }),
      res,
    );
    assert.equal(res.statusCode, null);
    assert.equal(res.sent.status, 200);
    const siteDirectory = siteDirectoryFor("site-files-site");
    assert.ok(
      fs.pathExistsSync(
        path.join(siteDirectory, "custom", "build", "custom.css"),
      ),
    );
    // the site's own JavaScript is not written while site zip import is off
    assert.equal(
      fs.pathExistsSync(path.join(siteDirectory, "custom", "good.js")),
      false,
    );
    // mismatched content-type and failed responses write nothing
    assert.equal(
      fs.pathExistsSync(path.join(siteDirectory, "custom", "bad.png")),
      false,
    );
    assert.equal(
      fs.pathExistsSync(path.join(siteDirectory, "custom", "not-ok.css")),
      false,
    );
    assert.equal(fs.pathExistsSync(path.join(siteDirectory, "theme")), false);
    assert.equal(
      fs.pathExistsSync(path.join(siteDirectory, "custom", "page.html")),
      false,
    );
    // unsafe paths, theme/, markup, non-string URLs and the refused script
    // are skipped before any fetch
    assert.equal(fetchCount, 3);
  });
  // Security (SEC-UPLOAD): the site's own JavaScript takes one rule whether it
  // comes staged from a site zip or from a URL
  test("a script in build.siteFiles from a URL is fetched and written only while site zip import is on", async (t) => {
    useTempConfigDirectory(t);
    const fetched = [];
    safeFetchFixture = (url) => {
      fetched.push(url);
      return {
        ok: true,
        headers: new Map([["content-type", "text/javascript"]]),
        text: async () => "export class GeoTheme {}",
      };
    };
    t.after(() => {
      safeFetchFixture = null;
    });
    const build = () => ({
      siteFiles: {
        "custom/build/custom.es6.js": "https://cdn.example.com/custom.es6.js",
        "custom/extra.JS": "https://cdn.example.com/extra.js",
      },
    });
    const customBuild = (name) =>
      fs
        .readFileSync(
          path.join(siteDirectoryFor(name), "custom", "build", "custom.es6.js"),
          "utf8",
        )
        .trim();

    // off: neither script is fetched, and the custom theme is not selected
    withSiteZipImport(t, false);
    let res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Url Script Off", theme: "custom-geocities-theme" },
        build: build(),
      }),
      res,
    );
    assert.equal(res.sent.status, 200);
    assert.deepEqual(fetched, []);
    assert.equal(
      customBuild("url-script-off"),
      "// custom comment script here",
    );
    assert.equal(
      fs.pathExistsSync(
        path.join(siteDirectoryFor("url-script-off"), "custom", "extra.JS"),
      ),
      false,
    );
    assert.equal(
      readSiteJson("url-script-off").metadata.theme.element,
      HAXCMS.HAXCMS_DEFAULT_THEME,
    );

    // on: both are written and the theme in the custom build is selected
    process.env.HAXCMS_SITE_ZIP_IMPORT = "true";
    res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Url Script On", theme: "custom-geocities-theme" },
        build: build(),
      }),
      res,
    );
    assert.equal(res.sent.status, 200);
    assert.equal(fetched.length, 2);
    assert.equal(customBuild("url-script-on"), "export class GeoTheme {}");
    assert.ok(
      fs.pathExistsSync(
        path.join(siteDirectoryFor("url-script-on"), "custom", "extra.JS"),
      ),
    );
    assert.equal(
      readSiteJson("url-script-on").metadata.theme.element,
      "custom-geocities-theme",
    );
  });
  test("the hax CLI keeps a script in build.siteFiles from a URL (hax site --import-site)", async (t) => {
    useTempConfigDirectory(t);
    withSiteZipImport(t, false);
    safeFetchFixture = {
      ok: true,
      headers: new Map([["content-type", "text/javascript"]]),
      text: async () => "export class GeoTheme {}",
    };
    const middleware = process.env.haxcms_middleware;
    process.env.haxcms_middleware = "node-cli";
    t.after(() => {
      safeFetchFixture = null;
      if (typeof middleware === "undefined") {
        delete process.env.haxcms_middleware;
      } else {
        process.env.haxcms_middleware = middleware;
      }
    });
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Cli Url Script" },
        build: {
          siteFiles: {
            "custom/build/custom.es6.js":
              "https://cdn.example.com/custom.es6.js",
          },
        },
      }),
      res,
    );
    assert.equal(res.sent.status, 200);
    assert.equal(
      fs.readFileSync(
        path.join(
          siteDirectoryFor("cli-url-script"),
          "custom",
          "build",
          "custom.es6.js",
        ),
        "utf8",
      ),
      "export class GeoTheme {}",
    );
  });
  test("a staged custom build from a site zip is written only while site zip import is on", async (t) => {
    const configDir = useTempConfigDirectory(t);
    const {
      stageFileBuffer,
      getBulkImportStagingRoot,
    } = require("../../src/lib/stageRemoteFile.js");
    const before = process.env.HAXCMS_SITE_ZIP_IMPORT;
    t.after(() => {
      if (typeof before === "undefined") {
        delete process.env.HAXCMS_SITE_ZIP_IMPORT;
      } else {
        process.env.HAXCMS_SITE_ZIP_IMPORT = before;
      }
    });
    const stage = () =>
      stageFileBuffer(
        Buffer.from("export class GeoTheme {}"),
        getBulkImportStagingRoot(),
        0,
        "custom.es6.js",
      );
    // off: the staged file is not written
    delete process.env.HAXCMS_SITE_ZIP_IMPORT;
    const offStaged = stage();
    let res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Zip Off Site" },
        build: { siteFiles: { "custom/build/custom.es6.js": offStaged } },
      }),
      res,
    );
    assert.equal(res.sent.status, 200);
    assert.equal(
      fs
        .readFileSync(
          path.join(
            siteDirectoryFor("zip-off-site"),
            "custom",
            "build",
            "custom.es6.js",
          ),
          "utf8",
        )
        .trim(),
      "// custom comment script here",
    );
    // on: written, and the staged copy is removed
    process.env.HAXCMS_SITE_ZIP_IMPORT = "true";
    const onStaged = stage();
    res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Zip On Site" },
        build: {
          siteFiles: {
            "custom/build/custom.es6.js": onStaged,
            // a path outside the staging root is never read
            "custom/build/other.js": path.join(
              configDir,
              "..",
              "not-staged.js",
            ),
          },
        },
      }),
      res,
    );
    assert.equal(res.sent.status, 200);
    assert.equal(
      fs.readFileSync(
        path.join(
          siteDirectoryFor("zip-on-site"),
          "custom",
          "build",
          "custom.es6.js",
        ),
        "utf8",
      ),
      "export class GeoTheme {}",
    );
    assert.equal(fs.pathExistsSync(onStaged), false);
    assert.equal(
      fs.pathExistsSync(
        path.join(
          siteDirectoryFor("zip-on-site"),
          "custom",
          "build",
          "other.js",
        ),
      ),
      false,
    );
  });
  test("a theme in the site custom build is selected when that build is written (handoff)", async (t) => {
    useTempConfigDirectory(t);
    const {
      stageFileBuffer,
      getBulkImportStagingRoot,
    } = require("../../src/lib/stageRemoteFile.js");
    const before = process.env.HAXCMS_SITE_ZIP_IMPORT;
    t.after(() => {
      if (typeof before === "undefined") {
        delete process.env.HAXCMS_SITE_ZIP_IMPORT;
      } else {
        process.env.HAXCMS_SITE_ZIP_IMPORT = before;
      }
    });
    process.env.HAXCMS_SITE_ZIP_IMPORT = "true";
    const staged = stageFileBuffer(
      Buffer.from("export class GeoTheme {}"),
      getBulkImportStagingRoot(),
      0,
      "custom.es6.js",
    );
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Geo Custom Theme", theme: "custom-geocities-theme" },
        build: { siteFiles: { "custom/build/custom.es6.js": staged } },
      }),
      res,
    );
    assert.equal(res.sent.status, 200);
    const theme = readSiteJson("geo-custom-theme").metadata.theme;
    // what `hax site --theme custom-geocities-theme` writes
    assert.equal(theme.element, "custom-geocities-theme");
    assert.equal(theme.path, "./custom/build/custom.es6.js");
    assert.equal(theme.name, "CustomGeocitiesTheme");
    assert.equal(typeof theme.variables.hexCode, "string");
    assert.equal(
      res.sent.data.metadata.theme.element,
      "custom-geocities-theme",
    );
  });

  test("a custom theme whose build is not written falls back to the default theme", async (t) => {
    useTempConfigDirectory(t);
    const {
      stageFileBuffer,
      getBulkImportStagingRoot,
    } = require("../../src/lib/stageRemoteFile.js");
    const before = process.env.HAXCMS_SITE_ZIP_IMPORT;
    t.after(() => {
      if (typeof before === "undefined") {
        delete process.env.HAXCMS_SITE_ZIP_IMPORT;
      } else {
        process.env.HAXCMS_SITE_ZIP_IMPORT = before;
      }
    });
    // site zip import off: the staged build is never written
    delete process.env.HAXCMS_SITE_ZIP_IMPORT;
    const staged = stageFileBuffer(
      Buffer.from("export class GeoTheme {}"),
      getBulkImportStagingRoot(),
      0,
      "custom.es6.js",
    );
    const res = stubRes();
    await createSiteRoute(
      makeReq({
        site: { name: "Geo Not Written", theme: "custom-geocities-theme" },
        build: { siteFiles: { "custom/build/custom.es6.js": staged } },
      }),
      res,
    );
    assert.equal(res.sent.status, 200);
    const theme = readSiteJson("geo-not-written").metadata.theme;
    assert.equal(theme.element, HAXCMS.HAXCMS_DEFAULT_THEME);
    assert.notEqual(theme.path, "./custom/build/custom.es6.js");
    assert.equal(
      res.sent.data.metadata.theme.element,
      HAXCMS.HAXCMS_DEFAULT_THEME,
    );
  });

  test("an unknown theme without a custom build, or not a custom element name, still answers 400", async (t) => {
    useTempConfigDirectory(t);
    for (const body of [
      // a custom build, but the theme is not a custom element name
      {
        site: { name: "Bad Element A", theme: "notadash" },
        build: {
          siteFiles: {
            "custom/build/custom.es6.js": "https://example.com/c.js",
          },
        },
      },
      {
        site: { name: "Bad Element B", theme: '"><script>' },
        build: {
          siteFiles: {
            "custom/build/custom.es6.js": "https://example.com/c.js",
          },
        },
      },
      // other custom files are not the custom build
      {
        site: { name: "Bad Element C", theme: "geo-theme" },
        build: {
          siteFiles: { "custom/build/other.js": "https://example.com/c.js" },
        },
      },
    ]) {
      const res = stubRes();
      await createSiteRoute(makeReq(body), res);
      assert.equal(res.statusCode, 400, body.site.name);
      assert.equal(
        res.body.data.message,
        "Invalid theme supplied for site creation",
      );
    }
  });

  test("normalizeSiteFilePath allows only non-markup custom/ assets", () => {
    const normalize = createSiteRoute.normalizeSiteFilePath;
    assert.equal(
      normalize("custom/build/custom.es6.js"),
      "custom/build/custom.es6.js",
    );
    assert.equal(
      normalize("custom\\build\\custom.css"),
      "custom/build/custom.css",
    );
    for (const rejected of [
      "theme/theme.css",
      "theme/theme.html",
      "customx/a.js",
      "custom/x.html",
      "custom/x.HTM",
      "custom/x.xhtml",
      "custom/x.xml",
      "custom/x.svg",
      "custom/x.php",
      "custom//x.css",
      "files/x.png",
    ]) {
      assert.equal(normalize(rejected), null, rejected);
    }
  });
  test("theme edits on one site never leak into the next createSite (regions)", async (t) => {
    useTempConfigDirectory(t);
    const saveAppearanceSettings = require("../../src/siteRoutes/v1/routes/saveAppearanceSettings.js");
    const defaultTheme = HAXCMS.HAXCMS_DEFAULT_THEME;
    const configTheme = HAXCMS.getThemes()[defaultTheme];
    assert.equal(typeof configTheme, "object");
    assert.equal(
      Object.prototype.hasOwnProperty.call(configTheme, "regions"),
      false,
    );
    // an appearance save on another site (it no longer writes a regions map,
    // haxtheweb/issues#3408, but the theme it copies must still be its own)
    const otherSite = {
      manifest: {
        metadata: {
          site: { name: "other", settings: {} },
          theme: {},
          platform: {},
        },
        async save() {},
      },
      async gitCommit() {},
      async rebuildManagedFiles() {},
      updateAlternateFormats() {},
    };
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
    t.mock.method(HAXCMS, "loadSite", async () => otherSite);
    const appearanceRes = stubRes();
    await saveAppearanceSettings(
      {
        headers: { "x-haxcms-site-token": "token" },
        haxcmsSiteApiAuth: {
          authenticated: true,
          securityLevel: "authenticated-site",
          userName: "tester",
          siteName: "other",
        },
        body: {
          site: { name: "other" },
          manifest: {
            theme: { "manifest-metadata-theme-element": defaultTheme },
          },
        },
      },
      appearanceRes,
    );
    assert.equal(
      appearanceRes.statusCode,
      null,
      JSON.stringify(appearanceRes.body),
    );
    assert.equal(otherSite.manifest.metadata.theme.regions, undefined);
    // the shared theme registry entry is untouched
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        HAXCMS.getThemes()[defaultTheme],
        "regions",
      ),
      false,
    );
    t.mock.restoreAll();
    const originalGit = HAXCMS.config.site.git;
    HAXCMS.config.site.git = {};
    t.after(() => {
      HAXCMS.config.site.git = originalGit;
    });
    const res = stubRes();
    await createSiteRoute(
      makeReq({ site: { name: "After Appearance", description: "d" } }),
      res,
    );
    assert.equal(res.sent.status, 200);
    // a default createSite writes no regions, same as haxcms-php
    const manifest = readSiteJson("after-appearance");
    assert.equal(
      Object.prototype.hasOwnProperty.call(manifest.metadata.theme, "regions"),
      false,
    );
  });

  test("site.title sets the site title; markup is removed and a blank title keeps the name", async (t) => {
    useTempConfigDirectory(t);
    const originalGit = HAXCMS.config.site.git;
    HAXCMS.config.site.git = {};
    t.after(() => {
      HAXCMS.config.site.git = originalGit;
    });
    const res = stubRes();
    await createSiteRoute(
      makeReq({ site: { name: "night-draft", title: "Night <b>Draft</b>" } }),
      res,
    );
    assert.equal(res.sent.status, 200);
    assert.equal(res.sent.data.title, "Night Draft");
    assert.equal(readSiteJson("night-draft").title, "Night Draft");
    // blank (after markup is removed) or not text: the machine name, as before
    for (const [name, title] of [
      ["blank-title", "  <i></i> "],
      ["null-title", "null"],
      ["object-title", { text: "x" }],
    ]) {
      const blank = stubRes();
      await createSiteRoute(
        makeReq({ site: { name: name, title: title } }),
        blank,
      );
      assert.equal(blank.sent.status, 200);
      assert.equal(readSiteJson(name).title, name);
    }
  });
});
