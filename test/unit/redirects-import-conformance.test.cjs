// Redirects from an import, conformance (haxtheweb/issues#3580).
//
// test/conformance/entities/redirects-import.json is this repo's copy of
// https://github.com/haxtheweb/json-outline-schema/blob/master/conformance/entities/redirects-import.json.
// haxcms-php runs the same cases (tests/Unit/RedirectsImportTest.php).
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const redirects = require("../../src/lib/siteRedirects.js");

const doc = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "../conformance/entities/redirects-import.json"),
    "utf8",
  ),
);

// this many pages, each with this many old addresses
async function importAtCap({ pages, each, length }) {
  const siteDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "hax-redirects-import-"),
  );
  const items = [];
  const brought = [];
  for (let i = 1; i <= pages; i++) {
    items.push({ id: `item-${i}`, slug: `page-${i}` });
    brought.push({
      item: `item-${i}`,
      addresses: Array.from(
        { length: each },
        (_, n) => `old-${n + 1}-${i}${"a".repeat(length)}`,
      ),
    });
  }
  const site = { siteDirectory, manifest: { id: "cap", items } };
  try {
    const list = redirects.imported(items, brought);
    await redirects.rememberImported(site, brought);
    return {
      count: list.length,
      first: list[0].from,
      last: list[list.length - 1].from,
      fits: list.length > 0 && list.length < pages * each,
      saved: redirects.redirectsOf(site).length === list.length,
    };
  } finally {
    fs.rmSync(siteDirectory, { recursive: true, force: true });
  }
}

describe("conformance: redirects from an import", () => {
  for (const c of doc.cases) {
    test(`${c.id} ${c.title}`, async () => {
      for (const step of c.steps) {
        const answer =
          step.op === "importAtCap"
            ? await importAtCap(step)
            : { redirects: redirects.imported(step.items, step.pages) };
        for (const key of Object.keys(step.expect)) {
          assert.deepEqual(answer[key], step.expect[key], key);
        }
      }
    });
  }

  test("a list that can't be stored doesn't throw", async () => {
    const file = path.join(os.tmpdir(), `hax-not-a-folder-${process.pid}`);
    fs.writeFileSync(file, "");
    try {
      await redirects.rememberImported(
        {
          siteDirectory: file,
          manifest: { id: "x", items: [{ id: "item-1", slug: "a" }] },
        },
        [{ item: "item-1", addresses: ["b"] }],
      );
    } finally {
      fs.rmSync(file);
    }
  });
});
