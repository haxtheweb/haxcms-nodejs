// The addresses an imported page had (haxtheweb/issues#3580): the same table in
// haxcms-php (tests/Unit/OldAddressesTest.php), and a site made from an import.
const { test, describe, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hax-old-addresses-"));
process.env.HAXCMS_ROOT = testRoot + "/";
const { HAXCMS, HAXCMSSite } = require("../../src/lib/HAXCMS.js");
HAXCMS.configDirectory = path.join(testRoot, "_config");
fs.ensureDirSync(HAXCMS.configDirectory);
const {
  pathOnSite,
  builtPageAddresses,
  keepOldAddresses,
} = require("../../src/systemRoutes/v1/routes/imports/oldAddresses.js");
const siteRedirects = require("../../src/lib/siteRedirects.js");

after(() => fs.removeSync(testRoot));

const ON_SITE = [
  ["https://example.com/blog/about/", "https://example.com/blog", "about"],
  ["http://www.example.com/blog/a%20b/", "https://example.com/blog/", "a b"],
  ["https://example.com/blog/", "https://example.com/blog", ""],
  ["https://other.org/about", "https://example.com", ""],
  ["https://example.com/?p=12", "https://example.com", ""],
  ["/caf%C3%A9", "https://example.com", "café"],
  ["https://example.com/blogs/x", "https://example.com/blog", "blogs/x"],
  ["https://example.com/a%FF", "https://example.com", "a%FF"],
  ["", "https://example.com", ""],
];
const BUILT = [
  ["guide/intro.md", false, ["guide/intro.html", "guide/intro"]],
  ["guide/intro.md", true, ["guide/intro", "guide/intro.html"]],
  ["/guide/", false, ["guide"]],
  ["guide/index.qmd", false, ["guide"]],
  ["README.md", true, [""]],
  ["/", false, [""]],
  ["https://example.org/a.md", false, []],
  ["./a.md#b?c", false, ["a.html", "a"]],
  [null, false, []],
];

test("a page's address as a path from the root of its website", () => {
  for (const [address, root, expected] of ON_SITE) {
    assert.equal(pathOnSite(address, root), expected, address);
  }
});

test("where a site builder publishes a file", () => {
  for (const [file, clean, expected] of BUILT) {
    assert.deepEqual(builtPageAddresses(file, clean), expected, String(file));
  }
});

test("a page without old addresses gets nothing", () => {
  assert.deepEqual(keepOldAddresses({}, ["", null]), {});
  assert.deepEqual(keepOldAddresses({}, ["a", "", "a", "b"]), {
    oldAddresses: ["a", "b"],
  });
});

describe("a site made from an import", () => {
  const build = (structure) => ({
    structure,
    type: "test",
    items: [
      {
        id: "one",
        title: "One",
        slug: "one",
        parent: null,
        order: 0,
        indent: 0,
        content: "<p>1</p>",
        oldAddresses: ["2020/first.html", "two"],
      },
      {
        id: "two",
        title: "Two",
        slug: "two",
        parent: null,
        order: 1,
        indent: 0,
        content: "<p>2</p>",
        oldAddresses: "not a list",
      },
    ],
  });
  const make = async (name, structure) => {
    const site = new HAXCMSSite();
    await site.newSite(testRoot, "/", name, null, null, build(structure));
    return site;
  };

  test("keeps the old addresses, in the first commit, and not on the pages", async () => {
    const site = await make("moved", "import");
    assert.deepEqual(siteRedirects.redirectsOf(site), [
      { from: "2020/first.html", item: "one", source: "import" },
    ]);
    // and a visitor who follows an old link is sent on
    assert.equal(
      siteRedirects.locationFor(
        site.manifest.items,
        siteRedirects.redirectsOf(site),
        "/2020/first.html",
      ),
      "../one",
    );
    const json = fs.readFileSync(
      path.join(site.siteDirectory, "site.json"),
      "utf8",
    );
    assert.ok(!json.includes("oldAddresses") && !json.includes("2020/first"));
    const { execFileSync } = require("child_process");
    const committed = execFileSync(
      "git",
      ["ls-files", "_config/settings/redirects.json"],
      { cwd: site.siteDirectory, encoding: "utf8" },
    );
    assert.equal(committed.trim(), "_config/settings/redirects.json");
  });

  test("a Kit's pages bring none", async () => {
    const site = await make("from-kit", "from-skeleton");
    assert.deepEqual(siteRedirects.redirectsOf(site), []);
  });
});
