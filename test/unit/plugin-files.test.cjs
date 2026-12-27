"use strict";

// Which files are a plugin's, and which are taken away with it
// (src/lib/plugins/pluginFiles.js). Turning one on and off over HTTP is in
// app-server-multisite and app-server-single-site. Mirrors haxcms-php
// tests/Unit/PluginFilesTest.php.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const {
  pluginMayOwn,
  matches,
  fileFor,
  removePluginFiles,
  packageFileFor,
  packageHeaders,
} = require("../../src/lib/plugins/pluginFiles.js");

const plugin = (id, managedFiles, more = {}) => ({
  status: "active",
  manifest: { id, capabilities: ["output:managedFiles"], managedFiles },
  ...more,
});

function folder(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-plugin-files-"));
  t.after(() => fs.removeSync(dir));
  files.forEach((file) => fs.outputFileSync(path.join(dir, file), "x"));
  return dir;
}

test("what a plugin may own at all", () => {
  for (const file of ["events.ics", "data/list.json", "a.b.csv"]) {
    assert.equal(pluginMayOwn(file), true, file);
  }
  for (const file of [
    "",
    "events",
    ".env",
    "_config/a.json",
    "a/.git/x.json",
    "../a.json",
    "a//b.json",
    "a\\b.json",
    "a\0.json",
    "files/a.txt",
    "Files/a.txt",
    "pages/a/b.json",
    "custom/a.js",
    "x/a.json",
    "site.json",
    "RSS.xml",
    "index.html",
    "a.php",
    "a.PHP",
    "a.phtml",
    "a.php\n",
  ]) {
    assert.equal(pluginMayOwn(file), false, JSON.stringify(file));
  }
});

test("patterns match as writeManaged matches them", () => {
  assert.equal(matches("events-*.ics", "events-group-a.ics"), true);
  assert.equal(matches("events-*.ics", "events-a/b.ics"), false);
  assert.equal(matches("data/**", "data/a/b.json"), true);
  assert.equal(matches("a.ics", "abics"), false);
});

test("a file is found only for an active plugin that declares it and wrote it", (t) => {
  const dir = folder(t, ["day.ics", "other.ics", "site.json"]);
  const on = plugin("day", [{ path: "day.ics" }, "missing.ics", "site.json"]);
  assert.equal(fileFor(dir, [on], "/day.ics"), "day.ics");
  assert.equal(fileFor(dir, [on], "/missing.ics"), null);
  assert.equal(fileFor(dir, [on], "/other.ics"), null);
  assert.equal(fileFor(dir, [on], "/site.json"), null);
  assert.equal(
    fileFor(dir, [{ ...on, status: "available" }], "/day.ics"),
    null,
  );
  const unable = plugin("day", ["day.ics"]);
  unable.manifest.capabilities = [];
  assert.equal(fileFor(dir, [unable], "/day.ics"), null);
});

test("removing takes only its own, and leaves what another plugin declares", (t) => {
  const dir = folder(t, ["day.ics", "day-1.json", "shared.csv", "rss.xml"]);
  fs.symlinkSync(path.join(dir, "rss.xml"), path.join(dir, "day-2.json"));
  const off = plugin(
    "day",
    ["day.ics", "day-*.json", "shared.csv", "rss.xml"],
    {
      status: "available",
    },
  );
  const other = plugin("other", ["shared.csv"]);
  assert.deepEqual(removePluginFiles(dir, off, [off, other]), [
    "day-1.json",
    "day.ics",
  ]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [
    "day-2.json",
    "rss.xml",
    "shared.csv",
  ]);
});

// a package a plugin unpacked in the site (haxtheweb/issues#1611). Mirrors haxcms-php PluginFilesTest
const PACKAGES = "files/haxcms-managed/packages";
const packager = (more = {}, manifest = {}) => ({
  status: "active",
  manifest: { id: "scorm", unpacksPackages: true, ...manifest },
  ...more,
});

test("a package file is found only in the plugin's own package folder", (t) => {
  const dir = folder(t, [
    `${PACKAGES}/scorm/a1/index.html`,
    `${PACKAGES}/scorm/a1/media/clip.mp4`,
    `${PACKAGES}/scorm/a1/data.bin`,
    `${PACKAGES}/scorm/.hidden/x.js`,
    `${PACKAGES}/other/index.html`,
    `${PACKAGES}/scormy/index.html`,
    "files/loose.html",
    "site.json",
  ]);
  const found = packageFileFor(dir, packager(), "a1/index.html");
  assert.equal(
    fs.realpathSync(path.join(found.root, found.file)),
    fs.realpathSync(path.join(dir, `${PACKAGES}/scorm/a1/index.html`)),
  );
  assert.equal(found.type, "text/html");
  assert.equal(
    packageFileFor(dir, packager(), "a1/media/clip.mp4").type,
    "video/mp4",
  );
  assert.equal(
    packageFileFor(dir, packager(), "a1/data.bin").type,
    "application/octet-stream",
  );
  for (const bad of [
    "",
    "a1",
    "a1/",
    "a1/none.html",
    "../other/index.html",
    "../scormy/index.html",
    "a1/../../other/index.html",
    "../../../loose.html",
    "../../../../site.json",
    "a1//index.html",
    ".hidden/x.js",
    "a1\\index.html",
    "/a1/index.html",
  ]) {
    assert.equal(packageFileFor(dir, packager(), bad), null, bad);
  }
  for (const [why, p] of [
    ["off", packager({ status: "available" })],
    ["inactive", packager({ status: "inactive" })],
    ["not said", packager({}, { unpacksPackages: undefined })],
    ["another plugin", packager({}, { id: "log" })],
    ["no id of its own", packager({}, { id: "../packages/scorm" })],
    ["none", null],
  ]) {
    assert.equal(packageFileFor(dir, p, "a1/index.html"), null, why);
  }
});

test("a link never leads out of the package folder", (t) => {
  const dir = folder(t, [`${PACKAGES}/scorm/a/index.html`, "secret/key.txt"]);
  fs.symlinkSync(
    path.join(dir, "secret"),
    path.join(dir, `${PACKAGES}/scorm/out`),
  );
  assert.equal(packageFileFor(dir, packager(), "out/key.txt"), null);
});

test("a package always runs in an origin of its own", () => {
  const headers = packageHeaders("text/html");
  assert.match(headers["Content-Security-Policy"], /^sandbox allow-scripts /);
  assert.doesNotMatch(
    headers["Content-Security-Policy"],
    /allow-same-origin|allow-top-navigation/,
  );
  assert.equal(headers["X-Content-Type-Options"], "nosniff");
  assert.equal(headers["Access-Control-Allow-Origin"], "*");
  assert.equal(headers["Cross-Origin-Resource-Policy"], "cross-origin");
});

test("the route answers the same at the top level, in a sub-folder and for one of many sites", async (t) => {
  const express = require("express");
  const http = require("node:http");
  const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
  const {
    mountPluginRoutes,
  } = require("../../src/lib/plugins/pluginRoutes.js");
  const {
    shouldForceDownloadFilesRequest,
    setForcedDownloadHeaders,
  } = require("../../src/lib/uploadSecurity.js");
  const dir = folder(t, [
    `${PACKAGES}/scorm/a1/index.html`,
    `${PACKAGES}/scorm/a1/files/menu.html`,
    `${PACKAGES}/scorm/a1/clip.mp4`,
    "secret.html",
  ]);
  t.mock.method(pluginSystem, "host", async () => ({
    get: (id) => (id === "scorm" ? packager() : null),
  }));
  for (const [basePath, at] of [
    ["/", "/"],
    ["/haxcms/", "/haxcms/"],
    ["/", "/_sites/demo/"],
    ["/haxcms/", "/haxcms/_sites/demo/"],
  ]) {
    const app = express();
    // as app.js: every address that looks like an upload's is a download
    app.use((req, res, next) => {
      if (shouldForceDownloadFilesRequest(req.url)) {
        setForcedDownloadHeaders(res);
      }
      next();
    });
    mountPluginRoutes(app, {
      basePath,
      sitesDirectory: "_sites",
      resolveSite: async () => ({ siteDirectory: dir }),
      resolveAuth: () => ({}),
    });
    const server = http.createServer(app).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}${at}x/api/v1/plugins/scorm/unpacked/`;
    try {
      for (const file of ["a1/index.html", "a1/files/menu.html"]) {
        const page = await fetch(base + file);
        assert.equal(page.status, 200, at + file);
        // no charset: the page names its own
        assert.equal(page.headers.get("content-type"), "text/html");
        assert.match(
          page.headers.get("content-security-policy"),
          /^sandbox allow-scripts(?!.*allow-same-origin)/,
        );
        assert.equal(page.headers.get("content-disposition"), null);
        assert.equal(await page.text(), "x");
      }
      const part = await fetch(base + "a1/clip.mp4", {
        headers: { Range: "bytes=0-0" },
      });
      assert.equal(part.status, 206);
      assert.equal(part.headers.get("content-range"), "bytes 0-0/1");
      for (const bad of [
        "a1/none.html",
        "%2e%2e/%2e%2e/%2e%2e/%2e%2e/secret.html",
        "..%2f..%2f..%2f..%2fsecret.html",
      ]) {
        assert.equal((await fetch(base + bad)).status, 404, at + bad);
      }
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});
