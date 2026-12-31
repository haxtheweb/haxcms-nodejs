"use strict";

// Unit tests for the HAXCMSSite surface of src/lib/HAXCMS.js: site creation
// build variants, loading, git operations, alternate-format generation, site
// metadata rendering, node field schema cascade, and the settings forms.
//
// A temp runtime with a seeded _config (marked with .isHAXcmsConfig) is created
// and cwd moved into it BEFORE the first require so config discovery and all
// site writes stay inside the temp tree. Sites are created with the real
// HAXCMS.createSite / HAXCMSSite.newSite code paths (real file copies, real
// git init/commit via GitPlus).
//
// Constraints honored: CommonJS (.cjs), require(), globalThis (not window), NO
// optional chaining (explicit && guards), node:test + node:assert/strict.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const util = require("node:util");
const childProcess = require("node:child_process");
const sharp = require("sharp");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const BOILERPLATE_SYSTEMSETUP = path.join(
  REPO_ROOT,
  "src",
  "boilerplate",
  "systemsetup",
);
const execFile = util.promisify(childProcess.execFile);

const TEST_USER_NAME = "unit-ops-user";
const TEST_USER_PASSWORD = "unit-ops-pass";
const GIT_AUTHOR_NAME = "HAXcms Unit Ops";
const GIT_AUTHOR_EMAIL = "unit-ops@local.invalid";

const originalCwd = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-unit-ops-"));
const runtimeRoot = path.join(tempRoot, "runtime");
const configRoot = path.join(runtimeRoot, "_config");
const sitesRoot = path.join(runtimeRoot, "_sites");

function seedRuntimeConfig() {
  fs.ensureDirSync(configRoot);
  fs.writeFileSync(path.join(configRoot, ".isHAXcmsConfig"), "");
  const seedFiles = [
    "config.json",
    "my-custom-elements.js",
    "userData.json",
    "config.php",
    ".htaccess",
    ".user-files-htaccess",
  ];
  for (let i = 0; i < seedFiles.length; i++) {
    fs.copySync(
      path.join(BOILERPLATE_SYSTEMSETUP, seedFiles[i]),
      path.join(configRoot, seedFiles[i]),
    );
  }
  fs.ensureDirSync(path.join(configRoot, "tmp"));
  fs.ensureDirSync(path.join(configRoot, "cache"));
  fs.ensureDirSync(path.join(configRoot, "user"));
  fs.ensureDirSync(path.join(configRoot, "user", "files"));
  fs.ensureDirSync(path.join(configRoot, "user", "skeletons"));
  fs.ensureDirSync(path.join(configRoot, "skeletons"));
  fs.ensureDirSync(path.join(configRoot, "settings"));
  fs.ensureDirSync(path.join(configRoot, "node_modules"));
}

fs.ensureDirSync(sitesRoot);
seedRuntimeConfig();
fs.writeFileSync(
  path.join(configRoot, ".user"),
  JSON.stringify(
    { name: TEST_USER_NAME, password: TEST_USER_PASSWORD },
    null,
    2,
  ),
);

process.chdir(runtimeRoot);
// HAXCMS.js mixes string concat (HAXCMS_ROOT + sitesDirectory) and path.join,
// so the root env var must carry a trailing slash (mirrors the e2e harness).
process.env.HAXCMS_ROOT = runtimeRoot + "/";
process.env.GIT_AUTHOR_NAME = GIT_AUTHOR_NAME;
process.env.GIT_AUTHOR_EMAIL = GIT_AUTHOR_EMAIL;
process.env.GIT_COMMITTER_NAME = GIT_AUTHOR_NAME;
process.env.GIT_COMMITTER_EMAIL = GIT_AUTHOR_EMAIL;

const {
  HAXCMS,
  HAXCMSSite,
  clearManagedFilesCurrentCache,
  systemStructureContext,
} = require("../../src/lib/HAXCMS.js");
const JSONOutlineSchema = require("../../src/lib/JSONOutlineSchema.js");
const managedFilesStamp = require("../../src/lib/managedFilesStamp.js");

async function runGitCommand(siteName, args) {
  const result = await execFile("git", ["--no-pager"].concat(args), {
    cwd: path.join(sitesRoot, siteName),
    maxBuffer: 1024 * 1024,
  });
  return String(result.stdout || "").trim();
}

test.after(() => {
  process.chdir(originalCwd);
  delete process.env.HAXCMS_ROOT;
  fs.removeSync(tempRoot);
});

test("harness writes into a trailing-slash HAXCMS_ROOT", () => {
  assert.ok(process.env.HAXCMS_ROOT.endsWith("/"));
  assert.equal(HAXCMS.HAXCMS_ROOT, runtimeRoot + "/");
});

// ---------------------------------------------------------------------------
// site creation build variants
// ---------------------------------------------------------------------------
test("createSite builds a default site with the default-starter page, managed files, and a git repo", async () => {
  const site = await HAXCMS.createSite("unit-site");
  assert.ok(site);
  assert.equal(site.manifest.metadata.site.name, "unit-site");
  // with no build, the site starts with the default-starter skeleton's page
  assert.equal(site.manifest.items.length, 1);
  assert.equal(site.manifest.items[0].title, "Home");
  assert.equal(site.manifest.items[0].slug, "home");
  assert.equal(site.manifest.items[0].metadata.published, true);
  // a page that brought no files has no files list, the same as haxcms-php
  assert.equal(site.manifest.items[0].metadata.files, undefined);
  const homeHtml = fs.readFileSync(
    path.join(sitesRoot, "unit-site", site.manifest.items[0].location),
    "utf8",
  );
  assert.ok(homeHtml.indexOf("Edit this page to get started") !== -1);
  assert.ok(site.manifest.metadata.site.created > 0);
  assert.ok(site.manifest.metadata.site.updated > 0);
  assert.equal(site.manifest.metadata.site.settings.pathauto, true);
  const siteDir = path.join(sitesRoot, "unit-site");
  assert.ok(fs.statSync(path.join(siteDir, ".git")).isDirectory());
  assert.ok(fs.statSync(path.join(siteDir, "index.html")).isFile());
  assert.ok(fs.statSync(path.join(siteDir, "build.js")).isFile());
  assert.ok(fs.statSync(path.join(siteDir, "robots.txt")).isFile());
  assert.ok(
    fs
      .statSync(
        path.join(siteDir, "pages", site.manifest.items[0].id, "index.html"),
      )
      .isFile(),
  );
});

test("createSite builds a 6-week course with a welcome page and six lessons", async () => {
  const site = await HAXCMS.createSite("unit-course6w", null, null, {
    structure: "course",
    type: "6w",
  });
  assert.ok(site);
  assert.equal(site.manifest.items.length, 7);
  assert.equal(site.manifest.items[6].title, "Lesson 6");
  assert.equal(site.manifest.items[6].slug, "lesson-6");
});

test("createSite builds a course from imported docx-style items", async () => {
  const site = await HAXCMS.createSite("unit-coursedocx", null, null, {
    structure: "course",
    type: "docx import",
    items: [
      {
        parent: null,
        title: "Imported One",
        slug: "imported-one",
        id: "imported-one",
        indent: 0,
        contents: "<p>imported content one</p>",
        order: 1,
        metadata: { tags: "imported" },
      },
    ],
  });
  assert.ok(site);
  assert.equal(site.manifest.items.length, 2);
  assert.equal(site.manifest.items[1].title, "Imported One");
  assert.ok(
    fs
      .readFileSync(
        path.join(
          sitesRoot,
          "unit-coursedocx",
          "pages",
          "imported-one",
          "index.html",
        ),
        "utf8",
      )
      .indexOf("imported content one") !== -1,
  );
});

test("createSite builds a blog, website, collection, and training structure", async () => {
  const blog = await HAXCMS.createSite("unit-blog", null, null, {
    structure: "blog",
  });
  assert.equal(blog.manifest.items.length, 3);
  assert.equal(blog.manifest.items[2].slug, "meet-the-author");
  const website = await HAXCMS.createSite("unit-website", null, null, {
    structure: "website",
    type: "personal",
  });
  assert.equal(website.manifest.items.length, 1);
  assert.equal(website.manifest.items[0].slug, "home");
  const collection = await HAXCMS.createSite("unit-collection", null, null, {
    structure: "collection",
  });
  assert.equal(collection.manifest.items[0].slug, "home");
  assert.equal(
    collection.manifest.items[0].location.indexOf("pages/") === 0,
    true,
  );
  const training = await HAXCMS.createSite("unit-training", null, null, {
    structure: "training",
  });
  assert.equal(training.manifest.items[0].slug, "start");
});

test("createSite builds portfolio structures for art and default types", async () => {
  const art = await HAXCMS.createSite("unit-portfolio-art", null, null, {
    structure: "portfolio",
    type: "art",
  });
  assert.equal(art.manifest.items.length, 3);
  assert.equal(art.manifest.items[2].slug, "meet-the-artist");
  const business = await HAXCMS.createSite("unit-portfolio-biz", null, null, {
    structure: "portfolio",
    type: "business",
  });
  assert.equal(business.manifest.items.length, 3);
  assert.equal(business.manifest.items[2].slug, "meet-the-author");
});

test("createSite builds from a skeleton / import item schema", async () => {
  const site = await HAXCMS.createSite("unit-import", null, null, {
    structure: "from-skeleton",
    items: [
      {
        parent: null,
        title: "Skeleton Root",
        slug: "skeleton-root",
        id: "skeleton-root",
        indent: 0,
        content: "<p>skeleton root content</p>",
        order: 0,
      },
      {
        parent: "skeleton-root",
        title: "Skeleton Child",
        slug: "skeleton-child",
        id: "skeleton-child",
        indent: 1,
        contents: "<p>skeleton child content</p>",
        order: 0,
      },
    ],
  });
  assert.ok(site);
  assert.equal(site.manifest.items.length, 2);
  assert.equal(site.manifest.items[1].parent, "skeleton-root");
  assert.equal(site.manifest.items[1].indent, 1);
});

test("createSite deduplicates a colliding site name with a numeric suffix", async () => {
  const first = await HAXCMS.createSite("unit-dup");
  assert.ok(first);
  const second = await HAXCMS.createSite("unit-dup");
  assert.ok(second);
  assert.equal(second.manifest.metadata.site.name, "unit-dup-1");
  assert.ok(fs.statSync(path.join(sitesRoot, "unit-dup-1")).isDirectory());
});

test("createSite derives the github.io domain from git details and writes a CNAME for a custom domain", async () => {
  // git details without a url get replaced by config.site.git, so carry a
  // url through for the github.io derivation to fire
  const ghPages = await HAXCMS.createSite("unit-github", null, {
    user: "unit-org",
    url: "git@github.com:unit-org/unit-github.git",
  });
  assert.equal(
    ghPages.manifest.metadata.site.domain,
    "https://unit-org.github.io/unit-github",
  );
  const custom = await HAXCMS.createSite(
    "unit-cname",
    "https://custom.example",
  );
  assert.equal(custom.manifest.metadata.site.domain, "https://custom.example");
  assert.equal(
    fs.readFileSync(path.join(sitesRoot, "unit-cname", "CNAME"), "utf8"),
    "https://custom.example",
  );
});

test("createSite tolerates git details that only carry a remote url", async () => {
  const remote = await HAXCMS.createSite("unit-remote", null, {
    url: "git@github.com:unit-org/unit-remote.git",
  });
  assert.ok(remote);
  assert.equal(remote.manifest.metadata.site.domain, null);
});

// ---------------------------------------------------------------------------
// loading
// ---------------------------------------------------------------------------
test("loadSite loads an existing site from the file system", async () => {
  const site = await HAXCMS.loadSite("unit-site");
  assert.ok(site);
  assert.equal(site.manifest.metadata.site.name, "unit-site");
  assert.equal(site.name, "unit-site");
  assert.equal(site.basePath, "/_sites/");
  assert.ok(
    site.siteDirectory.indexOf(path.join(sitesRoot, "unit-site")) !== -1,
  );
});

test("loadSite returns false for a missing site and creates on request", async () => {
  assert.equal(await HAXCMS.loadSite("unit-missing-site"), false);
  const created = await HAXCMS.loadSite("unit-created-site", true);
  assert.ok(created);
  assert.equal(created.manifest.metadata.site.name, "unit-created-site");
});

test("systemStructureContext loads a single-site directory and returns null elsewhere", async () => {
  const single = await systemStructureContext(
    path.join(sitesRoot, "unit-site"),
  );
  assert.ok(single);
  assert.equal(single.manifest.metadata.site.name, "unit-site");
  assert.equal(
    await systemStructureContext(path.join(sitesRoot, "unit-not-a-site")),
    null,
  );
});

test("HAXCMSSite.load and loadSingle hydrate the manifest directly", async () => {
  const loaded = new HAXCMSSite();
  await loaded.load(sitesRoot, "/_sites/", "unit-site");
  assert.equal(loaded.manifest.metadata.site.name, "unit-site");
  assert.equal(loaded.name, "unit-site");
  const single = new HAXCMSSite();
  await single.loadSingle(path.join(sitesRoot, "unit-site"));
  assert.equal(single.manifest.metadata.site.name, "unit-site");
  assert.equal(single.basePath, "/");
});

// ---------------------------------------------------------------------------
// git operations
// ---------------------------------------------------------------------------
test("gitCommit commits site changes and reports success", async () => {
  const site = await HAXCMS.loadSite("unit-site");
  fs.writeFileSync(
    path.join(site.siteDirectory, "unit-commit-marker.txt"),
    "marker",
  );
  const result = await site.gitCommit("Unit commit: add marker");
  assert.equal(result, true);
  const log = await runGitCommand("unit-site", ["log", "-1", "--pretty=%s"]);
  // git-interface quotes the -m message, so the stored subject keeps quotes
  assert.ok(log.indexOf("Unit commit: add marker") !== -1);
});

test("gitCommit sanitizes hostile commit messages", async () => {
  const site = await HAXCMS.loadSite("unit-site");
  fs.writeFileSync(
    path.join(site.siteDirectory, "unit-commit-marker.txt"),
    "marker2",
  );
  const result = await site.gitCommit("bad'quote\"quote\\back");
  assert.equal(result, true);
  const log = await runGitCommand("unit-site", ["log", "-1", "--pretty=%s"]);
  // quotes remain in the stored subject because git-interface quotes -m,
  // so only the sanitized body itself is asserted here
  assert.ok(log.indexOf("badquotequoteback") !== -1);
  assert.ok(log.indexOf("'quote") === -1);
  assert.ok(log.indexOf("\\back") === -1);
});

test("gitCommit attempts a branch checkout and push when autoPush is configured", async () => {
  const site = await HAXCMS.loadSite("unit-site");
  site.manifest.metadata.site.git = {
    autoPush: true,
    branch: "unit-branch",
  };
  fs.writeFileSync(
    path.join(site.siteDirectory, "unit-commit-marker.txt"),
    "marker3",
  );
  // push has no remote configured, so the attempt fails internally but the
  // wrapper still resolves true (all git failures are caught)
  assert.equal(await site.gitCommit("Auto push attempt"), true);
  delete site.manifest.metadata.site.git;
});

test("gitRevert, gitPush, gitSetRemote, and gitTest resolve without throwing", async () => {
  const site = await HAXCMS.loadSite("unit-site");
  assert.equal(await site.gitRevert(1), true);
  assert.equal(await site.gitPush(), true);
  assert.equal(
    await site.gitSetRemote({ url: "git@github.com:unit-org/none.git" }),
    true,
  );
  const version = await site.gitTest();
  assert.ok(String(version).indexOf("git version") !== -1);
});

// ---------------------------------------------------------------------------
// addPage / node mutation helpers
// ---------------------------------------------------------------------------
test("addPage creates pages with parent, template, order, indent, and metadata", async () => {
  const site = await HAXCMS.loadSite("unit-site");
  const rootPage = site.manifest.items[0];
  const child = await site.addPage(
    rootPage,
    "Child Page",
    "lesson",
    "child-page",
    null,
    null,
    "<p>child body</p>",
    0,
    { tags: "child" },
  );
  assert.ok(child);
  assert.equal(child.parent, rootPage.id);
  assert.equal(child.indent, rootPage.indent + 1);
  assert.equal(child.order, 0);
  assert.equal(child.slug, "child-page");
  // save() normalizes tags to the canonical array form
  assert.deepEqual(child.metadata.tags, ["child"]);
  assert.ok(
    fs
      .statSync(path.join(site.siteDirectory, "pages", child.id, "index.html"))
      .isFile(),
  );
  const stringParentChild = await site.addPage(
    rootPage.id,
    "String Parent Page",
    "default",
    "string-parent",
    null,
    3,
    "<p>body</p>",
    4,
  );
  assert.equal(stringParentChild.parent, rootPage.id);
  assert.equal(stringParentChild.indent, 3);
  assert.equal(stringParentChild.order, 4);
  const topPage = await site.addPage(null, "Top Page", "glossary", "top-page");
  assert.equal(topPage.parent, null);
  assert.equal(topPage.indent, 0);
  const htmlPage = await site.addPage(
    null,
    "HTML Page",
    "html",
    "html-page",
    null,
    null,
    "<p>raw html body</p>",
    null,
    null,
  );
  assert.ok(
    fs
      .readFileSync(
        path.join(site.siteDirectory, "pages", htmlPage.id, "index.html"),
        "utf8",
      )
      .indexOf("raw html body") !== -1,
  );
  const unknownTemplatePage = await site.addPage(
    null,
    "Unknown Template",
    "bogus-template",
    "unknown-template",
  );
  assert.ok(unknownTemplatePage);
});

test("addPage sanitizes request-supplied metadata (SEC-SANITIZE)", async () => {
  const site = await HAXCMS.loadSite("unit-site");
  const page = await site.addPage(
    null,
    "Metadata Page",
    "default",
    "metadata-page",
    null,
    null,
    "<p></p>",
    null,
    JSON.parse(
      '{"linkUrl":"javascript:alert(1)","image":"files/ok.png","icon":"icons:check",' +
        '"accentColor":"red\\" onmouseover=\\"x","theme":{"key":"not-installed","path":"https://evil.example/x.js"},' +
        '"__proto__":{"polluted":true},"pageType":"<b>lesson</b>"}',
    ),
  );
  assert.equal(page.metadata.linkUrl, undefined);
  assert.equal(page.metadata.image, "files/ok.png");
  assert.equal(page.metadata.icon, "icons:check");
  assert.equal(page.metadata.accentColor, "red&quot; onmouseover=&quot;x");
  assert.equal(page.metadata.theme, undefined);
  assert.equal(page.metadata.pageType, "&lt;b&gt;lesson&lt;/b&gt;");
  assert.equal(page.metadata.polluted, undefined);
  assert.equal({}.polluted, undefined);
});

test("addPage stores the title as plain text (SEC-SANITIZE)", async () => {
  const site = await HAXCMS.loadSite("unit-site");
  const page = await site.addPage(
    null,
    "&lt;img src=x onerror=alert(1)&gt;<b>Tom</b> &amp; Jerry",
    "default",
    "plain-title-page",
  );
  assert.equal(page.title, "Tom & Jerry");
  const empty = await site.addPage(
    null,
    "<b></b>",
    "default",
    "empty-title-page",
  );
  assert.equal(empty.title, "New page");
  const missing = await site.addPage(
    null,
    undefined,
    "default",
    "missing-title-page",
  );
  assert.equal(missing.title, "New page");
  const nullText = await site.addPage(
    null,
    "null",
    "default",
    "null-title-page",
  );
  assert.equal(nullText.title, "New page");
});

test("addPage stores a title without leading or trailing white space", async () => {
  const site = await HAXCMS.loadSite("unit-site");
  const page = await site.addPage(
    null,
    "  Padded title\u00a0 ",
    "default",
    "padded-title-page",
  );
  assert.equal(page.title, "Padded title");
});

test("addPage deduplicates a slug that collides with an existing page", async () => {
  const site = await HAXCMS.loadSite("unit-site");
  const duplicate = await site.addPage(null, "Home", "init", "home");
  assert.ok(duplicate.slug !== "home");
  assert.ok(duplicate.slug.indexOf("home-") === 0);
});

test("renamePageLocation moves the page folder then fails on the redundant unlink", async () => {
  const site = await HAXCMS.loadSite("unit-site");
  const page = site.manifest.items[0];
  const oldLocation = page.location;
  const newLocation = "pages/renamed-page/index.html";
  // the folder move succeeds, but the trailing unlink still targets the old
  // file inside the moved folder, so the wrapper rejects with ENOENT
  await assert.rejects(
    () => site.renamePageLocation(oldLocation, newLocation),
    function (err) {
      return err && err.code === "ENOENT";
    },
  );
  assert.ok(
    fs
      .statSync(path.join(site.siteDirectory, "pages", "renamed-page"))
      .isDirectory(),
  );
  assert.equal(
    fs.pathExistsSync(path.join(site.siteDirectory, oldLocation)),
    false,
  );
});

test("updateNode and deleteNode mutate the outline and persist it", async () => {
  const site = await HAXCMS.loadSite("unit-site");
  const page = site.manifest.items[0];
  page.title = "Updated Title";
  const updated = await site.updateNode(page);
  assert.equal(updated.title, "Updated Title");
  assert.equal(
    await site.updateNode({ id: "missing-node", title: "x" }),
    false,
  );
  const count = site.manifest.items.length;
  assert.equal(await site.deleteNode(site.manifest.items[0]), true);
  assert.equal(site.manifest.items.length, count - 1);
  assert.equal(await site.deleteNode({ id: "missing-node" }), false);
});

test("changeName is a no-op for the same name and self-renames for a new name", async () => {
  const site = await HAXCMS.loadSite("unit-cname");
  site.manifest.metadata.site.name = "_sites/unit-cname";
  const sameName = await site.changeName("_sites/unit-cname");
  assert.equal(sameName, undefined);
  // the metadata name is set to the new value BEFORE the rename call, so a
  // real rename resolves from the not-yet-existing new name and rejects
  await assert.rejects(
    () => site.changeName("_sites/unit-cname-renamed"),
    function (err) {
      return err && err.code === "ENOENT";
    },
  );
  assert.equal(fs.pathExistsSync(path.join(sitesRoot, "unit-cname")), true);
  assert.equal(
    fs.pathExistsSync(path.join(sitesRoot, "unit-cname-renamed")),
    false,
  );
});

test("sortItems orders items numerically and lexically in both directions", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const byTitle = site.sortItems("title", "ASC");
  assert.ok(byTitle.length >= 2);
  assert.equal(byTitle[0].title <= byTitle[1].title, true);
  const byTitleDesc = site.sortItems("title", "DESC");
  assert.equal(byTitleDesc[0].title >= byTitleDesc[1].title, true);
  const byCreated = site.sortItems("created", "DESC");
  assert.equal(byCreated.length, byTitle.length);
  const byOrder = site.sortItems("order", "ASC");
  assert.equal(byOrder.length, byTitle.length);
  assert.equal(site.sortItems("bogus-key", "ASC").length, byTitle.length);
});

test("loadNode and loadNodeByLocation resolve items by id and location", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const first = site.manifest.items[0];
  assert.equal(site.loadNode(first.id).id, first.id);
  assert.equal(site.loadNode("missing"), false);
  // loadNodeByLocation walks manifest.files, which JSONOutlineSchema never
  // populates, so every lookup resolves a fresh item instead of a match
  const lookedUp = site.loadNodeByLocation(
    first.location.replace("/index.html", ""),
  );
  assert.ok(lookedUp && lookedUp.id && lookedUp.id.indexOf("item-") === 0);
  const unmatched = site.loadNodeByLocation("pages/no-such-page");
  assert.ok(unmatched && unmatched.id && unmatched.id.indexOf("item-") === 0);
});

test("getUniqueSlugName builds a pathauto slug from the parent chain", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const child = site.manifest.items[1];
  const parent = site.manifest.items[0];
  const slug = site.getUniqueSlugName("child-slug", child, true);
  assert.equal(slug, parent.slug + "/child-slug");
  assert.equal(site.getUniqueSlugName("/leading-slash"), "leading-slash");
});

// ---------------------------------------------------------------------------
// alternate formats
// ---------------------------------------------------------------------------
test("updateAlternateFormats writes feeds, sitemap, search index, and llms.txt", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  await site.updateAlternateFormats();
  const dir = site.siteDirectory;
  assert.ok(fs.statSync(path.join(dir, "rss.xml")).isFile());
  assert.ok(fs.statSync(path.join(dir, "atom.xml")).isFile());
  assert.ok(fs.statSync(path.join(dir, "sitemap.xml")).isFile());
  assert.ok(fs.statSync(path.join(dir, "sitemap-index.xml")).isFile());
  assert.ok(fs.statSync(path.join(dir, "lunrSearchIndex.json")).isFile());
  assert.ok(fs.statSync(path.join(dir, "llms.txt")).isFile());
  await site.updateAlternateFormats("rss");
  await site.updateAlternateFormats("sitemap");
  await site.updateAlternateFormats("search");
  await site.updateAlternateFormats("llms");
});

test("updateAlternateFormats uses the site domain when configured", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  site.manifest.metadata.site.domain = "https://unit-website.example";
  await site.updateAlternateFormats();
  const rss = fs.readFileSync(path.join(site.siteDirectory, "rss.xml"), "utf8");
  assert.ok(rss.indexOf("https://unit-website.example") !== -1);
});

test("writePageAlternateFormats writes md, json, yaml, and xml sidecars", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const page = site.manifest.items[0];
  const result = await site.writePageAlternateFormats(
    page,
    "<p>alternate body</p>",
  );
  assert.equal(result, true);
  const base = path.join(site.siteDirectory, path.dirname(page.location));
  assert.ok(fs.statSync(path.join(base, "index.md")).isFile());
  assert.ok(fs.statSync(path.join(base, "index.json")).isFile());
  assert.ok(fs.statSync(path.join(base, "index.yaml")).isFile());
  assert.ok(fs.statSync(path.join(base, "index.xml")).isFile());
  const md = fs.readFileSync(path.join(base, "index.md"), "utf8");
  assert.ok(md.indexOf("alternate body") !== -1);
  // no-location / no-site variants answer false
  assert.equal(await site.writePageAlternateFormats({ location: "" }), false);
  assert.equal(await site.writePageAlternateFormats(null, ""), false);
});

test("writePageAlternateFormats reads the page content when html is not supplied", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  const page = site.manifest.items[0];
  const result = await site.writePageAlternateFormats(page);
  assert.equal(result, true);
});

test("getPageAlternatePayload, getPageAlternateLocation, and link tags build variant metadata", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const page = site.manifest.items[0];
  const payload = site.getPageAlternatePayload(page, "<p>x</p>", "yaml");
  assert.equal(payload.location, page.location.replace(".html", ".yaml"));
  assert.equal(payload.content, "<p>x</p>");
  assert.equal(site.getPageAlternateLocation("", "md"), "");
  assert.equal(
    site.getPageAlternateLocation("pages/x/index.html", "json"),
    "pages/x/index.json",
  );
  assert.equal(
    site.getPageAlternateLocation("pages/x/other", "JSON"),
    "pages/x/other.json",
  );
  assert.equal(
    site.getPageAlternateLocation("pages\\x\\index.html", "md"),
    "pages/x/index.md",
  );
  const linkTags = site.getPageAlternateLinkTags(page, "/skeleton-root");
  assert.ok(linkTags.indexOf('rel="alternate"') !== -1);
  assert.ok(linkTags.indexOf("/skeleton-root.md") !== -1);
  assert.equal(site.getPageAlternateLinkTags(null), "");
  assert.equal(site.getPageAlternateLinkTags({ slug: "x" }, ""), "");
  // no canonicalPath: the base path is derived from the slug instead
  const slugDerived = site.getPageAlternateLinkTags(page, "");
  assert.ok(slugDerived.indexOf("/skeleton-root.md") !== -1);
  // shown at the site's root (the home page), the links still name the
  // page's slug under the site's base, as PHP does: never "<base>.md"
  for (const [rootPath, expected] of [
    ["/", 'href="/skeleton-root.md"'],
    ["/sites/unit-import/", 'href="/sites/unit-import/skeleton-root.md"'],
    ["/sites/unit-import", 'href="/sites/unit-import/skeleton-root.md"'],
    [
      "/sites/unit-import/skeleton-root",
      'href="/sites/unit-import/skeleton-root.md"',
    ],
  ]) {
    const tags = site.getPageAlternateLinkTags(page, rootPath);
    assert.ok(tags.indexOf(expected) !== -1, rootPath + " -> " + tags);
  }
  assert.equal(
    site.getPageAlternateLinkTags(page, "/").indexOf('href="/.md"'),
    -1,
  );
});

test("getPageAlternateXML serializes payloads with escaped values and cdata content", () => {
  const site = new HAXCMSSite();
  const xml = site.getPageAlternateXML({
    title: "A <b>title</b>",
    content: "has ]]> inside",
    meta: { nested: "value" },
    list: ["one", "two"],
    nothing: null,
    "123numeric": "n",
  });
  assert.ok(xml.indexOf('<?xml version="1.0"') !== -1);
  assert.ok(xml.indexOf("<title>") !== -1);
  assert.ok(xml.indexOf("A &lt;b&gt;title&lt;/b&gt;") !== -1);
  assert.ok(xml.indexOf("<![CDATA[has ]]]]><![CDATA[> inside]]>") !== -1);
  assert.ok(xml.indexOf("<meta>") !== -1);
  assert.ok(xml.indexOf("<list>") !== -1);
  assert.ok(xml.indexOf("<nothing></nothing>") !== -1);
  assert.ok(xml.indexOf("<item-123numeric>") !== -1);
});

test("getSafeXMLTagName and getSafeCDATA normalize hostile names and content", () => {
  const site = new HAXCMSSite();
  assert.equal(site.getSafeXMLTagName("valid-name_1"), "valid-name_1");
  assert.equal(site.getSafeXMLTagName(""), "item");
  assert.equal(site.getSafeXMLTagName("!!!"), "---");
  assert.equal(site.getSafeXMLTagName("9leading"), "item-9leading");
  assert.equal(site.getSafeXMLTagName("spaces in name"), "spaces-in-name");
  assert.equal(site.getSafeCDATA("break ]]> out"), "break ]]]]><![CDATA[> out");
  assert.equal(site.getSafeCDATA(null), "null");
});

test("getPageContent reads the page body and filters it", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const page = site.manifest.items[0];
  const content = await site.getPageContent(page);
  assert.ok(typeof content === "string");
  assert.ok(content.length > 0);
  assert.equal(await site.getPageContent({ location: "" }), undefined);
});

test("a site that reserves all rights tells AI agents so", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const original = site.manifest.license;
  try {
    site.manifest.license = "by-sa";
    assert.equal(site.getLLMSTxt("").indexOf("Rights notice"), -1);
    site.manifest.license = "all-rights-reserved";
    assert.ok(site.getLLMSTxt("").indexOf("Rights notice") !== -1);
  } finally {
    site.manifest.license = original;
  }
});

// same as PHP testGetLLMSTxtStaticHostCopyListsNoApiRoutes
test("llms.txt static-host copy lists no x/api routes", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const live = site.getLLMSTxt("https://unit.example");
  assert.ok(
    live.indexOf("https://unit.example/x/api/v1/site/export/html") !== -1,
  );
  const staticCopy = site.getLLMSTxt("https://unit.example", {
    staticHost: true,
  });
  assert.equal(staticCopy.indexOf("x/api"), -1);
  assert.ok(staticCopy.indexOf("(https://unit.example/llms-full.txt)") !== -1);
  assert.equal(
    staticCopy,
    live.replace(
      "- [Whole site as HTML](https://unit.example/x/api/v1/site/export/html): Every page in one HTML document.\n",
      "",
    ),
  );
  // only a real true turns it on
  assert.equal(
    site.getLLMSTxt("https://unit.example", { staticHost: "yes" }),
    live,
  );
});

test("llms.txt helpers normalize titles, links, and URLs", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const llms = site.getLLMSTxt("https://unit.example");
  assert.ok(llms.indexOf("# ") === 0);
  assert.ok(llms.indexOf("## Pages") !== -1);
  assert.ok(llms.indexOf("https://unit.example/site.json") !== -1);
  assert.ok(llms.indexOf("Skeleton Root") !== -1);
  assert.equal(site.getLLMSResourceURL("", ""), "/");
  assert.equal(site.getLLMSResourceURL("/", "llms.txt"), "/llms.txt");
  assert.equal(
    site.getLLMSResourceURL("https://x.example", "llms.txt"),
    "https://x.example/llms.txt",
  );
  assert.equal(
    site.getLLMSResourceURL("relative", "llms.txt"),
    "/relative/llms.txt",
  );
  assert.equal(site.getLLMSBaseURL("https://x.example"), "https://x.example/");
  assert.equal(site.getLLMSBaseURL("x"), "/x/");
  assert.equal(site.getLLMSBaseURL("/y"), "/y/");
  assert.equal(site.getLLMSSafeText(" multi\nline\rtext  "), "multi line text");
  assert.equal(site.getLLMSSafeText(null), "");
  assert.equal(site.getLLMSSafeLinkText("[bracket]"), "\\[bracket\\]");
  // a backslash is escaped too so it cannot swallow the bracket escape
  assert.equal(site.getLLMSSafeLinkText("a\\[b"), "a\\\\\\[b");
  assert.equal(site.getLLMSSafeLinkText(""), "Untitled page");
  const empty = new HAXCMSSite();
  empty.manifest = new JSONOutlineSchema();
  empty.manifest.items = [];
  empty.manifest.title = "";
  empty.name = "";
  const fallbackText = empty.getLLMSTxt("");
  assert.ok(fallbackText.indexOf("# HAXcms site") !== -1);
  assert.ok(
    fallbackText.indexOf("No page markdown files are currently available") !==
      -1,
  );
});

// haxtheweb/issues#3104: llms.txt lists only visible pages with real summaries
function makeLlmsSite() {
  const dir = fs.mkdtempSync(path.join(tempRoot, "llms-"));
  const site = new HAXCMSSite();
  site.siteDirectory = dir;
  site.manifest = new JSONOutlineSchema();
  site.manifest.title = "Llms Site";
  site.manifest.metadata = {};
  const mk = (id, title, description) => {
    fs.mkdirpSync(path.join(dir, "pages", id));
    fs.writeFileSync(
      path.join(dir, "pages", id, "index.html"),
      `<p>Content for ${title}</p>`,
    );
    return {
      id,
      title,
      slug: id,
      location: `pages/${id}/index.html`,
      description,
      order: 0,
      parent: null,
      indent: 0,
      metadata: {},
    };
  };
  site.manifest.items = [
    mk("home", "Home Page", "Welcome home"),
    mk("about", "About Us", "About this site"),
    mk("contact", "Contact", "Get in touch"),
  ];
  site.manifest.items[1].order = 1;
  site.manifest.items[2].order = 2;
  return site;
}

test("llms.txt skips unpublished, hidden and theme-region pages", () => {
  const site = makeLlmsSite();
  site.manifest.items[0].metadata.published = false;
  site.manifest.items[1].metadata.hideInMenu = true;
  site.manifest.metadata.theme = { regions: { footerPrimary: ["contact"] } };
  const txt = site.getLLMSTxt("");
  assert.equal(txt.indexOf("- [Home Page]"), -1);
  assert.equal(txt.indexOf("- [About Us]"), -1);
  assert.equal(txt.indexOf("- [Contact]"), -1);
  assert.ok(
    txt.indexOf("No page markdown files are currently available") !== -1,
  );
});

test("llms.txt summaries keep full sentences and rebuild cut-off descriptions", () => {
  const site = makeLlmsSite();
  site.manifest.items[0].description = "All about home.";
  site.manifest.items[1].description =
    "Web content authoring solutions are a mix of trade offs, training and fragmented experiences for people putting their voi";
  fs.writeFileSync(
    path.join(site.siteDirectory, "pages", "about", "index.md"),
    "## Why\n\nWeb content authoring solutions are a mix of **trade offs** and [fragmented](https://example.com) experiences. HAX changes the game. A third sentence.\n",
  );
  const txt = site.getLLMSTxt("");
  assert.ok(
    txt.indexOf("- [Home Page](/pages/home/index.md): All about home.") !== -1,
  );
  assert.ok(
    txt.indexOf(
      "- [About Us](/pages/about/index.md): Web content authoring solutions are a mix of trade offs and fragmented experiences.",
    ) !== -1,
  );
  assert.equal(txt.indexOf("their voi"), -1);
  // no sidecar and no sentence ending: summary comes from the page HTML
  assert.ok(
    txt.indexOf("- [Contact](/pages/contact/index.md): Content for Contact") !==
      -1,
  );
  const trimmed = site.getLLMSWordBoundaryTrim("word ".repeat(80), 40);
  assert.ok([...trimmed].length <= 41);
  assert.ok(trimmed.endsWith("word…"));
});

test("llms.txt links the PRAW skill catalog for skills the site does not ship", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const llms = site.getLLMSTxt("https://unit.example");
  assert.ok(
    llms.indexOf(
      "[HAX skill catalog](https://raw.githubusercontent.com/haxtheweb/praw/stable/skills/index.json)",
    ) !== -1,
  );
  // listed after the site's own skills index
  assert.ok(
    llms.indexOf("[HAX skill catalog]") >
      llms.indexOf(".well-known/agent-skills/index.json"),
  );
});

// haxtheweb/issues#3116
test("llms.txt links AGENTS.md only when the site has one", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const agentsPath = path.join(site.siteDirectory, "AGENTS.md");
  const hadAgents = fs.existsSync(agentsPath);
  const original = hadAgents ? fs.readFileSync(agentsPath) : null;
  try {
    fs.writeFileSync(agentsPath, "# AGENTS.md\n");
    assert.ok(
      site
        .getLLMSTxt("https://unit.example")
        .indexOf("[AGENTS.md](https://unit.example/AGENTS.md)") !== -1,
    );
    fs.removeSync(agentsPath);
    assert.equal(
      site.getLLMSTxt("https://unit.example").indexOf("AGENTS.md"),
      -1,
    );
  } finally {
    if (hadAgents) {
      fs.writeFileSync(agentsPath, original);
    }
  }
});

// haxtheweb/issues#3116
test("gitFallbackIdentity gives a placeholder identity for one commit, never through process.env", async () => {
  const keys = [
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "EMAIL",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
  ];
  const saved = {};
  keys.forEach((key) => {
    saved[key] = process.env[key];
  });
  const repo = fs.mkdtempSync(path.join(tempRoot, "noident-"));
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (msg) => {
    warnings.push(String(msg));
  };
  try {
    keys.forEach((key) => {
      delete process.env[key];
    });
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.GIT_CONFIG_GLOBAL = path.join(repo, "empty-gitconfig");
    await execFile("git", ["init", "-q"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "a.txt"), "a");
    await execFile("git", ["add", "a.txt"], { cwd: repo });
    const identity = await new HAXCMSSite().gitFallbackIdentity(repo);
    assert.deepEqual(identity, {
      GIT_AUTHOR_NAME: "HAXcms",
      GIT_COMMITTER_NAME: "HAXcms",
      GIT_AUTHOR_EMAIL: "haxcms@localhost",
      GIT_COMMITTER_EMAIL: "haxcms@localhost",
    });
    assert.equal(process.env.GIT_AUTHOR_EMAIL, undefined);
    await execFile("git", ["commit", "-q", "-m", "first"], {
      cwd: repo,
      env: Object.assign({}, process.env, identity),
    });
    const log = await execFile("git", ["log", "--format=%an <%ae>"], {
      cwd: repo,
    });
    assert.equal(log.stdout.trim(), "HAXcms <haxcms@localhost>");
    assert.equal(warnings.length, 1);
    // a configured identity is left alone
    warnings.length = 0;
    process.env.GIT_AUTHOR_NAME = "Someone";
    process.env.GIT_COMMITTER_NAME = "Someone";
    process.env.GIT_AUTHOR_EMAIL = "someone@local.invalid";
    process.env.GIT_COMMITTER_EMAIL = "someone@local.invalid";
    assert.deepEqual(await new HAXCMSSite().gitFallbackIdentity(repo), {});
    assert.equal(process.env.GIT_AUTHOR_EMAIL, "someone@local.invalid");
    assert.equal(warnings.length, 0);
  } finally {
    console.warn = originalWarn;
    keys.forEach((key) => {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    });
  }
});

// every commit, not only site creation, works with no git identity: a CLI or
// server change on a fresh container used to stay staged and never reach the
// site's history (the error was swallowed)
test("the placeholder identity notice is said once per site, across processes", async () => {
  const site = await HAXCMS.loadSite("unit-site");
  const repo = fs.mkdtempSync(path.join(tempRoot, "notice-repo-"));
  await execFile("git", ["init", "-q"], { cwd: repo });
  // a marker in the git directory carries it to the next process (each CLI
  // command is one), never into the work tree or the site's history
  assert.equal(await site.gitFallbackIdentityFirstNotice(repo), true);
  assert.equal(await site.gitFallbackIdentityFirstNotice(repo), false);
  assert.ok(fs.existsSync(path.join(repo, ".git", "haxcms-identity-notice")));
  const status = await execFile("git", ["status", "--porcelain"], {
    cwd: repo,
  });
  assert.equal(status.stdout.trim(), "");
  // another site has its own notice
  const other = fs.mkdtempSync(path.join(tempRoot, "notice-repo-"));
  await execFile("git", ["init", "-q"], { cwd: other });
  assert.equal(await site.gitFallbackIdentityFirstNotice(other), true);
});

// two commits in one process at once: one site without an identity, one with
// its own. The placeholder belongs to the one commit that needs it, so the
// other keeps its own identity, and neither loses its commit when the other
// finishes first (it used to be set on process.env, which every request
// shares)
test("overlapping commits each keep their own identity", async () => {
  const keys = [
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "EMAIL",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
  ];
  const saved = {};
  keys.forEach((key) => {
    saved[key] = process.env[key];
  });
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    keys.forEach((key) => {
      delete process.env[key];
    });
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.GIT_CONFIG_GLOBAL = path.join(tempRoot, "empty-gitconfig");
    const repo = async (identity) => {
      const dir = fs.mkdtempSync(path.join(tempRoot, "overlap-"));
      await execFile("git", ["init", "-q"], { cwd: dir });
      if (identity) {
        await execFile("git", ["config", "user.name", identity.name], {
          cwd: dir,
        });
        await execFile("git", ["config", "user.email", identity.email], {
          cwd: dir,
        });
      }
      fs.writeFileSync(path.join(dir, "a.txt"), "a");
      await execFile("git", ["add", "a.txt"], { cwd: dir });
      return dir;
    };
    const plain = await repo(null);
    const owned = await repo({
      name: "Real Editor",
      email: "editor@local.invalid",
    });
    const site = new HAXCMSSite();
    // the plain site's placeholder is in hand while the owned site commits
    const placeholder = await site.gitFallbackIdentity(plain);
    const ownedIdentity = await site.gitFallbackIdentity(owned);
    assert.deepEqual(ownedIdentity, {});
    const GitPlus = require("../../src/lib/GitPlus.js");
    const commit = async (dir, identity) => {
      const git = new GitPlus({ dir, cliVersion: "git" });
      await git.commit("change", false, identity);
      const log = await execFile("git", ["log", "-1", "--format=%an <%ae>"], {
        cwd: dir,
      });
      return log.stdout.trim();
    };
    // both at once
    const [ownedAuthor, plainAuthor] = await Promise.all([
      commit(owned, ownedIdentity),
      commit(plain, placeholder),
    ]);
    assert.equal(ownedAuthor, "Real Editor <editor@local.invalid>");
    assert.equal(plainAuthor, "HAXcms <haxcms@localhost>");
    // a second site without an identity asked while the first was committing
    // gets its own placeholder, not "an identity is already set"
    const second = await repo(null);
    assert.deepEqual(await site.gitFallbackIdentity(second), placeholder);
    assert.equal(
      await commit(second, placeholder),
      "HAXcms <haxcms@localhost>",
    );
    assert.equal(process.env.GIT_AUTHOR_NAME, undefined);
  } finally {
    console.warn = originalWarn;
    keys.forEach((key) => {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    });
  }
});

test("gitCommit commits as the placeholder identity when none is configured", async () => {
  const keys = [
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "EMAIL",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
  ];
  const saved = {};
  keys.forEach((key) => {
    saved[key] = process.env[key];
  });
  const originalWarn = console.warn;
  console.warn = () => {};
  const site = await HAXCMS.loadSite("unit-site");
  try {
    keys.forEach((key) => {
      delete process.env[key];
    });
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.GIT_CONFIG_GLOBAL = path.join(tempRoot, "empty-gitconfig");
    // the repo's own config may carry an identity from site creation
    await execFile("git", ["config", "--unset-all", "user.name"], {
      cwd: site.siteDirectory,
    }).catch(() => {});
    await execFile("git", ["config", "--unset-all", "user.email"], {
      cwd: site.siteDirectory,
    }).catch(() => {});
    fs.writeFileSync(
      path.join(site.siteDirectory, "no-identity-marker.txt"),
      "changed",
    );
    await site.gitCommit("No identity change");
    const log = await execFile(
      "git",
      ["--no-pager", "log", "-1", "--format=%an <%ae>|%s"],
      { cwd: site.siteDirectory },
    );
    const [author, subject] = log.stdout.trim().split("|");
    assert.equal(author, "HAXcms <haxcms@localhost>");
    assert.ok(subject.indexOf("No identity change") !== -1, subject);
    const status = await execFile("git", ["status", "--porcelain"], {
      cwd: site.siteDirectory,
    });
    assert.equal(status.stdout.trim(), "", "nothing left staged");
    // the placeholder is never left in the environment
    assert.equal(process.env.GIT_AUTHOR_EMAIL, undefined);
  } finally {
    console.warn = originalWarn;
    keys.forEach((key) => {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    });
  }
});

test("lunrSearchIndex and cleanSearchData build the search corpus", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const index = await site.lunrSearchIndex(site.manifest.items);
  assert.ok(Array.isArray(index));
  assert.ok(index.length > 0);
  assert.ok(typeof index[0].text === "string");
  assert.equal(site.cleanSearchData(""), "");
  assert.equal(site.cleanSearchData(null), "");
  const cleaned = site.cleanSearchData(
    "<p>Hello   world</p>\nunique unique words",
  );
  assert.ok(cleaned.indexOf("<") === -1);
  // every newline is replaced, not only the first
  assert.ok(
    !site.cleanSearchData("alpha\nbravo\ncharlie\ndelta").includes("\n"),
  );
});

// ---------------------------------------------------------------------------
// site metadata rendering
// ---------------------------------------------------------------------------
test("getSiteMetadata renders head tags, structured data, and social metadata", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const page = site.manifest.items[0];
  const metadata = await site.getSiteMetadata(
    page,
    "https://unit.example",
    "",
    "/skeleton-root",
  );
  assert.ok(metadata.indexOf('<meta charset="utf-8"') !== -1);
  assert.ok(
    metadata.indexOf(
      '<link rel="canonical" href="https://unit.example/skeleton-root" />',
    ) !== -1,
  );
  assert.ok(metadata.indexOf("<title>") !== -1);
  assert.ok(metadata.indexOf("application/ld+json") !== -1);
  assert.ok(metadata.indexOf("BreadcrumbList") !== -1);
  assert.ok(metadata.indexOf("robots") !== -1);
});

test("getSiteMetadata carries the view transition markup in the managed head (#3468)", async () => {
  const { viewTransitionsMarkup } = require("../../src/lib/viewTransitions.js");
  const site = await HAXCMS.loadSite("unit-import");
  const metadata = await site.getSiteMetadata(
    site.manifest.items[0],
    "https://unit.example",
  );
  const markup = viewTransitionsMarkup();
  assert.equal(metadata.split(markup).length - 1, 1);
  // after the boot imports, before the head's links
  assert.ok(metadata.indexOf("data-haxcms-boot") < metadata.indexOf(markup));
  assert.ok(metadata.indexOf(markup) < metadata.indexOf('rel="llms"'));
});

test("getSiteMetadata titles a page named like its site once, not 'Site | Site'", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const page = site.manifest.items[0];
  const before = page.title;
  try {
    page.title = ` ${site.manifest.title} `;
    const metadata = await site.getSiteMetadata(page, "https://unit.example");
    const match = metadata.match(/<title>([\s\S]*?)<\/title>/);
    assert.ok(match, "title present");
    assert.equal(match[1].indexOf(" | "), -1);
    page.title = "Another page";
    const other = await site.getSiteMetadata(page, "https://unit.example");
    assert.ok(other.indexOf(" | Another page</title>") !== -1);
  } finally {
    page.title = before;
  }
});

test("getSiteMetadata publishes site and author sameAs in JSON-LD (#3367)", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const page = site.manifest.items[0];
  const before = JSON.parse(JSON.stringify(site.manifest.metadata));
  try {
    site.manifest.metadata.site.sameAs = [
      "https://github.com/haxtheweb",
      "javascript:alert(1)",
      "https://www.linkedin.com/company/haxtheweb",
    ];
    site.manifest.metadata.author = Object.assign(
      {},
      site.manifest.metadata.author,
      {
        name: "Author",
        socialLink: "https://mastodon.social/@author",
        socialLink2: "https://github.com/author",
      },
    );
    const metadata = await site.getSiteMetadata(page, "https://unit.example");
    const match = metadata.match(
      /<script type="application\/ld\+json">([\s\S]*?)<\/script>/,
    );
    assert.ok(match, "JSON-LD present");
    const graph = JSON.parse(match[1])["@graph"];
    const org = graph.find((node) => node["@type"] === "Organization");
    const person = graph.find((node) => node["@type"] === "Person");
    assert.deepEqual(org.sameAs, [
      "https://github.com/haxtheweb",
      "https://www.linkedin.com/company/haxtheweb",
    ]);
    assert.deepEqual(person.sameAs, [
      "https://mastodon.social/@author",
      "https://github.com/author",
    ]);
    // no sameAs on the site: the Organization node has none
    delete site.manifest.metadata.site.sameAs;
    const plain = await site.getSiteMetadata(page, "https://unit.example");
    const plainGraph = JSON.parse(
      plain.match(
        /<script type="application\/ld\+json">([\s\S]*?)<\/script>/,
      )[1],
    )["@graph"];
    assert.equal(
      "sameAs" in plainGraph.find((node) => node["@type"] === "Organization"),
      false,
    );
  } finally {
    site.manifest.metadata = before;
  }
});

test("getSiteMetadata gives the Organization a description and a Contact page contactPoint", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const page = site.manifest.items[0];
  const before = JSON.parse(JSON.stringify(site.manifest.items));
  const beforeDescription = site.manifest.description;
  const orgOf = async () => {
    const metadata = await site.getSiteMetadata(page, "https://unit.example");
    const graph = JSON.parse(
      metadata.match(
        /<script type="application\/ld\+json">([\s\S]*?)<\/script>/,
      )[1],
    )["@graph"];
    return graph.find((node) => node["@type"] === "Organization");
  };
  try {
    site.manifest.description = "  A site about units.  ";
    const contact = site.manifest.items[site.manifest.items.length - 1];
    contact.slug = "/contact/";
    contact.metadata = Object.assign({}, contact.metadata, { published: true });
    let org = await orgOf();
    assert.equal(org.description, "A site about units.");
    assert.deepEqual(org.contactPoint, {
      "@type": "ContactPoint",
      contactType: "customer support",
      url: "https://unit.example/contact",
    });
    // the author's email is never the contact point
    assert.doesNotMatch(JSON.stringify(org), /mailto:|[\w.+-]+@[\w-]+\.[\w.]+/);
    // an unpublished Contact page is not offered
    contact.metadata.published = false;
    org = await orgOf();
    assert.equal("contactPoint" in org, false);
    // no description and no Contact page: neither key
    site.manifest.description = "";
    contact.slug = "elsewhere";
    contact.metadata.published = true;
    org = await orgOf();
    assert.equal("description" in org, false);
    assert.equal("contactPoint" in org, false);
  } finally {
    site.manifest.items = before;
    site.manifest.description = beforeDescription;
  }
});

test("getSiteMetadata says a public site is free to read, and a private one says nothing", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const page = site.manifest.items[0];
  const beforeSettings = site.manifest.metadata.site.settings;
  const webSiteOf = async () => {
    const metadata = await site.getSiteMetadata(page, "https://unit.example");
    const graph = JSON.parse(
      metadata.match(
        /<script type="application\/ld\+json">([\s\S]*?)<\/script>/,
      )[1],
    )["@graph"];
    return graph.find((node) => node["@type"] === "WebSite");
  };
  try {
    let webSite = await webSiteOf();
    assert.equal(webSite.isAccessibleForFree, true);
    assert.deepEqual(webSite.offers, {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
      availability: "https://schema.org/InStock",
      url: webSite.url,
      description: "Free to read; no account or payment needed.",
    });
    site.manifest.metadata.site.settings = Object.assign({}, beforeSettings, {
      private: true,
    });
    webSite = await webSiteOf();
    assert.equal("isAccessibleForFree" in webSite, false);
    assert.equal("offers" in webSite, false);
  } finally {
    site.manifest.metadata.site.settings = beforeSettings;
  }
});

test("getSiteMetadata preloads the active page's HTML, site-relative", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const page = site.manifest.items[0];
  const metadata = await site.getSiteMetadata(page, "https://unit.example");
  const expected =
    '<link rel="preload" href="./' +
    page.location +
    '" as="fetch" crossorigin="anonymous" fetchpriority="high" />';
  assert.ok(metadata.indexOf(expected) !== -1, metadata);
  // the CDN base is for build assets only; page data stays on the site
  const viaCdn = await site.getSiteMetadata(
    page,
    "https://unit.example",
    "https://cdn.example/",
  );
  assert.ok(viaCdn.indexOf(expected) !== -1);
  // no page, no page preload
  const none = await site.getSiteMetadata(null, "https://unit.example");
  assert.equal(
    none.indexOf(
      'as="fetch" crossorigin="anonymous" fetchpriority="high" />\n  <link rel="preload" href="./build',
    ),
    -1,
  );
  assert.equal(/href="\.\/pages\//.test(none), false);
});

test("getSiteMetadata preloads DDD's Latin Roboto only for sites on DDD fonts", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const page = site.manifest.items[0];
  const before = JSON.parse(JSON.stringify(site.manifest.metadata));
  const tmpBuild = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-font-"));
  const fontFile = path.join(tmpBuild, "roboto-latin-wght-normal.woff2");
  const registryFile = path.join(tmpBuild, "designSystems.json");
  fs.writeFileSync(fontFile, "");
  fs.writeJsonSync(registryFile, {
    carbon: { name: "carbon", theme: "carbon-theme" },
  });
  const { DDD_FONT_PRELOAD } = require("../../src/lib/HAXCMS.js");
  let shipsFont = true;
  site.localBuildFile = (rel) => {
    if (rel === DDD_FONT_PRELOAD) {
      return shipsFont ? fontFile : null;
    }
    if (rel === "@haxtheweb/haxcms-elements/lib/designSystems.json") {
      return registryFile;
    }
    return null;
  };
  const preload = (base) =>
    '<link rel="preload" href="' +
    base +
    "build/es6/node_modules/@haxtheweb/d-d-d/lib/fonts/roboto/roboto-latin-wght-normal.woff2" +
    '" as="font" type="font/woff2" crossorigin="anonymous" />';
  const render = (cdn = "") =>
    site.getSiteMetadata(page, "https://unit.example", cdn);
  try {
    site.manifest.metadata.theme = Object.assign(
      {},
      site.manifest.metadata.theme,
      { element: "clean-one", designSystem: "" },
    );
    assert.ok((await render()).indexOf(preload("./")) !== -1);
    // served from the CDN: the font comes from there too
    assert.ok(
      (await render("https://cdn.example/")).indexOf(
        preload("https://cdn.example/"),
      ) !== -1,
    );
    site.manifest.metadata.theme.designSystem = "ddd";
    assert.ok((await render()).indexOf(preload("./")) !== -1);
    // another design system brings its own fonts
    site.manifest.metadata.theme.designSystem = "carbon";
    assert.equal((await render()).indexOf('as="font"'), -1);
    // so does a bridged theme
    site.manifest.metadata.theme.designSystem = "";
    site.manifest.metadata.theme.element = "carbon-theme";
    assert.equal((await render()).indexOf('as="font"'), -1);
    // a build without the font gets no preload (no 404)
    site.manifest.metadata.theme.element = "clean-one";
    shipsFont = false;
    assert.equal((await render()).indexOf('as="font"'), -1);
  } finally {
    delete site.localBuildFile;
    site.manifest.metadata = before;
    fs.removeSync(tmpBuild);
  }
});

test("getPreloadablePageLocation only allows plain relative page paths", () => {
  const { getPreloadablePageLocation } = require("../../src/lib/HAXCMS.js");
  assert.equal(
    getPreloadablePageLocation({ location: "pages/a/index.html" }),
    "pages/a/index.html",
  );
  for (const bad of [
    "",
    "hax-internal-route.html",
    "/pages/a/index.html",
    "https://evil.example/x.html",
    "pages/../../x.html",
    "pages\\a\\index.html",
    "pages/a/index.html?x=1",
    "pages/a/index.html#x",
    "pages/a/data.json",
  ]) {
    assert.equal(getPreloadablePageLocation({ location: bad }), "", bad);
  }
  assert.equal(getPreloadablePageLocation(null), "");
  assert.equal(getPreloadablePageLocation({ location: 5 }), "");
});

test("getSiteMetadata renders prev/next links for a middle page", async () => {
  const site = await HAXCMS.loadSite("unit-blog");
  const middle = site.manifest.items[1];
  const metadata = await site.getSiteMetadata(middle, "https://unit.example");
  assert.ok(metadata.indexOf('<link rel="prev"') !== -1);
  const last = site.manifest.items[2];
  const lastMetadata = await site.getSiteMetadata(last, "https://unit.example");
  assert.ok(lastMetadata.indexOf('<link rel="prev"') !== -1);
});

test("getSiteMetadata takes prev, next and the front page from the outline, not the stored order (#3593)", async () => {
  const JSONOutlineSchemaItem = require("../../src/lib/JSONOutlineSchemaItem.js");
  const site = await HAXCMS.loadSite("unit-blog");
  const original = site.manifest.items;
  const page = (id, parent, order, extra = {}) =>
    Object.assign(new JSONOutlineSchemaItem(), {
      id,
      parent,
      order,
      indent: parent ? 1 : 0,
      title: id,
      slug: parent ? parent + "/" + id : id,
      location: "pages/" + id + "/index.html",
      metadata: { ...extra },
    });
  try {
    // stored the way a Kit stores them: a sub-page first, top-level pages
    // and sub-pages mixed
    site.manifest.items = [
      page("kid-a", "journal", 0),
      page("home", null, 0),
      page("kid-b", "journal", 1),
      page("talk", null, 1),
      page("draft", null, 2, { published: false }),
      page("journal", null, 3),
      page("about", null, 4),
    ];
    const meta = async (id) =>
      site.getSiteMetadata(
        site.manifest.items.find((item) => item.id === id),
        "https://unit.example",
      );
    const links = (html) => ({
      prev: (/<link rel="prev" href="([^"]*)"/.exec(html) || [])[1],
      next: (/<link rel="next" href="([^"]*)"/.exec(html) || [])[1],
      type: (/property="og:type" content="([^"]*)"/.exec(html) || [])[1],
    });
    assert.deepEqual(links(await meta("home")), {
      prev: undefined,
      next: "talk",
      type: "website",
    });
    // the unpublished page between them is skipped
    assert.deepEqual(links(await meta("talk")), {
      prev: "home",
      next: "journal",
      type: "article",
    });
    assert.deepEqual(links(await meta("journal")), {
      prev: "talk",
      next: "journal/kid-a",
      type: "article",
    });
    // the page stored first is a sub-page, not the front page
    assert.deepEqual(links(await meta("kid-a")), {
      prev: "journal",
      next: "journal/kid-b",
      type: "article",
    });
    assert.deepEqual(links(await meta("kid-b")), {
      prev: "journal/kid-a",
      next: "about",
      type: "article",
    });
    assert.deepEqual(links(await meta("about")), {
      prev: "journal/kid-b",
      next: undefined,
      type: "article",
    });
    // a page visitors can't open names no neighbours
    const draft = links(await meta("draft"));
    assert.equal(draft.prev, undefined);
    assert.equal(draft.next, undefined);
  } finally {
    site.manifest.items = original;
  }
});

test("getSiteMetadata keeps JSON-LD valid when titles hold quotes (#3593)", async () => {
  const { replaceManagedHeadMarkup } = require("../../src/lib/indexMarkup.js");
  const site = await HAXCMS.loadSite("unit-blog");
  const originalTitle = site.manifest.title;
  const first = site.manifest.items[0];
  const originalPageTitle = first.title;
  try {
    site.manifest.title = 'Rerun "quoted" & done';
    first.title = 'The "Old Reliable" roast';
    const metadata = await site.getSiteMetadata(first, "https://unit.example");
    const html = replaceManagedHeadMarkup(
      '<head><meta charset="utf-8"><title>x</title>\n<style>a{}</style></head>',
      metadata,
      "",
    );
    const found =
      /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
    assert.ok(found, "JSON-LD is on the page");
    const graph = JSON.parse(found[1])["@graph"];
    assert.ok(
      graph.some((node) => node.name === 'Rerun "quoted" & done'),
      "the site title is in the structured data as typed",
    );
  } finally {
    site.manifest.title = originalTitle;
    first.title = originalPageTitle;
  }
});

test("getSiteMetadata flags private sites with robots none and skips the canonical link when disabled", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  site.manifest.metadata.site.settings.private = true;
  site.manifest.metadata.site.settings.canonical = false;
  const metadata = await site.getSiteMetadata(null, "https://unit.example");
  assert.ok(metadata.indexOf('content="none"') !== -1);
  assert.equal(metadata.indexOf('<link rel="canonical"'), -1);
  site.manifest.metadata.site.settings.private = false;
  site.manifest.metadata.site.settings.canonical = true;
  site.manifest.metadata.site.domain = "https://unit-website.example";
  const canonical = await site.getSiteMetadata(
    { slug: "home", id: null },
    "https://unit.example",
  );
  assert.ok(canonical.indexOf('<link rel="canonical"') !== -1);
});

test("getSiteMetadata writes an absolute canonical and og:url or none", async () => {
  // haxtheweb/issues#3559 S4: an empty or relative one resolves to the site's
  // home page, so every page named the home page as its canonical
  const site = await HAXCMS.loadSite("unit-website");
  const settings = site.manifest.metadata.site.settings;
  const domain = site.manifest.metadata.site.domain;
  settings.canonical = true;
  site.manifest.metadata.site.domain = "";
  const page = { slug: "about", id: null };
  for (const given of ["", "/sites/unit-website/about"]) {
    const metadata = await site.getSiteMetadata(page, given);
    assert.equal(metadata.indexOf('rel="canonical"'), -1);
    assert.equal(metadata.indexOf("og:url"), -1);
  }
  site.manifest.metadata.site.domain = "https://unit.example";
  const metadata = await site.getSiteMetadata(page, "");
  assert.ok(
    metadata.includes(
      '<link rel="canonical" href="https://unit.example/about" />',
    ),
  );
  assert.ok(
    metadata.includes('property="og:url" content="https://unit.example/about"'),
  );
  // a Domain with a folder keeps it, whatever folder this install uses
  // (haxtheweb/issues#3596)
  for (const own of [
    "https://unit.example/blog",
    "https://unit.example/blog/",
  ]) {
    site.manifest.metadata.site.domain = own;
    const inFolder = await site.getSiteMetadata(
      page,
      "",
      "",
      "/_sites/unit-website/about",
    );
    assert.ok(
      inFolder.includes(
        '<link rel="canonical" href="https://unit.example/blog/about" />',
      ),
    );
    assert.equal(inFolder.indexOf("unit.example/_sites"), -1);
  }
  // and one without a folder never gets this install's
  site.manifest.metadata.site.domain = "https://unit.example";
  const atRoot = await site.getSiteMetadata(
    page,
    "",
    "",
    site.getDefaultSiteBasePath() + "about",
  );
  assert.ok(
    atRoot.includes(
      '<link rel="canonical" href="https://unit.example/about" />',
    ),
  );
  site.manifest.metadata.site.domain = domain;
});

test("a page's own address is never read from the request (haxtheweb/issues#3593 T4)", async () => {
  // the Host a request arrives with is whatever the caller sent: a site with
  // no Domain set writes no canonical, og:url or structured data URL, and a
  // site with one uses it whatever host the request named
  const site = await HAXCMS.loadSite("unit-website");
  const settings = site.manifest.metadata.site.settings;
  const domain = site.manifest.metadata.site.domain;
  const requestUrl = HAXCMS.request_url;
  settings.canonical = true;
  HAXCMS.request_url = new URL("https://caller-sent.example/sites/x/about");
  try {
    const page = { slug: "about", id: null };
    site.manifest.metadata.site.domain = "";
    for (const metadata of [
      await site.getSiteMetadata(page),
      await site.getSiteMetadata(page, null, "", "/sites/x/about"),
    ]) {
      assert.equal(metadata.indexOf("caller-sent.example"), -1);
      assert.equal(metadata.indexOf('rel="canonical"'), -1);
      assert.equal(metadata.indexOf("og:url"), -1);
    }
    site.manifest.metadata.site.domain = "https://unit.example";
    const named = await site.getSiteMetadata(page);
    assert.equal(named.indexOf("caller-sent.example"), -1);
    assert.ok(
      named.includes(
        '<link rel="canonical" href="https://unit.example/about" />',
      ),
    );
    // the request handler hands the page no address of its own
    const app = fs.readFileSync(
      path.join(__dirname, "..", "..", "src", "app.js"),
      "utf8",
    );
    assert.equal(app.indexOf("getRequestAbsoluteUrl"), -1);
  } finally {
    HAXCMS.request_url = requestUrl;
    site.manifest.metadata.site.domain = domain;
  }
});

test("getSiteMetadata resolves author data from manifest metadata and string authors", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  site.manifest.metadata.author = {
    name: "Meta Author",
    email: "meta@example.com",
    socialLink: "https://twitter.com/meta-author",
    image: "files/author.png",
  };
  const meta = await site.getSiteMetadata(null, "https://unit.example");
  assert.ok(
    meta.indexOf('"name":"Meta Author"') !== -1 ||
      meta.indexOf("Meta Author") !== -1,
  );
  assert.ok(meta.indexOf("twitter:creator") !== -1);
  assert.ok(meta.indexOf("@meta-author") !== -1);
  site.manifest.metadata.author = {};
  site.manifest.author = "String Author";
  const stringAuthorMeta = await site.getSiteMetadata(
    null,
    "https://unit.example",
  );
  assert.ok(stringAuthorMeta.indexOf("String Author") !== -1);
  site.manifest.author = { name: "Object Author", email: "obj@example.com" };
  site.manifest.metadata.author = { socialLink: "https://x.com/object-author" };
  const objectAuthorMeta = await site.getSiteMetadata(
    null,
    "https://unit.example",
  );
  assert.ok(objectAuthorMeta.indexOf("Object Author") !== -1);
  assert.ok(objectAuthorMeta.indexOf("@object-author") !== -1);
});

// haxtheweb/issues#3104
test("getSiteMetadata uses a license link, omits author email, and skips empty social images", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  site.manifest.license = "by-sa";
  site.manifest.metadata.author = {
    name: "Pat Author",
    email: "pat@example.edu",
  };
  site.manifest.metadata.theme.variables = {};
  site.manifest.metadata.site.logo = "";
  const meta = await site.getSiteMetadata(
    { id: "p1", slug: "about", title: "About", metadata: {} },
    "https://unit.example",
  );
  assert.ok(
    meta.indexOf(
      '<link rel="license" href="https://creativecommons.org/licenses/by-sa/4.0/"',
    ) !== -1,
  );
  assert.equal(meta.indexOf("cc:license"), -1);
  assert.equal(meta.indexOf("pat@example.edu"), -1);
  assert.ok(meta.indexOf('property="og:site_name"') !== -1);
  assert.equal(meta.indexOf('property="og:image"'), -1);
  assert.equal(meta.indexOf('property="twitter:image"'), -1);
  const jsonLd = JSON.parse(
    meta.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1],
  );
  const byType = {};
  jsonLd["@graph"].forEach((node) => {
    byType[node["@type"]] = node;
  });
  assert.equal(
    byType.WebSite.license,
    "https://creativecommons.org/licenses/by-sa/4.0/",
  );
  assert.equal(
    byType.WebPage.license,
    "https://creativecommons.org/licenses/by-sa/4.0/",
  );
  assert.equal(byType.Person.name, "Pat Author");
  assert.equal(byType.Person.email, undefined);
  // a theme banner becomes an absolute og:image against the site domain
  site.manifest.metadata.site.domain = "https://unit-website.example";
  site.manifest.metadata.theme.variables = { image: "files/banner.jpg" };
  const withImage = await site.getSiteMetadata(
    { id: "p1", slug: "about", title: "About", metadata: {} },
    "https://unit.example",
  );
  assert.ok(
    withImage.indexOf(
      'property="og:image" content="https://unit-website.example/files/banner.jpg"',
    ) !== -1,
  );
});

test("getSiteMetadata honors theme hex codes and cdn preconnect", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  site.manifest.metadata.theme.variables = { hexCode: "#123456" };
  const meta = await site.getSiteMetadata(null, "https://unit.example");
  assert.ok(meta.indexOf("#123456") !== -1);
  const cdnMeta = await site.getSiteMetadata(
    null,
    "https://unit.example",
    "https://cdn.example",
  );
  assert.ok(cdnMeta.indexOf("https://cdn.example") !== -1);
  assert.ok(
    cdnMeta.indexOf(
      '<link rel="preconnect" crossorigin href="https://cdn.example" />',
    ) !== -1,
  );
});

// every place a page head is written for: the preloads name what the first
// render imports, and only their base moves with the deployment
for (const deployment of [
  { name: "single site at the top level", context: "single" },
  {
    name: "single site in a sub-folder",
    context: "single",
    domain: "https://unit.example/courses/web",
  },
  {
    name: "vanity domain",
    context: "multisite",
    domain: "https://vanity.example",
  },
  { name: "multi-site", context: "multisite" },
  {
    name: "static host on the CDN",
    context: "single",
    cdn: "https://cdn.example/cdn/",
  },
  { name: "HAXiam (no import graph)", context: "multisite", private: true },
]) {
  test(`getSiteMetadata preloads only first-render modules: ${deployment.name}`, async () => {
    const site = await HAXCMS.loadSite("unit-website");
    const context = HAXCMS.operatingContext;
    const address = process.env.IAM_PRIVATE_ADDRESS_SPACE;
    HAXCMS.operatingContext = deployment.context;
    if (deployment.private) {
      process.env.IAM_PRIVATE_ADDRESS_SPACE = "1";
    }
    try {
      const meta = await site.getSiteMetadata(
        null,
        deployment.domain || "https://unit.example",
        deployment.cdn || "",
      );
      const prefix = `${deployment.cdn || "./"}build/es6/node_modules/`;
      const hints = [
        ...meta.matchAll(/<link rel="modulepreload" href="([^"]+)"/g),
      ].map((hint) => hint[1]);
      for (const file of [
        "@haxtheweb/wc-autoload/wc-autoload.js",
        "@haxtheweb/haxcms-elements/lib/core/haxcms-site-builder.js",
        "@haxtheweb/haxcms-elements/lib/core/HAXCMSLitElementTheme.js",
      ]) {
        assert.ok(hints.includes(prefix + file), file);
      }
      assert.ok(!hints.includes(`${prefix}@haxtheweb/utils/utils.js`));
      assert.equal(new Set(hints).size, hints.length);
    } finally {
      HAXCMS.operatingContext = context;
      if (address === undefined) {
        delete process.env.IAM_PRIVATE_ADDRESS_SPACE;
      } else {
        process.env.IAM_PRIVATE_ADDRESS_SPACE = address;
      }
    }
  });
}

test("getSiteMetadata emits verbatim hints for custom themes and registry-prefixed hints for registry themes", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  const originalThemePath = site.manifest.metadata.theme.path;
  // registry theme keeps the base + build/es6/node_modules/ prefix
  site.manifest.metadata.theme.path = "@haxtheweb/clean-two/clean-two.js";
  const registryMeta = await site.getSiteMetadata(null, "https://unit.example");
  assert.ok(
    registryMeta.indexOf(
      '<link rel="modulepreload" href="./build/es6/node_modules/@haxtheweb/clean-two/clean-two.js"',
    ) !== -1,
  );
  // one module hint per URL: a preload as=script beside the modulepreload
  // is a second request the module loader never reuses
  assert.equal(
    registryMeta.indexOf(
      '<link rel="preload" href="./build/es6/node_modules/@haxtheweb/clean-two/clean-two.js"',
    ),
    -1,
  );
  assert.equal(
    registryMeta.split(
      'href="./build/es6/node_modules/@haxtheweb/clean-two/clean-two.js"',
    ).length - 1,
    1,
  );
  // custom theme: site-relative path is emitted verbatim, never mangled
  site.manifest.metadata.theme.path = "./custom/build/custom.es6.js";
  const customMeta = await site.getSiteMetadata(null, "https://unit.example");
  assert.ok(
    customMeta.indexOf(
      '<link rel="modulepreload" href="./custom/build/custom.es6.js"',
    ) !== -1,
  );
  assert.equal(
    customMeta.indexOf(
      '<link rel="preload" href="./custom/build/custom.es6.js"',
    ),
    -1,
  );
  assert.equal(customMeta.indexOf("build/es6/node_modules/./custom"), -1);
  assert.equal(customMeta.indexOf("build/es6/node_modules/custom/"), -1);
  // the shell helper only admits registry-relative theme paths
  assert.equal(
    HAXCMS.buildShellModulepreloadPaths(
      site,
      "./",
      "./custom/build/custom.es6.js",
    ).indexOf("./custom/build/custom.es6.js"),
    -1,
  );
  assert.ok(
    HAXCMS.buildShellModulepreloadPaths(
      site,
      "./",
      "@haxtheweb/clean-two/clean-two.js",
    ).indexOf("@haxtheweb/clean-two/clean-two.js") !== -1,
  );
  site.manifest.metadata.theme.path = originalThemePath;
});

test("getSiteMetadata social cards, preconnects and the canonical default", async () => {
  const site = await HAXCMS.loadSite("unit-training");
  const settings = site.manifest.metadata.site.settings;
  const originalCanonical = settings.canonical;
  try {
    const home = site.manifest.items[0];
    const deep = site.manifest.items[site.manifest.items.length - 1];
    const homeMeta = await site.getSiteMetadata(home, "https://unit.example");
    const deepMeta = await site.getSiteMetadata(deep, "https://unit.example");
    // the front page describes the site; other pages are articles
    assert.ok(homeMeta.indexOf('property="og:type" content="website"') !== -1);
    if (site.manifest.items.length > 1) {
      assert.ok(
        deepMeta.indexOf('property="og:type" content="article"') !== -1,
      );
    }
    // twitter:site is an @handle, never a URL; HAXcms has none to give
    assert.equal(homeMeta.indexOf("twitter:site"), -1);
    // HAX serves its own fonts (webcomponents d-d-d/lib/fonts): a site
    // never opens a connection to Google Fonts
    assert.equal(homeMeta.indexOf("fonts.googleapis.com"), -1);
    assert.equal(homeMeta.indexOf("fonts.gstatic.com"), -1);
    for (const host of [
      "cdnjs.cloudflare.com",
      "i.creativecommons.org",
      "licensebuttons.net",
    ]) {
      assert.equal(
        homeMeta.indexOf('preconnect" crossorigin href="https://' + host),
        -1,
        host,
      );
    }
    // sites made before createSite stored the flag still get a canonical
    delete settings.canonical;
    const legacyMeta = await site.getSiteMetadata(
      home,
      "https://unit.example",
      "",
      "/home",
    );
    assert.ok(legacyMeta.indexOf('rel="canonical"') !== -1);
    settings.canonical = false;
    const offMeta = await site.getSiteMetadata(
      home,
      "https://unit.example",
      "",
      "/home",
    );
    assert.equal(offMeta.indexOf('rel="canonical"'), -1);
  } finally {
    settings.canonical = originalCanonical;
  }
});

test("getSiteMetadata uses the site domain for canonical and og urls", async () => {
  const site = await HAXCMS.loadSite("unit-training");
  site.manifest.metadata.site.domain = "https://unit-training.example";
  site.manifest.metadata.site.settings.canonical = true;
  const page = site.manifest.items[0];
  const meta = await site.getSiteMetadata(
    page,
    "https://ignored.example",
    "",
    "",
  );
  assert.ok(meta.indexOf("https://unit-training.example/start") !== -1);
});

test("getSitePageAttributes, getBaseTag, and service worker helpers", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  assert.ok(
    site.getSitePageAttributes().indexOf("oer:http://oerschema.org") !== -1,
  );
  assert.ok(site.getBaseTag().indexOf('<base href="') !== -1);
  assert.equal(site.getForceUpgrade(), "false");
  assert.equal(site.getServiceWorkerStatus(), false);
  const sw = site.getServiceWorkerScript();
  assert.ok(sw.indexOf("serviceWorker") !== -1);
  const disabled = site.getServiceWorkerScript(null, false, false);
  assert.ok(disabled.indexOf("Service worker disabled") !== -1);
  const explicit = site.getServiceWorkerScript("/custom-scope/", true, true);
  assert.ok(explicit.indexOf("/custom-scope/") !== -1);
});

test("getDefaultSiteBasePath and getPWAScopePath resolve base paths", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  assert.equal(site.getDefaultSiteBasePath(), "/_sites/unit-website/");
  site.manifest.metadata.site.domain = "https://unit-website.example";
  assert.equal(site.getPWAScopePath(), "/");
  site.manifest.metadata.site.domain = null;
  assert.equal(site.getPWAScopePath(), "/_sites/unit-website/");
});

test("getSocialShareImage resolves legacy file shapes and the theme banner", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  const page = site.manifest.items[0];
  page.metadata.files = [
    { type: "image/png", fullUrl: "files/legacy-image.png" },
  ];
  const legacyImage = site.getSocialShareImage(page);
  assert.equal(legacyImage, "files/legacy-image.png");
  page.metadata.files = ["unknown-uuid-shape"];
  const uuidMiss = site.getSocialShareImage(page);
  assert.notEqual(uuidMiss, "files/legacy-image.png");
  site.manifest.metadata.theme.variables = { image: "files/theme-banner.png" };
  // a bare object (not null) skips the broken loadNodeByLocation path
  assert.equal(site.getSocialShareImage({}), "files/theme-banner.png");
  // a page's own image wins over the theme banner (haxtheweb/issues#3104)
  page.metadata.files = [
    { type: "image/png", fullUrl: "files/legacy-image.png" },
  ];
  assert.equal(site.getSocialShareImage(page), "files/legacy-image.png");
  // no page image and no banner: the site logo, never the generic icon
  site.manifest.metadata.theme.variables = {};
  site.manifest.metadata.site.logo = "";
  assert.equal(await site.getSocialShareImageWithFallback({}), "");
});

test("getLogoSize falls back to the default icon and resizes a configured logo", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  // the boilerplate has no 16/32 icon; those sizes are the 32x32 favicon
  assert.equal(await site.getLogoSize("16", "16"), "assets/favicon.png");
  assert.equal(await site.getLogoSize("32", "32"), "assets/favicon.png");
  assert.equal(await site.getLogoSize("48", "48"), "assets/icon-48x48.png");
  for (const size of [
    "16",
    "32",
    "48",
    "72",
    "96",
    "144",
    "192",
    "256",
    "512",
  ]) {
    const icon = await site.getLogoSize(size, size);
    assert.ok(
      fs.existsSync(path.join(HAXCMS.boilerplatePath, "site", icon)),
      size + " -> " + icon + " ships in the boilerplate",
    );
  }
  const logoPath = path.join(site.siteDirectory, "files", "unit-logo.png");
  await sharp({
    create: { width: 64, height: 64, channels: 3, background: "#ff0000" },
  })
    .png()
    .toFile(logoPath);
  site.manifest.metadata.site.logo = "files/unit-logo.png";
  const resized = await site.getLogoSize("32", "32");
  assert.equal(resized, "files/haxcms-managed/32x32-unit-logo.png");
  assert.ok(fs.statSync(path.join(site.siteDirectory, resized)).isFile());
});

// ---------------------------------------------------------------------------
// managed files + legacy bootstrap upgrade
// ---------------------------------------------------------------------------
test("rebuildManagedFiles re-renders the managed template set", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  fs.writeFileSync(path.join(site.siteDirectory, "index.html"), "overwrite me");
  await site.rebuildManagedFiles();
  const indexHtml = fs.readFileSync(
    path.join(site.siteDirectory, "index.html"),
    "utf8",
  );
  assert.ok(indexHtml.indexOf("overwrite me") === -1);
  assert.ok(indexHtml.indexOf("<") !== -1);
});

function renderedShellFiles(site) {
  const sw = fs.readFileSync(
    path.join(site.siteDirectory, "service-worker.js"),
    "utf8",
  );
  const match = sw.match(/var shellFiles = ([\s\S]*?);\n/);
  assert.ok(match, "shellFiles rendered");
  return JSON.parse(match[1]);
}

test("service worker precaches only the shell, never pages or uploads", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  fs.writeFileSync(
    path.join(site.siteDirectory, "files", "unit-lecture.pdf"),
    Buffer.alloc(1024, 65),
  );
  await site.rebuildManagedFiles();
  const locations = renderedShellFiles(site).map((item) => item[0]);
  for (const location of locations) {
    assert.ok(!location.startsWith("files/"), location);
    assert.ok(!location.startsWith("pages/"), location);
  }
  assert.ok(locations.indexOf("site.json") !== -1);
  assert.ok(locations.indexOf("offline.html") !== -1);
});

test("service worker lists each shell location once (haxtheweb/issues#3322)", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  const logo = site.manifest.metadata.site.logo;
  try {
    // a logo that is not under files/ resolves to a shipped icon per size
    site.manifest.metadata.site.logo = "assets/banner.jpg";
    await site.rebuildManagedFiles();
    const locations = renderedShellFiles(site).map((item) => item[0]);
    assert.equal(new Set(locations).size, locations.length, locations.join());
    assert.ok(locations.indexOf("assets/icon-192x192.png") !== -1);
  } finally {
    site.manifest.metadata.site.logo = logo;
  }
});

test("static shells carry the site title, description, color and image (haxtheweb/issues#3327)", async () => {
  const site = await HAXCMS.createSite("unit-static-meta");
  site.manifest.title = 'Tom\'s "R&D" <site>';
  site.manifest.description = "Learn <b>things</b> & more";
  site.manifest.metadata.theme = site.manifest.metadata.theme || {};
  site.manifest.metadata.theme.variables =
    site.manifest.metadata.theme.variables || {};
  site.manifest.metadata.theme.variables.hexCode = "#123456";
  site.manifest.metadata.theme.variables.image = "files/hero.jpg";
  await site.rebuildManagedFiles();
  for (const file of ["index.html", "ghpages.html"]) {
    const html = fs.readFileSync(path.join(site.siteDirectory, file), "utf8");
    assert.equal(html.indexOf("{{"), -1, file + " has no Twig left");
    assert.ok(
      html.indexOf(
        "<title>Tom&#039;s &quot;R&amp;D&quot; &lt;site&gt;</title>",
      ) !== -1,
      file + " title",
    );
    assert.ok(
      html.indexOf(
        '<meta name="description" content="Learn &lt;b&gt;things&lt;/b&gt; &amp; more" />',
      ) !== -1,
      file + " description",
    );
    assert.ok(
      html.indexOf('<meta name="theme-color" content="#123456">') !== -1,
      file + " theme-color",
    );
    assert.ok(
      html.indexOf(
        '<meta name="og:image" property="og:image" content="files/hero.jpg" />',
      ) !== -1,
      file + " og:image",
    );
  }
  // no description: the title stands in; no banner or files/ logo: no image
  site.manifest.description = "";
  site.manifest.metadata.theme.variables.image = "";
  site.manifest.metadata.site.logo = "assets/banner.jpg";
  await site.rebuildManagedFiles();
  const html = fs.readFileSync(
    path.join(site.siteDirectory, "index.html"),
    "utf8",
  );
  assert.ok(
    html.indexOf(
      '<meta name="description" content="Tom&#039;s &quot;R&amp;D&quot; &lt;site&gt;" />',
    ) !== -1,
  );
  assert.equal(html.indexOf('property="og:image"'), -1);
  assert.equal(html.indexOf('property="twitter:image"'), -1);
});

test("service worker version follows content, not file size", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  const siteJson = path.join(site.siteDirectory, "site.json");
  const json = fs.readFileSync(siteJson, "utf8");
  try {
    await site.rebuildManagedFiles();
    const before = JSON.stringify(renderedShellFiles(site));
    // a same-size edit (a typo fix) must still give visitors a new shell
    const edited = json.replace(/("title":\s*")(.)/, function (m, prefix, c) {
      return prefix + (c === "Z" ? "Y" : "Z");
    });
    assert.equal(edited.length, json.length);
    assert.notEqual(edited, json);
    fs.writeFileSync(siteJson, edited);
    await site.rebuildManagedFiles();
    assert.notEqual(JSON.stringify(renderedShellFiles(site)), before);
  } finally {
    fs.writeFileSync(siteJson, json);
  }
});

// Security (SEC-SANITIZE): a malicious site title/description must not break the
// managed JSON/XML files or inject keys/elements, and ordinary punctuation
// must stay literal (no HTML entities in JSON / llms.txt).
test("static shells name the site's language, which the front end translates into", async () => {
  const site = await HAXCMS.createSite("unit-shell-language");
  const htmlTag = (file) =>
    fs
      .readFileSync(path.join(site.siteDirectory, file), "utf8")
      .match(/<html[^\n]*/)[0];
  const settings = () => {
    const meta = site.manifest.metadata.site;
    meta.settings = meta.settings || {};
    return meta.settings;
  };
  for (const [lang, expected] of [
    ["fr", "fr"],
    ["pt-BR", "pt-BR"],
    // no setting: the default every site had
    ["", "en-US"],
    // Security (SEC-SANITIZE): a setting never closes the attribute
    ['"><script>', "&quot;&gt;&lt;script&gt;"],
  ]) {
    settings().lang = lang;
    await site.rebuildManagedFiles();
    // index.html: Node, single sites and static builds; ghpages.html: Pages
    for (const file of ["index.html", "ghpages.html"]) {
      assert.equal(htmlTag(file), `<html lang="${expected}">`, file);
    }
  }
});

test("a title changed in place reaches manifest.json (haxtheweb/issues#3593 T6)", async () => {
  const {
    applySiteDetailOperation,
  } = require("../../src/lib/siteDetailOperations.js");
  const site = await HAXCMS.loadSite("unit-website");
  const manifestPath = path.join(site.siteDirectory, "manifest.json");
  const before = site.manifest.title;
  const beforeDescription = site.manifest.description;
  await site.rebuildManagedFiles();
  assert.equal(JSON.parse(fs.readFileSync(manifestPath, "utf8")).name, before);
  try {
    await applySiteDetailOperation(site, {
      operation: "setTitle",
      title: "Renamed in place",
    });
    assert.equal(
      JSON.parse(fs.readFileSync(manifestPath, "utf8")).name,
      "Renamed in place",
    );
    await applySiteDetailOperation(site, {
      operation: "setDescription",
      description: "Said another way",
    });
    assert.equal(
      JSON.parse(fs.readFileSync(manifestPath, "utf8")).description,
      "Said another way",
    );
  } finally {
    await applySiteDetailOperation(site, {
      operation: "setTitle",
      title: before,
    });
    await applySiteDetailOperation(site, {
      operation: "setDescription",
      description: beforeDescription || "",
    });
  }
});

test("rebuildManagedFiles keeps manifest.json / package.json / imsmanifest.xml well-formed with a malicious title", async () => {
  const site = await HAXCMS.createSite("unit-twig-evil");
  site.manifest.title =
    'Evil "title", "injected": "yes\n\r\tline2 \\ \u0001\u007f <b>&</b>';
  site.manifest.description = 'Desc "}, "pwn": {"a": "\nnext\\"line';
  await site.rebuildManagedFiles();
  const manifest = JSON.parse(
    fs.readFileSync(path.join(site.siteDirectory, "manifest.json"), "utf8"),
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(manifest, "injected"),
    false,
  );
  assert.equal(Object.prototype.hasOwnProperty.call(manifest, "pwn"), false);
  assert.equal(
    manifest.name,
    'Evil "title", "injected": "yes   line2   <b>&</b>',
  );
  assert.equal(manifest.description, 'Desc "}, "pwn": {"a": " next"line');
  const pkg = JSON.parse(
    fs.readFileSync(path.join(site.siteDirectory, "package.json"), "utf8"),
  );
  assert.equal(Object.prototype.hasOwnProperty.call(pkg, "pwn"), false);
  assert.equal(pkg.description, manifest.description);
  const ims = fs.readFileSync(
    path.join(site.siteDirectory, "imsmanifest.xml"),
    "utf8",
  );
  assert.equal(
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(ims),
    false,
    "no XML-illegal control chars",
  );
  assert.ok(
    ims.indexOf("<b>") === -1,
    "title markup is escaped in imsmanifest.xml",
  );
  assert.ok(ims.indexOf("&lt;b&gt;&amp;&lt;/b&gt;") !== -1);
  assert.ok(ims.indexOf("Evil &quot;title&quot;") !== -1);
});

// haxtheweb/issues#3186: existing sites migrate to managed blocks
test("rebuildManagedFiles migrates unmarked legacy files to managed blocks", async () => {
  const site = await HAXCMS.createSite("unit-managed-legacy");
  const dir = site.siteDirectory;
  const boilerplateAgents = fs.readFileSync(
    path.join(REPO_ROOT, "src", "boilerplate", "site", "AGENTS.md"),
    "utf8",
  );
  const legacyAgents = fs.readFileSync(
    path.join(
      REPO_ROOT,
      "test",
      "fixtures",
      "managed-files",
      "agents-md-legacy.txt",
    ),
    "utf8",
  );
  // a released, untouched AGENTS.md and an always-managed .htaccess
  fs.writeFileSync(path.join(dir, "AGENTS.md"), legacyAgents);
  fs.writeFileSync(path.join(dir, ".htaccess"), "# old unmarked copy\n");
  await site.rebuildManagedFiles();
  assert.equal(
    fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"),
    boilerplateAgents,
    "untouched legacy AGENTS.md becomes the baseline",
  );
  const htaccess = fs.readFileSync(path.join(dir, ".htaccess"), "utf8");
  assert.ok(htaccess.indexOf("# BEGIN HAXcms managed") === 0);
  assert.ok(htaccess.indexOf("old unmarked copy") === -1);
  // an edited, unmarked AGENTS.md keeps every owner line below the block
  const edited = legacyAgents + "\nOwner rule: ask before publishing.\n";
  fs.writeFileSync(path.join(dir, "AGENTS.md"), edited);
  await site.rebuildManagedFiles();
  const agents = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
  assert.ok(agents.indexOf("<!-- haxcms:managed:start -->") === 0);
  assert.ok(agents.endsWith(edited));
  await site.rebuildManagedFiles();
  assert.equal(
    fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"),
    agents,
    "a second rebuild changes nothing",
  );
});

test("rebuildManagedFiles tolerates page locations that are object prototype keys", async () => {
  const site = await HAXCMS.createSite("unit-managed-proto");
  ["constructor", "toString", "__proto__"].forEach((location, i) => {
    site.manifest.items.push({
      id: "proto-" + i,
      title: location,
      location: location,
      metadata: {},
    });
  });
  await assert.doesNotReject(site.rebuildManagedFiles());
});

test("rebuildManagedFiles never writes through a symlinked managed file", async () => {
  const site = await HAXCMS.createSite("unit-managed-symlink");
  const outside = path.join(tempRoot, "outside-robots.txt");
  fs.writeFileSync(outside, "outside the site\n");
  const robots = path.join(site.siteDirectory, "robots.txt");
  fs.removeSync(robots);
  fs.symlinkSync(outside, robots);
  await site.rebuildManagedFiles();
  assert.equal(fs.readFileSync(outside, "utf8"), "outside the site\n");
  assert.ok(fs.lstatSync(robots).isSymbolicLink());
});

test("rebuildManagedFiles keeps owner keys in package.json", async () => {
  const site = await HAXCMS.createSite("unit-managed-pkg");
  const pkgPath = path.join(site.siteDirectory, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  pkg.scripts = Object.assign({}, pkg.scripts, { "owner:lint": "eslint ." });
  pkg.ownerField = true;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  await site.rebuildManagedFiles();
  const after = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  assert.equal(after.scripts["owner:lint"], "eslint .");
  assert.equal(after.ownerField, true);
  assert.equal(after.description, site.manifest.description);
});

test("rebuildManagedFiles does not copy llms.txt from the boilerplate", async () => {
  const site = await HAXCMS.createSite("unit-managed-llms");
  assert.equal(
    Object.values(site.getManagedTemplateFiles()).indexOf("llms.txt"),
    -1,
  );
  await site.rebuildManagedFiles();
  // still generated from the outline by updateAlternateFormats("llms")
  const llms = fs.readFileSync(
    path.join(site.siteDirectory, "llms.txt"),
    "utf8",
  );
  assert.ok(llms.indexOf("## Pages") !== -1);
});

test("managed JSON / text keep ordinary punctuation literal (no html entities)", async () => {
  const site = await HAXCMS.createSite("unit-twig-punct");
  site.manifest.title = 'Tom\'s R&D "x"';
  site.manifest.description = 'Q&A <intro> it\'s "fine"';
  await site.rebuildManagedFiles();
  const manifest = JSON.parse(
    fs.readFileSync(path.join(site.siteDirectory, "manifest.json"), "utf8"),
  );
  assert.equal(manifest.name, 'Tom\'s R&D "x"');
  assert.equal(manifest.description, 'Q&A <intro> it\'s "fine"');
  const pkg = JSON.parse(
    fs.readFileSync(path.join(site.siteDirectory, "package.json"), "utf8"),
  );
  assert.equal(pkg.description, 'Q&A <intro> it\'s "fine"');
  const ims = fs.readFileSync(
    path.join(site.siteDirectory, "imsmanifest.xml"),
    "utf8",
  );
  assert.ok(
    ims.indexOf("<title>Tom&apos;s R&amp;D &quot;x&quot;</title>") !== -1,
  );
});

test("managedTemplateVarsFor escapes title/description per managed format", () => {
  const { managedTemplateVarsFor } = require("../../src/lib/HAXCMS.js");
  const vars = {
    title: 'Tom\'s R&D "x"\n\\',
    description: undefined,
    other: "<keep>",
  };
  const json = managedTemplateVarsFor("manifest.json", vars);
  assert.equal(json.title, 'Tom\'s R&D \\"x\\" ');
  assert.equal(json.description, "");
  // every other value a non-HTML managed template prints is HTML-escaped
  // (the text PHP Twig's autoescape gives), so it cannot close the JSON
  // string or XML node around it
  assert.equal(json.other, "&lt;keep&gt;");
  const settings = {
    title: "T",
    description: "D",
    short: 'a","start_url":"x',
    hexCode: '#000"/><x>',
    domain: "https://example.com/<a>",
    logo72x72: "assets/icon-72x72.png",
    basePath: "/",
    count: 3,
  };
  [
    "manifest.json",
    "package.json",
    "imsmanifest.xml",
    "browserconfig.xml",
    "robots.txt",
    "llms.txt",
  ].forEach((file) => {
    const out = managedTemplateVarsFor(file, settings);
    assert.equal(out.short, "a&quot;,&quot;start_url&quot;:&quot;x");
    assert.equal(out.hexCode, "#000&quot;/&gt;&lt;x&gt;");
    assert.equal(out.domain, "https://example.com/&lt;a&gt;");
    assert.equal(out.logo72x72, "assets/icon-72x72.png");
    assert.equal(out.basePath, "/");
    assert.equal(out.count, 3);
  });
  // the shared vars object is never changed in place
  assert.equal(settings.short, 'a","start_url":"x');
  assert.equal(managedTemplateVarsFor("package.json", vars).title, json.title);
  assert.equal(
    managedTemplateVarsFor("imsmanifest.xml", vars).title,
    "Tom&apos;s R&amp;D &quot;x&quot; ",
  );
  assert.equal(
    managedTemplateVarsFor("llms.txt", vars).title,
    'Tom\'s R&D "x" ',
  );
  // the static html shells escape every value they print (Twig html
  // autoescape in PHP gives the same text)
  const htmlVars = Object.assign({}, vars, {
    hexCode: '#000"><script>',
    metaDescription: "<b>R&D</b>",
    socialImage: "files/a'b.png",
  });
  ["index.html", "ghpages.html"].forEach((file) => {
    const html = managedTemplateVarsFor(file, htmlVars);
    assert.equal(html.title, "Tom&#039;s R&amp;D &quot;x&quot; ");
    assert.equal(html.hexCode, "#000&quot;&gt;&lt;script&gt;");
    assert.equal(html.metaDescription, "&lt;b&gt;R&amp;D&lt;/b&gt;");
    assert.equal(html.socialImage, "files/a&#039;b.png");
    assert.equal(html.other, "<keep>");
  });
  // other templates get the shared vars object untouched
  assert.equal(managedTemplateVarsFor("404.html", vars), vars);
});

test("sanitizeManagedTemplateText follows the PHP parity rule", () => {
  const { sanitizeManagedTemplateText } = require("../../src/lib/HAXCMS.js");
  assert.equal(sanitizeManagedTemplateText("a\r\nb\tc"), "a  b c");
  assert.equal(sanitizeManagedTemplateText("x\u0000\u0001\u001f\u007fy"), "xy");
  assert.equal(sanitizeManagedTemplateText("back\\slash\\"), "backslash");
  assert.equal(
    sanitizeManagedTemplateText('keep "quotes" & <tags> é ☃'),
    'keep "quotes" & <tags> é ☃',
  );
  assert.equal(sanitizeManagedTemplateText(undefined), undefined);
  assert.equal(sanitizeManagedTemplateText(null), null);
});

test("maybeUpgradeLegacyBootstrap rebuilds managed files when a legacy bootstrap is detected", async () => {
  const legacy = await HAXCMS.createSite("unit-legacy");
  fs.writeFileSync(
    path.join(legacy.siteDirectory, "index.html"),
    "<html><head>@lrnwebcomponents legacy</head><body>legacy</body></html>",
  );
  await legacy.maybeUpgradeLegacyBootstrap();
  const upgraded = fs.readFileSync(
    path.join(legacy.siteDirectory, "index.html"),
    "utf8",
  );
  assert.ok(upgraded.indexOf("@lrnwebcomponents") === -1);
});

test("maybeUpgradeLegacyBootstrap is a no-op without the legacy tell", async () => {
  const site = await HAXCMS.loadSite("unit-legacy");
  await site.maybeUpgradeLegacyBootstrap();
  assert.ok(fs.statSync(path.join(site.siteDirectory, "index.html")).isFile());
});

test("maybeUpgradeLegacyBootstrap still upgrades an index.html replaced after a modern check", async () => {
  const site = await HAXCMS.loadSite("unit-legacy");
  const indexPath = path.join(site.siteDirectory, "index.html");
  // first call sees the modern bootstrap and remembers that answer
  await site.maybeUpgradeLegacyBootstrap();
  await site.maybeUpgradeLegacyBootstrap();
  // a legacy bootstrap copied in later (new mtime/size) is still detected
  fs.writeFileSync(
    indexPath,
    "<html><head>@lrnwebcomponents copied back in</head><body></body></html>",
  );
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(indexPath, later, later);
  const reloaded = await HAXCMS.loadSite("unit-legacy");
  await reloaded.maybeUpgradeLegacyBootstrap();
  assert.ok(
    fs.readFileSync(indexPath, "utf8").indexOf("@lrnwebcomponents") === -1,
  );
});

test("a new site is stamped current, so its first load does not rebuild", async () => {
  const site = await HAXCMS.createSite("unit-stamp-new");
  const rec = managedFilesStamp.readRecord(
    HAXCMS.configDirectory,
    site.manifest.id,
  );
  assert.ok(rec);
  assert.equal(rec.state, "done");
  clearManagedFilesCurrentCache();
  const loaded = await HAXCMS.loadSite("unit-stamp-new");
  assert.equal(await loaded.maybeRefreshManagedFiles(), false);
});

test("maybeRefreshManagedFiles refreshes a site with no stamp once, then never again", async () => {
  const site = await HAXCMS.createSite("unit-stamp-first");
  fs.rmSync(
    managedFilesStamp.recordPath(HAXCMS.configDirectory, site.manifest.id),
    { force: true },
  );
  const buildPath = path.join(site.siteDirectory, "build.js");
  fs.writeFileSync(buildPath, "// stale managed file\n");
  clearManagedFilesCurrentCache();
  const loaded = await HAXCMS.loadSite("unit-stamp-first");
  assert.notEqual(
    fs.readFileSync(buildPath, "utf8"),
    "// stale managed file\n",
  );
  const rec = managedFilesStamp.readRecord(
    HAXCMS.configDirectory,
    site.manifest.id,
  );
  assert.equal(rec.state, "done");
  assert.equal(rec.fingerprint, await loaded.getManagedFilesFingerprint());
  fs.writeFileSync(buildPath, "// edited after refresh\n");
  const again = await HAXCMS.loadSite("unit-stamp-first");
  assert.equal(await again.maybeRefreshManagedFiles(), false);
  assert.equal(fs.readFileSync(buildPath, "utf8"), "// edited after refresh\n");
});

test("loadSite refreshes a site whose stamp names another fingerprint", async () => {
  const site = await HAXCMS.createSite("unit-stamp-old");
  const buildPath = path.join(site.siteDirectory, "build.js");
  // the site as an older build left it: a stamp that has never seen this
  // build's fingerprint (createSite stamped the current one, so replace it)
  fs.writeFileSync(
    managedFilesStamp.recordPath(HAXCMS.configDirectory, site.manifest.id),
    JSON.stringify({
      version: 1,
      fingerprint: "0".repeat(64),
      state: "done",
      applied: ["0".repeat(64)],
    }),
  );
  fs.writeFileSync(buildPath, "// stale managed file\n");
  clearManagedFilesCurrentCache();
  const loaded = await HAXCMS.loadSite("unit-stamp-old");
  assert.ok(loaded);
  assert.notEqual(
    fs.readFileSync(buildPath, "utf8"),
    "// stale managed file\n",
  );
  assert.equal(
    managedFilesStamp.readRecord(HAXCMS.configDirectory, site.manifest.id)
      .fingerprint,
    await loaded.getManagedFilesFingerprint(),
  );
});

test("a failed refresh is stamped started and not retried for the same fingerprint", async () => {
  const site = await HAXCMS.createSite("unit-stamp-fail");
  managedFilesStamp.writeRecord(
    HAXCMS.configDirectory,
    site.manifest.id,
    "0".repeat(64),
    "done",
  );
  let calls = 0;
  const broken = async () => {
    calls++;
    throw new Error("broken template");
  };
  // new objects each time, built from disk, so only the stamp can stop a retry
  const first = await HAXCMS.loadSite("unit-stamp-fail");
  // loadSite already refreshed it (real rebuild); make the stamp stale
  // again: one that has never seen this build's fingerprint
  fs.writeFileSync(
    managedFilesStamp.recordPath(HAXCMS.configDirectory, site.manifest.id),
    JSON.stringify({
      version: 1,
      fingerprint: "1".repeat(64),
      state: "done",
      applied: ["1".repeat(64)],
    }),
  );
  clearManagedFilesCurrentCache();
  const a = new HAXCMSSite();
  await a.load(
    first.directory,
    first.basePath,
    first.manifest.metadata.site.name,
  );
  a.rebuildManagedFiles = broken;
  assert.equal(await a.maybeRefreshManagedFiles(), false);
  assert.equal(calls, 1);
  assert.equal(
    managedFilesStamp.readRecord(HAXCMS.configDirectory, site.manifest.id)
      .state,
    "started",
  );
  clearManagedFilesCurrentCache();
  const b = new HAXCMSSite();
  await b.load(
    first.directory,
    first.basePath,
    first.manifest.metadata.site.name,
  );
  b.rebuildManagedFiles = broken;
  assert.equal(await b.maybeRefreshManagedFiles(), false);
  assert.equal(calls, 1);
});

test("maybeRefreshManagedFiles never rebuilds when the stamp cannot be written", async () => {
  const site = await HAXCMS.loadSite("unit-stamp-old");
  let calls = 0;
  site.rebuildManagedFiles = async () => {
    calls++;
  };
  const saved = HAXCMS.configDirectory;
  const blocker = path.join(tempRoot, "stamp-not-a-dir");
  fs.writeFileSync(blocker, "x");
  try {
    HAXCMS.configDirectory = blocker;
    clearManagedFilesCurrentCache();
    assert.equal(await site.maybeRefreshManagedFiles(), false);
    HAXCMS.configDirectory = "";
    assert.equal(await site.maybeRefreshManagedFiles(), false);
  } finally {
    HAXCMS.configDirectory = saved;
  }
  assert.equal(calls, 0);
});

test("cleanSearchData matches the vectors shared with haxcms-php", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const vectors = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "..", "fixtures", "search-index-vectors.json"),
      "utf8",
    ),
  );
  assert.ok(vectors.cases.length > 10);
  for (const vector of vectors.cases) {
    assert.equal(
      site.cleanSearchData(vector.input),
      vector.expected,
      vector.name,
    );
  }
  // not text: nothing to index
  assert.equal(site.cleanSearchData(null), "");
  assert.equal(site.cleanSearchData(undefined), "");
  assert.equal(site.cleanSearchData(42), "");
});

test("cleanSearchData keeps each word once, in first-seen order, on a large page", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const words = [];
  for (let i = 0; i < 20000; i++) {
    words.push("word" + (i % 5000));
  }
  const started = Date.now();
  const cleaned = site.cleanSearchData("<p>" + words.join("</p><p>") + "</p>");
  assert.ok(Date.now() - started < 2000);
  const out = cleaned.split(" ");
  assert.equal(out.length, 5000);
  assert.equal(out[0], "word0");
  assert.equal(out[4999], "word4999");
});

test("lunrSearchIndex: one entry per published page, in the shape haxcms-php writes", async () => {
  const site = await HAXCMS.loadSite("unit-import");
  const first = site.manifest.items[0];
  const items = [
    first,
    Object.assign({}, first, {
      id: "item-aaaa-bbbb-cccc-dddd-eeee-ffff-0000-1111",
      title: "Draft page",
      slug: "draft-page",
      description: "<b>Not</b> ready",
      metadata: Object.assign({}, first.metadata, { published: false }),
    }),
    Object.assign({}, first, {
      id: "item-aaaa-bbbb-cccc-dddd-eeee-ffff-0000-2222",
      title: "No file",
      slug: "no-file",
      description: "<b>Bold</b> summary",
      location: "pages/does-not-exist/index.html",
      metadata: { created: 1234 },
    }),
  ];
  const index = await site.lunrSearchIndex(items);
  // the unpublished page is not in the public index at all
  assert.equal(index.length, 2);
  assert.equal(JSON.stringify(index).indexOf("Draft page"), -1);
  assert.deepEqual(Object.keys(index[0]), [
    "id",
    "title",
    "created",
    "location",
    "description",
    "text",
  ]);
  // "item-" and every dash removed, 29 characters at most
  assert.equal(index[1].id, "aaaabbbbccccddddeeeeffff00002");
  assert.equal(index[1].created, 1234);
  assert.equal(index[1].location, "no-file");
  assert.equal(index[1].description, "Bold summary");
  // a page whose file cannot be read is still listed, found by its title
  assert.equal(index[1].text, "");
});

// ---------------------------------------------------------------------------
// node field schema cascade + settings forms
// ---------------------------------------------------------------------------
test("loadNodeFieldSchema walks the core cascade and returns the schema/values pair", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  const page = site.manifest.items[0];
  // strict-mode fix: `response` used to be an undeclared global that threw
  // (class bodies are strict); the walk now returns its result
  const result = await site.loadNodeFieldSchema(page);
  assert.ok(result && result.haxSchema);
  assert.equal(result.values.title, page.title);
});

test("loadNodeFieldSchema cascade branches currently reject on the object-initial push", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  const page = site.manifest.items[0];
  // fields.configure / fields.advanced are object-initialized but merged
  // with Array.push, so any config / theme / site field set that declares
  // configure or advanced rejects; documented here until that is fixed.
  HAXCMS.config.node.fields = {
    configure: { unitConfigField: { property: "unitConfigField" } },
  };
  try {
    await assert.rejects(() => site.loadNodeFieldSchema(page));
  } finally {
    delete HAXCMS.config.node.fields;
  }
  const themeFieldsDir = path.join(runtimeRoot, "build", "es6", "node_modules");
  fs.ensureDirSync(themeFieldsDir);
  fs.writeFileSync(
    path.join(themeFieldsDir, "unit-theme-fields.json"),
    JSON.stringify({
      configure: { unitThemeField: { property: "unitThemeField" } },
    }),
  );
  site.manifest.metadata.theme.fields = "unit-theme-fields.json";
  try {
    await assert.rejects(() => site.loadNodeFieldSchema(page));
  } finally {
    delete site.manifest.metadata.theme.fields;
  }
  site.manifest.metadata.node.fields = {
    configure: { unitSiteField: { property: "unitSiteField" } },
  };
  try {
    await assert.rejects(() => site.loadNodeFieldSchema(page));
  } finally {
    delete site.manifest.metadata.node.fields;
  }
});

test("siteSettingsForm and siteSettingsValue resolve the settings form and values", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  site.manifest.metadata.theme.variables = {
    cssVariable: "--simple-colors-default-theme-primary-7",
  };
  site.manifest.metadata.theme.regions = {
    header: "pages/region-node/index.html",
  };
  // siteSettingsValue loads a fresh manifest from disk, so persist the
  // mutations first for the deep lookups to resolve against them
  await site.save();
  const form = await HAXCMS.siteSettingsForm({
    site: { name: "unit-website" },
  });
  assert.ok(form);
  const value = await HAXCMS.siteSettingsValue({
    site: { name: "unit-website" },
  });
  assert.ok(value);
  assert.equal(value["manifest"]["site"]["manifest-title"], "unit-website");
  assert.equal(
    value["manifest"]["theme"]["manifest-metadata-theme-variables-cssVariable"],
    "primary",
  );
  // the region pickers are retired: region content is region records
  assert.equal(value["manifest"]["theme"]["regions"], undefined);
});

// ---------------------------------------------------------------------------
// itemFromParams + save
// ---------------------------------------------------------------------------
test("itemFromParams slugs from the title when no location was supplied", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  const item = site.itemFromParams({
    node: { title: "Title Only Page", id: "title-only" },
    parent: "",
    description: "",
    metadata: null,
  });
  assert.equal(item.parent, null);
  assert.ok(item.slug.indexOf("title-only-page") === 0);
});

// Security (SEC-SANITIZE): the single-page create path stores plain text
// titles, like addPage / saveOutline / saveNode (haxtheweb/issues#3251).
// Same cases as PHP HAXCMSSiteMutationsTest::testItemFromParams*Title*.
test("itemFromParams stores the title as plain text", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  const cases = [
    ["<img src=x onerror=alert(1)><b>Hello</b>", "Hello"],
    ["&lt;img src=x onerror=alert(1)&gt;Hi", "Hi"],
    ["<script>alert(1)</script>Safe", "alert(1)Safe"],
    ["Line\nOne\nTwo", "LineOneTwo"],
    ["Plain & simple", "Plain & simple"],
  ];
  for (const [raw, expected] of cases) {
    const item = site.itemFromParams({ node: { title: raw } });
    assert.equal(item.title, expected, raw);
    assert.equal(item.title.includes("<"), false, raw);
  }
});

test("itemFromParams slugs from the plain title", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  const item = site.itemFromParams({
    node: { title: "<b>Bold</b> <i>Move</i>" },
  });
  assert.equal(item.title, "Bold Move");
  assert.ok(item.slug.indexOf("bold-move") === 0, item.slug);
});

test("itemFromParams falls back to the addPage default for a markup-only title", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  for (const raw of [
    "<img src=x onerror=alert(1)>",
    "",
    null,
    undefined,
    "null",
    " NULL ",
    "   ",
  ]) {
    const item = site.itemFromParams({ node: { title: raw } });
    assert.equal(item.title, "New page", String(raw));
  }
});

test("itemFromParams stores a title without leading or trailing white space", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  const item = site.itemFromParams({
    node: { title: "  Padded <b>title</b> " },
  });
  assert.equal(item.title, "Padded title");
});

test("itemFromParams merges request metadata through the page sanitiser", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  const requestMetadata = {
    published: false,
    hideInMenu: true,
    tags: "alpha,beta",
  };
  const item = site.itemFromParams({
    node: { title: "With Metadata", id: "with-metadata" },
    metadata: requestMetadata,
  });
  assert.equal(item.metadata.published, false);
  assert.equal(item.metadata.hideInMenu, true);
  assert.equal(item.metadata.tags, "alpha,beta");
  assert.equal(typeof item.metadata.created, "number");
  assert.equal(typeof item.metadata.updated, "number");
  // the request object is copied, not adopted: stamps never leak back into it
  assert.notEqual(item.metadata, requestMetadata);
  assert.equal(
    Object.prototype.hasOwnProperty.call(requestMetadata, "created"),
    false,
  );
});

test("itemFromParams drops forbidden metadata keys like addPage does", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  const metadata = JSON.parse(
    '{"__proto__": {"polluted": true}, "published": true}',
  );
  const item = site.itemFromParams({
    node: { title: "Sanitised Metadata", id: "sanitised-metadata" },
    metadata: metadata,
  });
  assert.equal(item.metadata.published, true);
  assert.equal(
    Object.prototype.hasOwnProperty.call(item.metadata, "__proto__"),
    false,
  );
  assert.equal({}.polluted, undefined);
});

test("save persists the manifest with and without reordering", async () => {
  const site = await HAXCMS.loadSite("unit-website");
  site.manifest.items[0].title = "Saved Title";
  await site.save();
  await site.save(false);
  const reloaded = await HAXCMS.loadSite("unit-website");
  assert.equal(reloaded.manifest.items[0].title, "Saved Title");
});

test("getManagedTemplateFiles lists the managed file map", async () => {
  const site = new HAXCMSSite();
  const templates = site.getManagedTemplateFiles();
  assert.equal(templates["index"], "index.html");
  assert.equal(templates["sw"], "service-worker.js");
  assert.equal(templates["404"], "404.html");
  assert.equal(templates["fileshtaccess"], "files/.htaccess");
});

test("addPage resolves only after the search index and feeds include the new page", async () => {
  const site = await HAXCMS.loadSite("unit-site");
  const title = "Indexed On Return " + Date.now();
  const page = await site.addPage(null, title, "default", "indexed-on-return");
  // no waiting: the rebuild must already be on disk when addPage returns
  const index = JSON.parse(
    fs.readFileSync(
      path.join(site.siteDirectory, "lunrSearchIndex.json"),
      "utf8",
    ),
  );
  assert.ok(
    index.some((entry) => entry.title === title),
    "new page missing from lunrSearchIndex.json",
  );
  assert.ok(page && page.id);
  const llms = fs.readFileSync(
    path.join(site.siteDirectory, "llms.txt"),
    "utf8",
  );
  assert.ok(llms.indexOf(title) !== -1, "new page missing from llms.txt");
});

test("addPage still returns the page when the generated-files rebuild fails", async (t) => {
  const site = await HAXCMS.loadSite("unit-site");
  const warn = t.mock.method(console, "warn", () => {});
  t.mock.method(site, "lunrSearchIndex", async () => {
    throw new Error("index build failed");
  });
  const page = await site.addPage(
    null,
    "Rebuild Fails",
    "default",
    "rebuild-fails",
  );
  assert.ok(page && page.id);
  assert.ok(
    warn.mock.calls.some((c) =>
      String(c.arguments[0]).includes("index build failed"),
    ),
  );
});

// haxtheweb/issues#3337: theme/ left the boilerplate. New sites are created
// without it, and a site that already has the folder keeps every file in it.
test("a new site has no theme/ folder and still has its custom build", async () => {
  const site = await HAXCMS.createSite("unit-no-theme-folder");
  const dir = site.siteDirectory;
  assert.equal(fs.pathExistsSync(path.join(dir, "theme")), false);
  assert.ok(
    fs.pathExistsSync(path.join(dir, "custom", "build", "custom.es6.js")),
  );
  const agents = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
  assert.equal(agents.indexOf("theme/theme."), -1);
});

test("rebuildManagedFiles leaves an existing site's theme/ files alone", async () => {
  const site = await HAXCMS.createSite("unit-keeps-theme-folder");
  const dir = site.siteDirectory;
  const css = "site-top-menu { --site-top-menu-bg: #37474f; }\n";
  const html = "<site-top-menu></site-top-menu>\n";
  fs.ensureDirSync(path.join(dir, "theme"));
  fs.writeFileSync(path.join(dir, "theme", "theme.css"), css);
  fs.writeFileSync(path.join(dir, "theme", "theme.html"), html);
  await site.rebuildManagedFiles();
  assert.equal(
    fs.readFileSync(path.join(dir, "theme", "theme.css"), "utf8"),
    css,
  );
  assert.equal(
    fs.readFileSync(path.join(dir, "theme", "theme.html"), "utf8"),
    html,
  );
});
