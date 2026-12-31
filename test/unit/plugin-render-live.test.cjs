"use strict";

// The live page route runs the site's render hooks (haxcms-plugins spec/06; src/lib/plugins/pluginRender.js).
// The real app runs in a child process (test/_helpers/plugin-render-live-child.cjs) in a temp HAXcms root: a page is
// what core builds until google-analytics, a contrib plugin the spec copy ships, is enabled for the site; then the page
// carries its consent-gated loader in the head (with the request's CSP nonce) and its consent ask before </body>.
//
// Constraints honored: CommonJS (.cjs), require(), node:test + node:assert/strict, no optional chaining.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CHILD = path.join(
  __dirname,
  "..",
  "_helpers",
  "plugin-render-live-child.cjs",
);

test("the live page route runs the site's render hooks once a plugin is enabled", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-render-live-"));
  try {
    const env = Object.assign({}, process.env, {
      HOME: root,
      USERPROFILE: root,
      VERCEL_ENV: "",
      NODE_ENV: "",
    });
    delete env.HAXCMS_ENABLE_SSL;
    delete env.HAXCMS_PLUGIN_DIRS;
    const res = spawnSync(process.execPath, [CHILD], {
      cwd: root,
      env: env,
      encoding: "utf8",
      timeout: 120000,
    });
    const line = String(res.stdout || "")
      .split("\n")
      .find(function (l) {
        return l.indexOf("RESULT ") === 0;
      });
    assert.ok(line, "no result from child:\n" + res.stdout + res.stderr);
    const r = JSON.parse(line.slice("RESULT ".length));
    assert.equal(r.createStatus, 200);
    assert.equal(r.plainStatus, 200);
    assert.equal(
      r.plainHasPluginLoader,
      false,
      "nothing is added before a plugin is enabled",
    );
    assert.equal(r.enable, 200);
    assert.equal(r.settings, 200);
    assert.equal(r.liveStatus, 200);
    assert.equal(r.loaderInHead, true, "the loader is in the head");
    assert.equal(
      r.askBeforeBodyEnd,
      true,
      "the consent ask is in the body, before </body>",
    );
    assert.equal(
      r.cspHasNonce,
      true,
      "the page is served with a per-request CSP nonce",
    );
    assert.equal(
      r.loaderNonced,
      true,
      "the plugin's inline script carries the request's nonce",
    );
    assert.equal(r.content.status, 200);
    assert.match(r.content.type, /^text\/html/);
    assert.equal(r.content.robots, "noindex");
    assert.match(r.content.text, /<vocab-term term="zebra"[^>]*>zebra</);
    assert.doesNotMatch(r.content.text, /<html|<script/);
    assert.deepEqual(r.search, [200, true], "plugins run on search and tags");
    assert.deepEqual(r.missing, [404, false], "a missing page runs none");
    assert.deepEqual(
      r.maintenance,
      [503, "3600", true],
      "maintenance says come back later",
    );
    assert.deepEqual(r.maintenanceOver, [200, "", false]);
    assert.equal(r.contentUnknown, 404);
    assert.equal(r.contentUnpublished, 404, "visitors can't read it here");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
