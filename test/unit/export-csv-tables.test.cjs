"use strict";
// CSV tables in document exports (haxtheweb/issues#3559 S60)
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  normalizeHtmlForDocumentExport,
} = require("../../src/siteRoutes/v1/exports.js");
const { parseCsvRows } = require("../../src/lib/exportCsvTables.js");

function makeSite(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-csv-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const siteDirectory = path.join(root, "site");
  fs.mkdirSync(path.join(siteDirectory, "files"), { recursive: true });
  fs.writeFileSync(
    path.join(siteDirectory, "files", "drinks.csv"),
    'Drink,Note\r\nLatte,"Milk, warm"\r\nTea,"<b>""hot""</b>"\r\n',
  );
  fs.writeFileSync(path.join(root, "outside.csv"), "secret,row\n1,2\n");
  return {
    siteDirectory,
    basePath: "/",
    manifest: { metadata: { site: { name: "site" } }, items: [] },
  };
}

test("csv rows: quotes, commas, CRLF and no row for the last line break", () => {
  assert.deepEqual(parseCsvRows('\uFEFFa,b\r\n"c, d","e ""f"""\r\n'), [
    ["a", "b"],
    ["c, d", 'e "f"'],
  ]);
  assert.deepEqual(parseCsvRows(""), []);
});

for (const mode of ["docx", "pdf", "epub"]) {
  test(`a CSV table is written as a table in ${mode}`, (t) => {
    const site = makeSite(t);
    const html = normalizeHtmlForDocumentExport(
      '<p>Before</p><lrn-table csv-file="files/drinks.csv" title="Menu"><p>Notes</p></lrn-table><csv-render data-source="files/drinks.csv"></csv-render>',
      "/",
      [],
      mode,
      site,
    );
    assert.equal((html.match(/<table>/g) || []).length, 2);
    assert.ok(html.includes("<th>Drink</th>"));
    assert.ok(html.includes("<td>Milk, warm</td>"));
    assert.ok(html.includes("&lt;b&gt;&quot;hot&quot;&lt;/b&gt;"));
    assert.ok(html.includes("<strong>Menu</strong>"));
    assert.ok(html.includes("<p>Notes</p>"));
    assert.ok(!html.includes("lrn-table"));
  });
}

test("a file outside the site is never read; the table becomes a link", (t) => {
  const site = makeSite(t);
  for (const source of [
    "../outside.csv",
    "files/../../outside.csv",
    "files/%2e%2e/%2e%2e/outside.csv",
    "files/missing.csv",
    "https://example.com/data.csv",
  ]) {
    const html = normalizeHtmlForDocumentExport(
      `<lrn-table csv-file="${source}" title="Data"></lrn-table>`,
      "/",
      [],
      "docx",
      site,
    );
    assert.ok(!html.includes("secret"), source);
    assert.ok(!html.includes("<table"), source);
    assert.ok(html.includes("[Table] Data"), source);
  }
});
