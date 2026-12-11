"use strict";

// Unit tests for src/lib/staticRequestGuards.js (SEC-STATIC-DOTFILES,
// SEC-LOCAL-ORIGIN): decoded-path dotfile decisions, ".." refusal, strict
// bypass flag parsing, and the local-mode cross-site write guard.
//
// Constraints honored: CommonJS (.cjs), require(), NO optional chaining,
// node:test + node:assert/strict.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const guards = require(
  path.join(__dirname, "..", "..", "src", "lib", "staticRequestGuards.js"),
);

test("hasParentDirectorySegment catches raw and encoded traversal", () => {
  assert.equal(
    guards.hasParentDirectorySegment("/_sites/a/.well-known/../.git/config"),
    true,
  );
  assert.equal(
    guards.hasParentDirectorySegment(
      "/_sites/a/.well-known/%2e%2e/.git/config",
    ),
    true,
  );
  assert.equal(
    guards.hasParentDirectorySegment(
      "/_sites/a/.well-known/%2E%2E%2F.git/config",
    ),
    true,
  );
  assert.equal(
    guards.hasParentDirectorySegment("/_sites/a/.well-known/..%5C.git/config"),
    true,
  );
  assert.equal(
    guards.hasParentDirectorySegment("/_sites/a/files/x..y.png"),
    false,
  );
  assert.equal(guards.hasParentDirectorySegment("/_sites/a/files/..."), false);
  assert.equal(guards.hasParentDirectorySegment("/x/api/thing?q=../.."), false);
});

test("shouldAllowWellKnownDotfiles only allows .well-known", () => {
  assert.equal(
    guards.shouldAllowWellKnownDotfiles("/_sites/a/.well-known/security.txt"),
    true,
  );
  assert.equal(
    guards.shouldAllowWellKnownDotfiles("/.well-known/agent-skills/index.json"),
    true,
  );
  assert.equal(
    guards.shouldAllowWellKnownDotfiles("/.well-known/api-catalog?x=1"),
    true,
  );
  assert.equal(
    guards.shouldAllowWellKnownDotfiles("/_sites/a/.well-known/../.git/config"),
    false,
  );
  assert.equal(
    guards.shouldAllowWellKnownDotfiles(
      "/_sites/a/.well-known/%2e%2e/.git/config",
    ),
    false,
  );
  assert.equal(
    guards.shouldAllowWellKnownDotfiles("/_sites/a/.well-known/.git/config"),
    false,
  );
  assert.equal(
    guards.shouldAllowWellKnownDotfiles("/_sites/a/.git/.well-known/x"),
    false,
  );
  assert.equal(
    guards.shouldAllowWellKnownDotfiles("/_sites/a/files/x.png"),
    false,
  );
});

test("isEnabledFlagValue only accepts explicit truthy values", () => {
  assert.equal(guards.isEnabledFlagValue("true"), true);
  assert.equal(guards.isEnabledFlagValue("TRUE"), true);
  assert.equal(guards.isEnabledFlagValue(" 1 "), true);
  assert.equal(guards.isEnabledFlagValue(true), true);
  assert.equal(guards.isEnabledFlagValue("false"), false);
  assert.equal(guards.isEnabledFlagValue("0"), false);
  assert.equal(guards.isEnabledFlagValue(""), false);
  assert.equal(guards.isEnabledFlagValue("no"), false);
  assert.equal(guards.isEnabledFlagValue(undefined), false);
});

function req(method, headers) {
  return { method: method, headers: headers || {} };
}

test("isCrossSiteLocalModeWrite allows same-origin and header-less writes", () => {
  assert.equal(
    guards.isCrossSiteLocalModeWrite(
      req("POST", {
        host: "localhost:3000",
        origin: "http://localhost:3000",
        "sec-fetch-site": "same-origin",
      }),
    ),
    false,
  );
  assert.equal(
    guards.isCrossSiteLocalModeWrite(
      req("POST", { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" }),
    ),
    false,
  );
  assert.equal(
    guards.isCrossSiteLocalModeWrite(req("POST", { host: "localhost:3000" })),
    false,
  );
  assert.equal(
    guards.isCrossSiteLocalModeWrite(
      req("GET", { host: "localhost:3000", origin: "https://evil.example" }),
    ),
    false,
  );
  assert.equal(
    guards.isCrossSiteLocalModeWrite(
      req("POST", { host: "localhost:3000", origin: "http://localhost:8000" }),
      ["http://localhost:8000"],
    ),
    false,
  );
});

test("isCrossSiteLocalModeWrite refuses cross-site writes", () => {
  assert.equal(
    guards.isCrossSiteLocalModeWrite(
      req("POST", { host: "localhost:3000", origin: "https://evil.example" }),
    ),
    true,
  );
  assert.equal(
    guards.isCrossSiteLocalModeWrite(
      req("DELETE", { host: "localhost:3000", "sec-fetch-site": "cross-site" }),
    ),
    true,
  );
  assert.equal(
    guards.isCrossSiteLocalModeWrite(
      req("POST", { host: "localhost:3000", origin: "null" }),
    ),
    true,
  );
  assert.equal(
    guards.isCrossSiteLocalModeWrite(
      req("PUT", { host: "localhost:3000", origin: "http://localhost:4000" }),
    ),
    true,
  );
});

test("isSitePackagingFileRequest refuses a multi-site site's packaging files", () => {
  const options = {
    singleSite: false,
    sitesDirectory: "_sites",
    basePath: "/",
  };
  for (const url of [
    "/_sites/blog/Dockerfile",
    "/_sites/blog/package.json",
    "/_sites/blog/package-lock.json",
    "/_sites/blog/yarn.lock",
    "/_sites/blog/netlify.toml",
    "/_sites/blog/web-dev-server.haxcms.config.cjs",
    "/_sites/blog/docker/haxcms-site.conf",
    "/_sites/blog/docker/",
    "/_sites/blog/Dockerfile?x=1",
    "/_sites/blog/%44ockerfile",
    "/_sites/blog/package%2ejson",
    "/_sites/blog/DOCKERFILE",
    "//_sites//blog//package.json",
    "/_sites/blog/custom/Dockerfile",
    "/_sites/blog/custom/package.json",
    "/_sites/blog/custom/yarn.lock",
    "/_sites/blog/custom/rollup.config.js",
  ]) {
    assert.equal(guards.isSitePackagingFileRequest(url, options), true, url);
  }
  for (const url of [
    "/_sites/blog/",
    "/_sites/blog",
    "/_sites/package.json",
    "/package.json",
    "/_sites/blog/build-haxcms.js",
    "/_sites/blog/build.js",
    "/_sites/blog/site.json",
    "/_sites/blog/manifest.json",
    "/_sites/blog/AGENTS.md",
    "/_sites/blog/build/es6/node_modules/lit/package.json",
    "/_sites/blog/files/package.json",
    "/_sites/blog/files/Dockerfile",
    "/_sites/blog/pages/docker/index.html",
    "/_sites/blog/dockerfile-notes.md",
    "/_sites/blog/x/api/v1/site",
    "/system/api/v1/package.json",
    "/_sites/blog/custom/build/custom.es6.js",
    "/_sites/blog/custom/build/package.json",
    "/_sites/blog/custom/src/custom.js",
    "/_sites/blog/rollup.config.js",
    "/_sites/blog/pages/custom/package.json",
  ]) {
    assert.equal(guards.isSitePackagingFileRequest(url, options), false, url);
  }
});

test("isSitePackagingFileRequest honors a custom sites directory and base path", () => {
  const options = {
    singleSite: false,
    sitesDirectory: "sites",
    basePath: "/haxcms/",
  };
  assert.equal(
    guards.isSitePackagingFileRequest("/haxcms/sites/blog/Dockerfile", options),
    true,
  );
  assert.equal(
    guards.isSitePackagingFileRequest(
      "/haxcms/_sites/blog/Dockerfile",
      options,
    ),
    false,
  );
});

test("isSitePackagingFileRequest refuses the served site's own packaging files in single-site mode", () => {
  const options = { singleSite: true, sitesDirectory: "_sites", basePath: "/" };
  for (const url of [
    "/Dockerfile",
    "/package.json",
    "/docker/haxcms-site.conf",
  ]) {
    assert.equal(guards.isSitePackagingFileRequest(url, options), true, url);
  }
  for (const url of [
    "/",
    "/build-haxcms.js",
    "/site.json",
    "/build/es6/node_modules/lit/package.json",
    "/files/package.json",
    "/x/api/v1/site",
  ]) {
    assert.equal(guards.isSitePackagingFileRequest(url, options), false, url);
  }
});
