"use strict";

// haxtheweb/issues#3427: the boilerplate 404.html sends a missing address to
// the site's folder with the rest of the address as ?p=/route. It used to
// know the folder only on GitHub, GitLab and Codeberg Pages and sent every
// other host to its root, so a static site in a subfolder broke on reload.
// Now <meta name="haxcms-base-path"> says where the site is, and without it
// the page looks for the nearest folder above that has a site.json.
//
// Constraints honored: CommonJS (.cjs), require(), NO optional chaining,
// node:test + node:assert/strict.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const FILE = path.join(
  __dirname,
  "..",
  "..",
  "src",
  "boilerplate",
  "site",
  "404.html",
);

function script() {
  const html = fs.readFileSync(FILE, "utf8");
  const match = html.match(/<script[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(match, "404.html has an inline script");
  return match[1];
}

// run 404.html at url; sites lists the folders that answer site.json with
// JSON ("html" makes a folder answer with a page instead)
function redirectFor(url, options) {
  const opts = options || {};
  const sites = opts.sites || {};
  const u = new URL(url);
  const requested = [];
  return new Promise((resolve) => {
    const location = {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port,
      pathname: u.pathname,
      search: u.search,
      hash: u.hash,
      replace: function (to) {
        resolve({ to: to, requested: requested });
      },
    };
    const fetch = function (address, init) {
      requested.push(init.method + " " + address);
      const folder = address.substring(0, address.length - "site.json".length);
      const kind = sites[folder];
      const answer = (status, type) =>
        Promise.resolve({
          ok: status >= 200 && status < 300,
          status: status,
          headers: {
            get: function () {
              return type;
            },
          },
        });
      if (kind === "json") {
        return answer(200, "application/json; charset=utf-8");
      }
      if (kind === "no-head" && init.method === "HEAD") {
        return answer(405, "text/plain");
      }
      if (kind === "no-head") {
        return answer(200, "application/json");
      }
      if (kind === "html") {
        return answer(200, "text/html");
      }
      if (kind === "error") {
        return Promise.reject(new Error("offline"));
      }
      return answer(404, "text/html");
    };
    const document = {
      querySelector: function (selector) {
        if (
          typeof opts.meta === "string" &&
          selector === 'meta[name="haxcms-base-path"]'
        ) {
          return {
            getAttribute: function () {
              return opts.meta;
            },
          };
        }
        return null;
      },
    };
    const window = { location: location };
    vm.runInNewContext(script(), {
      window: window,
      document: document,
      fetch: fetch,
    });
  });
}

describe("404.html", () => {
  test("Pages hosts keep their folder rule and make no requests", async () => {
    const r = await redirectFor("https://org.github.io/repo/some/page");
    assert.equal(r.to, "https://org.github.io/repo/?p=/some/page");
    assert.deepEqual(r.requested, []);
    const user = await redirectFor("https://org.github.io/page");
    assert.equal(user.to, "https://org.github.io/?p=/page");
  });

  test("a known base path goes straight to the site's folder", async () => {
    const r = await redirectFor(
      "https://example.test/dept/handbook/some/page?a=b&c=d#top",
      { meta: "/dept/handbook/" },
    );
    assert.equal(
      r.to,
      "https://example.test/dept/handbook/?p=/some/page&q=a=b~and~c=d#top",
    );
    assert.deepEqual(r.requested, []);
  });

  test("without one it finds the nearest folder with a site.json", async () => {
    const r = await redirectFor("https://example.test/a/b/site/x/y", {
      sites: { "/a/b/site/": "json" },
    });
    assert.equal(r.to, "https://example.test/a/b/site/?p=/x/y");
    assert.deepEqual(r.requested, [
      "HEAD /a/b/site/x/site.json",
      "HEAD /a/b/site/site.json",
    ]);
  });

  test("one folder down and at the root", async () => {
    const one = await redirectFor("https://example.test/site/page", {
      sites: { "/site/": "json" },
    });
    assert.equal(one.to, "https://example.test/site/?p=/page");
    const root = await redirectFor("https://example.test/page/deeper", {
      sites: { "/": "json" },
    });
    assert.equal(root.to, "https://example.test/?p=/page/deeper");
  });

  test("a page answered for site.json is not a site; nothing found keeps the root", async () => {
    const r = await redirectFor("https://example.test/a/b/page", {
      sites: { "/a/b/": "html", "/a/": "error" },
    });
    assert.equal(r.to, "https://example.test/?p=/a/b/page");
  });

  test("a host that refuses HEAD is asked with GET", async () => {
    const r = await redirectFor("https://example.test/site/page", {
      sites: { "/site/": "no-head" },
    });
    assert.equal(r.to, "https://example.test/site/?p=/page");
    assert.deepEqual(r.requested, [
      "HEAD /site/site.json",
      "GET /site/site.json",
    ]);
  });

  test("a base path that isn't a plain path, or isn't this address's, is ignored", async () => {
    const bad = await redirectFor("https://example.test/site/page", {
      meta: "//evil.test/",
      sites: { "/site/": "json" },
    });
    assert.equal(bad.to, "https://example.test/site/?p=/page");
    const other = await redirectFor("https://example.test/site/page", {
      meta: "/elsewhere/",
      sites: { "/site/": "json" },
    });
    assert.equal(other.to, "https://example.test/site/?p=/page");
  });
});
