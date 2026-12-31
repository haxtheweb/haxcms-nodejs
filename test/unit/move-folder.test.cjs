"use strict";

// Archiving and restoring a site when _sites and _archived are on different
// filesystems, as in the Docker image, where each is a volume
// (src/lib/moveFolder.js). rename() answers EXDEV there; here it is made to,
// for any move from one root to the other. Mirrors haxcms-php
// tests/Unit/MoveFolderTest.php.
//
// Constraints honored: CommonJS (.cjs), require(), NO optional chaining,
// node:test + node:assert/strict.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("node:os");
const path = require("node:path");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const { listSiteRecords } = require("../../src/lib/siteRecords.js");
const { moveFolder } = require("../../src/lib/moveFolder.js");
const {
  restoreArchivedSite,
} = require("../../src/systemRoutes/v1/routes/archivedSites.js");

function exdev() {
  return Object.assign(new Error("EXDEV: cross-device link not permitted"), {
    code: "EXDEV",
  });
}

// two folders that behave like two volumes
function useVolumes(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-move-"));
  const sites = path.join(root, "_sites");
  const archived = path.join(root, "_archived");
  fs.mkdirSync(sites);
  fs.mkdirSync(archived);
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from, to) => {
    if (path.dirname(from) !== path.dirname(to)) {
      throw exdev();
    }
    return rename(from, to);
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, sites, archived };
}

function writeSite(dir) {
  fs.mkdirSync(path.join(dir, "pages", "one"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "site.json"),
    JSON.stringify({
      id: "uuid",
      title: "old",
      metadata: { site: { name: "old" } },
      items: [],
    }),
  );
  fs.writeFileSync(path.join(dir, "pages", "one", "index.html"), "<p>one</p>");
  fs.writeFileSync(path.join(dir, ".gitignore"), "x");
  fs.symlinkSync("../../elsewhere", path.join(dir, "build"));
}

describe("moveFolder across filesystems", () => {
  test("moves everything, links as links, and leaves nothing behind", async (t) => {
    const { sites, archived } = useVolumes(t);
    const from = path.join(sites, "old");
    const to = path.join(archived, "old");
    writeSite(from);
    const when = new Date("2020-01-02T03:04:05Z");
    fs.utimesSync(path.join(from, "site.json"), when, when);
    await moveFolder(from, to);
    assert.equal(
      fs.readFileSync(path.join(to, "pages", "one", "index.html"), "utf8"),
      "<p>one</p>",
    );
    assert.equal(fs.existsSync(path.join(to, ".gitignore")), true);
    assert.equal(fs.readlinkSync(path.join(to, "build")), "../../elsewhere");
    assert.equal(
      fs.statSync(path.join(to, "site.json")).mtime.getTime(),
      when.getTime(),
    );
    assert.deepEqual(fs.readdirSync(sites), []);
    assert.deepEqual(fs.readdirSync(archived), ["old"]);
  });

  test("a copy that fails leaves the original and no partial copy", async (t) => {
    const { sites, archived } = useVolumes(t);
    const from = path.join(sites, "old");
    writeSite(from);
    t.mock.method(fs, "copy", async (source, target) => {
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "site.json"), "{}");
      throw new Error("ENOSPC: no space left on device");
    });
    await assert.rejects(
      moveFolder(from, path.join(archived, "old")),
      /ENOSPC/,
    );
    assert.equal(fs.existsSync(path.join(from, "pages/one/index.html")), true);
    assert.deepEqual(fs.readdirSync(sites), ["old"]);
    assert.deepEqual(fs.readdirSync(archived), []);
  });

  test("any other rename error is not answered with a copy", async (t) => {
    const { sites, archived } = useVolumes(t);
    const copy = t.mock.method(fs, "copy", async () => {});
    await assert.rejects(
      (async () => {
        t.mock.method(fs, "rename", async () => {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        });
        await moveFolder(path.join(sites, "a"), path.join(archived, "a"));
      })(),
      /EACCES/,
    );
    assert.equal(copy.mock.callCount(), 0);
  });

  test("a site is restored from an archive on another volume", async (t) => {
    const { root, sites, archived } = useVolumes(t);
    const prev = {
      HAXCMS_ROOT: HAXCMS.HAXCMS_ROOT,
      sitesDirectory: HAXCMS.sitesDirectory,
      archivedDirectory: HAXCMS.archivedDirectory,
    };
    HAXCMS.HAXCMS_ROOT = root + "/";
    HAXCMS.sitesDirectory = "_sites";
    HAXCMS.archivedDirectory = "_archived";
    t.after(() => Object.assign(HAXCMS, prev));
    writeSite(path.join(archived, "old-1"));
    const res = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
      send(body) {
        this.body = body;
        return this;
      },
    };
    await restoreArchivedSite({ params: { archivedName: "old-1" } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(fs.readdirSync(sites), ["old"]);
    assert.deepEqual(fs.readdirSync(archived), []);
  });

  test("a site on its way in or out is not listed", (t) => {
    const { root, sites } = useVolumes(t);
    writeSite(path.join(sites, "old"));
    writeSite(path.join(sites, ".moving-0123"));
    const records = listSiteRecords({
      HAXCMS_ROOT: root + "/",
      sitesDirectory: "_sites",
      basePath: "/",
    });
    assert.equal(records.length, 1);
  });
});
