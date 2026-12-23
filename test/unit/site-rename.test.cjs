"use strict";

// Changing a site's address (haxtheweb/issues#3548): lib/siteAddress.js and
// GET / POST sites/{siteName}/rename. Runs against REAL sites in a temp
// HAXCMS_ROOT. Mirrors haxcms-php tests/Unit/SiteRenameTest.php; both read
// fixtures/site-rename-vectors.json.
//
// Constraints honored: CommonJS (.cjs), require(), node:test +
// node:assert/strict.

const { test, describe, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-rename-"));
// HAXCMS reads HAXCMS_ROOT at require time; trailing slash is required
process.env.HAXCMS_ROOT = root + "/";

const { HAXCMS, HAXCMSSite } = require("../../src/lib/HAXCMS.js");
const siteAddress = require("../../src/lib/siteAddress.js");
const lifecycle = require("../../src/systemRoutes/v1/lifecycle.js");
const { resolveStorage } = require("../../src/lib/storageResolver.js");
const vectors = require("../fixtures/site-rename-vectors.json");

const sites = path.join(root, HAXCMS.sitesDirectory);
HAXCMS.configDirectory = path.join(root, "_config");
HAXCMS.runtimeServerMode = "multisite";

after(() => fs.removeSync(root));
beforeEach(() => {
  fs.emptyDirSync(sites);
  fs.removeSync(path.join(root, "_config", "settings", "siteRedirects.json"));
  HAXCMS.config = Object.assign({}, HAXCMS.config);
  delete HAXCMS.config.siteRename;
  delete HAXCMS.config.iam;
  delete HAXCMS.config.deploymentProfile;
  HAXCMS.runtimeServerMode = "multisite";
});

function stubRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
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

async function post(siteName, body) {
  const res = stubRes();
  await lifecycle.renameSite({ params: { siteName }, body, query: {} }, res);
  return res;
}

async function check(siteName, newName) {
  const res = stubRes();
  await lifecycle.checkSiteRename(
    { params: { siteName }, body: {}, query: { newName } },
    res,
  );
  return res;
}

const git = (dir, ...args) =>
  spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" }).stdout.trim();
const read = (...parts) => fs.readFileSync(path.join(...parts), "utf8");
const readJson = (...parts) => JSON.parse(read(...parts));

// every file and its contents, links and .git left out
function contents(folder, prefix = "", out = {}) {
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const rel = prefix + entry.name;
    if (entry.isDirectory() && entry.name !== ".git") {
      contents(path.join(folder, entry.name), rel + "/", out);
    } else if (entry.isFile()) {
      out[rel] = fs.readFileSync(path.join(folder, entry.name), "utf8");
    }
  }
  return out;
}

// a site whose page, upload index and custom code all hold the old address
async function makeSite(name) {
  const site = await HAXCMS.createSite(name);
  const dir = path.join(sites, name);
  const page = path.join(dir, site.manifest.items[0].location);
  fs.writeFileSync(
    page,
    `<p><a href="/_sites/${name}/about">About ${name}</a></p>`,
  );
  fs.writeFileSync(path.join(dir, "files", "a.png"), "png");
  fs.writeFileSync(
    path.join(dir, "files", "files.json"),
    JSON.stringify({
      site: name,
      data: {
        files: [
          {
            uuid: "11111111-1111-4111-8111-111111111111",
            path: "files/a.png",
            fullUrl: `/_sites/${name}/files/a.png`,
            url: "files/a.png",
          },
        ],
      },
    }),
  );
  fs.outputFileSync(path.join(dir, "custom", "src", "mine.js"), `// ${name}`);
  await site.gitCommit("Test content");
  return { site, dir, page: site.manifest.items[0].location };
}

describe("names", () => {
  test("a typed name is cleaned and checked the way haxcms-php does it", () => {
    fs.ensureDirSync(path.join(sites, "old-course"));
    fs.ensureDirSync(path.join(sites, "other-site"));
    for (const v of vectors.names) {
      const name = siteAddress.cleanSiteName(HAXCMS, v.typed);
      assert.equal(name, v.name, JSON.stringify(v.typed));
      assert.equal(
        siteAddress.nameProblem(sites, "old-course", name),
        v.problem,
        JSON.stringify(v.typed),
      );
    }
    assert.equal(
      siteAddress.nameProblem(sites, "old-course", "a".repeat(101)),
      "too-long",
    );
    assert.equal(siteAddress.cleanSiteName(HAXCMS, { a: 1 }), "");
  });

  test("a cleaned name is always one loadSite finds again", () => {
    for (const v of vectors.names.filter((n) => n.name !== "")) {
      assert.equal(HAXCMS.cleanTitle(v.name, false), v.name);
    }
  });
});

describe("where it is allowed", () => {
  test("on by default, off on managed and single-site servers", () => {
    assert.equal(siteAddress.isRenameEnabled(HAXCMS), true);
    HAXCMS.config.deploymentProfile = "haxiam-managed";
    assert.equal(siteAddress.isRenameEnabled(HAXCMS), false);
    HAXCMS.config.deploymentProfile = "single-site";
    HAXCMS.config.iam = true;
    assert.equal(siteAddress.isRenameEnabled(HAXCMS), false);
    HAXCMS.config.siteRename = true;
    assert.equal(siteAddress.isRenameEnabled(HAXCMS), true);
    HAXCMS.config.iam = false;
    HAXCMS.config.siteRename = false;
    assert.equal(siteAddress.isRenameEnabled(HAXCMS), false);
    HAXCMS.config.siteRename = true;
    HAXCMS.runtimeServerMode = "single-site";
    assert.equal(siteAddress.isRenameEnabled(HAXCMS), false);
  });

  test("a server with it off refuses both routes and moves nothing", async () => {
    await makeSite("old-course");
    HAXCMS.config.siteRename = false;
    for (const res of [
      await post("old-course", { newName: "new-course" }),
      await check("old-course", "new-course"),
    ]) {
      assert.equal(res.statusCode, 403);
      assert.equal(res.body.data.problem, "disabled");
      // coded, so the workbench does not take it for an expired sign-in
      assert.equal(res.body.data.code, "SITE_ADDRESS_DISABLED");
    }
    assert.ok(fs.existsSync(path.join(sites, "old-course")));
  });

  test("a site that does not exist, or is not the user's, is refused", async (t) => {
    assert.equal((await post("nope", { newName: "a" })).statusCode, 403);
    await makeSite("old-course");
    t.mock.method(HAXCMS, "userCanAccessSite", async () => false);
    assert.equal(
      (await post("old-course", { newName: "new-course" })).statusCode,
      403,
    );
    assert.ok(fs.existsSync(path.join(sites, "old-course")));
  });

  test("a shared site (a link to its owner's folder) cannot be renamed", async () => {
    const { dir } = await makeSite("old-course");
    const owner = path.join(root, "owner-folder");
    fs.moveSync(dir, owner);
    fs.symlinkSync(owner, dir);
    try {
      // loadSite skips links; the module refuses one however it is reached
      const site = new HAXCMSSite();
      await site.load(sites, "/_sites/", "old-course");
      assert.equal(
        siteAddress.checkRename(HAXCMS, site, "new-course").problem,
        "not-owner",
      );
      await assert.rejects(
        siteAddress.renameSite(HAXCMS, site, "new-course"),
        (e) => e.code === "not-owner" && e.status === 403,
      );
    } finally {
      fs.removeSync(dir);
      fs.removeSync(owner);
    }
  });
});

describe("rename", () => {
  test("moves the site and only what holds its address changes", async () => {
    const { dir, page } = await makeSite("old-course");
    const before = contents(dir);
    const beforeSite = readJson(dir, "site.json");
    const head = git(dir, "rev-parse", "HEAD");
    const mode = fs.statSync(path.join(dir, "site.json")).mode;
    const res = await post("old-course", { newName: "New Course" });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.name, "new-course");
    assert.equal(res.body.data.previousName, "old-course");
    assert.equal(res.body.data.location, "/_sites/new-course/");
    assert.equal(res.body.data.redirect, true);

    const now = path.join(sites, "new-course");
    assert.equal(fs.existsSync(dir), false);
    const site = readJson(now, "site.json");
    assert.equal(site.metadata.site.name, "new-course");
    site.metadata.site.name = "old-course";
    assert.deepEqual(site, beforeSite, "nothing else in site.json changed");
    assert.equal(fs.statSync(path.join(now, "site.json")).mode, mode);

    const manifest = readJson(now, "manifest.json");
    assert.equal(manifest.short_name, "new-course");
    for (const key of ["id", "scope", "start_url"]) {
      assert.equal(manifest[key], "/_sites/new-course/", key);
    }
    for (const file of ["sitemap.xml", "rss.xml", "atom.xml", "llms.txt"]) {
      // the feeds quote the page, which keeps its own links
      assert.doesNotMatch(read(now, file), /old-course\/(?!about)/, file);
      assert.match(read(now, file), /new-course/, file);
    }
    assert.doesNotMatch(read(now, "service-worker.js"), /old-course\//);
    assert.doesNotMatch(read(now, "index.html"), /old-course\//);

    const after = contents(now);
    assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
    assert.equal(after[page], before[page], "page content is never rewritten");
    assert.equal(after["custom/src/mine.js"], "// old-course");
    const upload = readJson(now, "files", "files.json");
    assert.equal(upload.site, "new-course");
    assert.equal(
      upload.data.files[0].fullUrl,
      "/_sites/new-course/files/a.png",
    );
    assert.equal(
      upload.data.files[0].uuid,
      "11111111-1111-4111-8111-111111111111",
    );

    assert.equal(git(now, "rev-parse", "HEAD~1"), head, "history is kept");
    assert.match(
      git(now, "log", "-1", "--format=%s"),
      /renameSite.*Site address changed from old-course to new-course/,
    );
    assert.equal(git(now, "status", "--porcelain"), "");

    // it loads and saves at the new address
    const loaded = await HAXCMS.loadSite("new-course");
    loaded.manifest.title = "Edited";
    await loaded.manifest.save();
    assert.equal(readJson(now, "site.json").title, "Edited");
    assert.equal(await HAXCMS.loadSite("old-course"), false);
  });

  test("a site with its own domain keeps serving from the root", async () => {
    const { site, dir } = await makeSite("old-course");
    site.manifest.metadata.site.domain = "https://course.example.edu";
    await site.manifest.save();
    git(dir, "remote", "add", "origin", "https://me:secret@git.example/x.git");
    const answer = (await check("old-course", "new-course")).body.data;
    assert.deepEqual(answer.notices, [
      { type: "domain", value: "https://course.example.edu" },
      { type: "gitRemote", value: "https://git.example/x.git" },
    ]);
    const res = await post("old-course", { newName: "new-course" });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.data.notices, answer.notices);
    const now = path.join(sites, "new-course");
    assert.equal(readJson(now, "manifest.json").scope, "/");
    // told, not changed
    assert.match(git(now, "remote", "get-url", "origin"), /git\.example/);
  });

  test("private data follows the site, even once the old name is reused", async () => {
    const { site } = await makeSite("old-course");
    const context = { systemDirectory: HAXCMS.configDirectory };
    const { claimSiteData } = require("../../src/lib/storageResolver.js");
    claimSiteData(site, context);
    assert.equal(
      (await post("old-course", { newName: "new-course" })).statusCode,
      200,
    );
    await HAXCMS.createSite("old-course");
    const moved = await HAXCMS.loadSite("new-course");
    assert.doesNotThrow(() =>
      resolveStorage("siteData", Object.assign({ site: moved }, context)),
    );
  });

  test("refusals leave the site alone", async () => {
    const { dir } = await makeSite("old-course");
    fs.ensureDirSync(path.join(sites, "empty-folder"));
    const before = contents(dir);
    for (const [newName, status, problem] of [
      ["", 400, "invalid"],
      [undefined, 400, "invalid"],
      ["files", 400, "reserved"],
      ["old-course", 400, "same"],
      ["empty-folder", 409, "taken"],
    ]) {
      const res = await post("old-course", { newName });
      assert.equal(res.statusCode, status, String(newName));
      assert.equal(res.body.data.problem, problem);
      assert.ok(res.body.data.message);
    }
    assert.deepEqual(contents(dir), before);
    assert.deepEqual(fs.readdirSync(path.join(sites, "empty-folder")), []);
  });

  test("a body cannot name another site than the address does", async () => {
    await makeSite("old-course");
    await makeSite("other-site");
    await post("old-course", {
      newName: "new-course",
      site: { name: "other-site" },
    });
    assert.deepEqual(fs.readdirSync(sites).sort(), [
      "new-course",
      "other-site",
    ]);
  });

  for (const step of [
    "rebuildManagedFiles",
    "updateAlternateFormats",
    "manifest",
    "redirects",
  ]) {
    test(`a failure in ${step} puts everything back`, async (t) => {
      const { dir } = await makeSite("old-course");
      const before = contents(dir);
      if (step === "redirects") {
        // a folder where the redirect file goes
        fs.ensureDirSync(
          path.join(root, "_config", "settings", "siteRedirects.json", "x"),
        );
      } else if (step === "manifest") {
        // the rebuild skips what it can't write; the rename must notice
        const rebuild = HAXCMSSite.prototype.rebuildManagedFiles;
        t.mock.method(
          HAXCMSSite.prototype,
          "rebuildManagedFiles",
          async function () {
            const file = path.join(this.siteDirectory, "manifest.json");
            const old = fs.readFileSync(file);
            await rebuild.call(this);
            fs.writeFileSync(file, old);
          },
        );
      } else {
        t.mock.method(HAXCMSSite.prototype, step, async () => {
          throw new Error("disk full");
        });
      }
      const res = await post("old-course", { newName: "new-course" });
      t.mock.restoreAll();
      assert.equal(res.statusCode, 500);
      assert.equal(res.body.data.problem, "failed");
      assert.doesNotMatch(res.body.data.message, /disk full|manifest/);
      assert.deepEqual(fs.readdirSync(sites), ["old-course"]);
      assert.deepEqual(contents(dir), before);
      assert.ok(await HAXCMS.loadSite("old-course"));
      assert.equal(siteAddress.readRedirects(HAXCMS).size, 0);
    });
  }

  test("a site made by an old HAXcms renames and loads", async () => {
    // no uuid, no git block, whole-number ids, the pre-haxtheweb bootstrap
    const dir = path.join(sites, "old-course");
    fs.outputFileSync(
      path.join(dir, "site.json"),
      JSON.stringify({
        id: "123-123-123-123",
        title: "Old",
        author: "",
        description: "",
        license: "by-sa",
        metadata: {
          site: { name: "old-course", created: 1600000000 },
          theme: { element: "clean-one", variables: {} },
          author: {},
        },
        items: [
          {
            id: 1,
            indent: 0,
            location: "pages/welcome/index.html",
            slug: "welcome",
            order: 0,
            parent: null,
            title: "Welcome",
            description: "",
            metadata: { from: "https://elms.example/old-course/welcome" },
          },
        ],
      }),
    );
    fs.outputFileSync(path.join(dir, "pages/welcome/index.html"), "<p>hi</p>");
    fs.outputFileSync(
      path.join(dir, "index.html"),
      "<html>@lrnwebcomponents</html>",
    );
    fs.outputFileSync(path.join(dir, "files", ".gitkeep"), "");
    const res = await post("old-course", { newName: "new-course" });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const site = await HAXCMS.loadSite("new-course");
    assert.equal(
      site.manifest.items[0].metadata.from,
      "https://elms.example/old-course/welcome",
    );
    assert.equal(
      readJson(sites, "new-course", "manifest.json").scope,
      "/_sites/new-course/",
    );
  });
});

describe("the old address", () => {
  test("goes to the site, the way haxcms-php sends it", async () => {
    await makeSite("older-course");
    await makeSite("other-site");
    await post("older-course", { newName: "old-course" });
    await post("old-course", { newName: "new-course" });
    for (const v of vectors.redirects) {
      assert.equal(
        siteAddress.redirectFor(HAXCMS, sites, v.request),
        v.to,
        v.request,
      );
    }
  });

  test("is let go when asked, and when the name is used again", async () => {
    await makeSite("old-course");
    await post("old-course", { newName: "new-course", redirect: false });
    assert.equal(siteAddress.redirectFor(HAXCMS, sites, "/old-course/"), "");
    await post("new-course", { newName: "third" });
    assert.notEqual(siteAddress.redirectFor(HAXCMS, sites, "/new-course/"), "");
    await HAXCMS.createSite("new-course");
    assert.equal(siteAddress.redirectFor(HAXCMS, sites, "/new-course/"), "");
    fs.removeSync(path.join(sites, "new-course"));
    // back to a name it had before: that name is no longer an old one
    await post("third", { newName: "new-course" });
    assert.equal(siteAddress.redirectFor(HAXCMS, sites, "/new-course/"), "");
    assert.equal(
      siteAddress.redirectFor(HAXCMS, sites, "/third/"),
      "./../new-course/",
    );
  });

  test("a stored target that is not a machine name is ignored", () => {
    fs.outputFileSync(
      path.join(root, "_config", "settings", "siteRedirects.json"),
      JSON.stringify({
        redirects: { a: "//evil.example", b: "../x", c: 5, d: "" },
      }),
    );
    assert.equal(siteAddress.readRedirects(HAXCMS).size, 0);
  });

  test("a running server renames, redirects and serves the new address", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-rename-http-"));
    try {
      const env = Object.assign({}, process.env, {
        HOME: home,
        USERPROFILE: home,
        VERCEL_ENV: "",
        NODE_ENV: "",
      });
      delete env.HAXCMS_ENABLE_SSL;
      const run = spawnSync(
        process.execPath,
        [path.join(__dirname, "..", "_helpers", "site-rename-child.cjs")],
        { cwd: home, env, encoding: "utf8", timeout: 90000, maxBuffer: 1e8 },
      );
      const line = String(run.stdout || "")
        .split("\n")
        .find((l) => l.indexOf("RESULT ") === 0);
      assert.ok(line, "no result from child:\n" + run.stdout + run.stderr);
      const seen = JSON.parse(line.slice("RESULT ".length));
      assert.match(seen.settings.text, /"siteRename":true/);
      assert.equal(seen.before.status, 200);
      assert.equal(JSON.parse(seen.check.text).data.newName, "new-course");
      assert.equal(JSON.parse(seen.check.text).data.valid, true);
      assert.equal(seen.rename.status, 200, seen.rename.text);
      assert.equal(seen.page.status, 301);
      assert.equal(seen.page.location, "./../../new-course/a/b?c=d");
      assert.equal(seen.page.cache, "no-store");
      assert.equal(seen.file.location, "./../../new-course/files/a.png");
      assert.equal(seen.home.status, 200);
      assert.equal(seen.again.status, 403);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
