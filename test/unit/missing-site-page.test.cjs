"use strict";

// haxtheweb/issues#3542 A12: an address under a site that does not exist
// answers 404 with a small, self-contained HTML page (lang, title, h1, a link
// back to the install's base path), never an empty body. The same page as
// haxcms-php MissingSitePageTest.php.
//
// Constraints honored: CommonJS (.cjs), require(), node:test +
// node:assert/strict.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  renderMissingSitePage,
  isPageAddress,
} = require("../../src/lib/missingSitePage.js");

test("the page has a language, a title, one h1 and a link to the base path", () => {
  const html = renderMissingSitePage({ basePath: "/hax/", siteName: "gone" });
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<title>Site not found<\/title>/);
  assert.equal((html.match(/<h1>/g) || []).length, 1);
  assert.match(html, /<a href="\/hax\/">Go to your sites<\/a>/);
  assert.match(html, /<strong>gone<\/strong>/);
  // nothing loads from anywhere: no scripts, no external URLs
  assert.doesNotMatch(html, /<script|<link|https?:\/\/|src=/i);
});

test("the site name from the address is escaped and shortened", () => {
  const html = renderMissingSitePage({
    basePath: "/",
    siteName: "%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E",
  });
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  const long = renderMissingSitePage({
    basePath: "/",
    siteName: "a".repeat(500),
  });
  assert.ok(long.indexOf("a".repeat(101)) === -1);
  const none = renderMissingSitePage({ basePath: "/", siteName: "" });
  assert.match(none, /There is no site at this address\./);
});

test("a base path that is not a plain path links to /", () => {
  for (const basePath of [
    "//evil.example/",
    "https://evil.example/",
    '/x"onmouseover="a',
    "/x y/",
    "",
    null,
  ]) {
    const html = renderMissingSitePage({ basePath, siteName: "s" });
    assert.match(html, /<a href="\/">/, String(basePath));
  }
  assert.match(
    renderMissingSitePage({ basePath: "/hax", siteName: "s" }),
    /<a href="\/hax\/">/,
  );
});

test("only page addresses get the page, files keep a plain 404", () => {
  assert.equal(isPageAddress("/"), true);
  assert.equal(isPageAddress("/some/page"), true);
  assert.equal(isPageAddress("/index.html"), true);
  assert.equal(isPageAddress("/files/a.png"), false);
  assert.equal(isPageAddress("/build.js"), false);
});

test("both backends render the same bytes", () => {
  // haxcms-php MissingSitePageTest asserts the same md5 for the same input
  const crypto = require("node:crypto");
  assert.equal(
    crypto
      .createHash("md5")
      .update(renderMissingSitePage({ basePath: "/", siteName: "gone" }))
      .digest("hex"),
    "ba641a1b7bf8afed97cda36c7ebb4d4a",
  );
});

test("the server answers a missing site's pages with the 404 page", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-missing-site-"));
  try {
    const env = Object.assign({}, process.env, {
      HOME: root,
      USERPROFILE: root,
      VERCEL_ENV: "",
      NODE_ENV: "",
    });
    delete env.HAXCMS_ENABLE_SSL;
    const res = spawnSync(
      process.execPath,
      [path.join(__dirname, "..", "_helpers", "missing-site-child.cjs")],
      { cwd: root, env: env, encoding: "utf8", timeout: 90000 },
    );
    const line = String(res.stdout || "")
      .split("\n")
      .find((l) => l.indexOf("RESULT ") === 0);
    assert.ok(line, "no result from child:\n" + res.stdout + res.stderr);
    const result = JSON.parse(line.slice("RESULT ".length));
    for (const url of [
      "/_sites/no-such-site/",
      "/_sites/no-such-site/some/page",
    ]) {
      const r = result[url];
      assert.equal(r.status, 404, url);
      assert.match(r.type, /text\/html/, url);
      assert.match(r.text, /<h1>Site not found<\/h1>/, url);
      assert.match(r.text, /<strong>no-such-site<\/strong>/, url);
      assert.match(r.text, /<a href="\/">Go to your sites<\/a>/, url);
    }
    const escaped = result["/_sites/%3Cb%3Ex%3C%2Fb%3E/"];
    assert.equal(escaped.status, 404);
    assert.doesNotMatch(escaped.text, /<b>x<\/b>/);
    // a missing file under it is still just a 404
    const file = result["/_sites/no-such-site/files/missing.png"];
    assert.equal(file.status, 404);
    assert.doesNotMatch(file.text, /Site not found/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
