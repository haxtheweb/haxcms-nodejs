"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const {
  DOCX_STYLE_MAP,
  withoutTocBlocks,
  withoutTableOfContents,
} = require("../../src/lib/docxTableOfContents.js");

const block = (gallery, content) =>
  `<w:sdt><w:sdtPr><w:docPartObj><w:docPartGallery w:val="${gallery}"/></w:docPartObj></w:sdtPr><w:sdtContent>${content}</w:sdtContent></w:sdt>`;
const TOC = "Table of Contents";

test("only the marked block is cut, and the rest is byte for byte the same", () => {
  const before = '<w:p  a="é &amp; 1"/>';
  const other = block("Cover Pages", "<w:p>x</w:p>");
  assert.equal(
    withoutTocBlocks(
      `<w:body>${before}${block(TOC, "<w:p/>")}${other}</w:body>`,
    ),
    `<w:body>${before}${other}</w:body>`,
  );
});

test("a block inside another: only the one that is marked goes", () => {
  assert.equal(
    withoutTocBlocks(block("Other", `a${block(TOC, "b")}c`)),
    block("Other", "ac"),
  );
  assert.equal(
    withoutTocBlocks(`<x>${block(TOC, `a${block(TOC, "b")}c`)}d</x>`),
    "<x>d</x>",
  );
});

test("a block that never closes is left alone", () => {
  const cut = block(TOC, "a").replace("</w:sdt>", "");
  assert.equal(withoutTocBlocks(`<x>${cut}`).startsWith("<x><w:sdt>"), true);
});

test("a document with none is handed back as it was", async () => {
  const zip = new JSZip();
  zip.file("word/document.xml", "<x/>");
  const none = await zip.generateAsync({ type: "nodebuffer" });
  assert.equal(await withoutTableOfContents(none), none);
  zip.file("word/document.xml", `<x>${TOC}</x>`);
  const said = await zip.generateAsync({ type: "nodebuffer" });
  assert.equal(await withoutTableOfContents(said), said);
});

test("lines in Word's own toc styles are dropped, by name in any case", async () => {
  const zip = new JSZip();
  const W =
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const REL = "http://schemas.openxmlformats.org";
  zip.file(
    "[Content_Types].xml",
    `<Types xmlns="${REL}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<Relationships xmlns="${REL}/package/2006/relationships"><Relationship Id="r1" Type="${REL}/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
  );
  zip.file(
    "word/_rels/document.xml.rels",
    `<Relationships xmlns="${REL}/package/2006/relationships"><Relationship Id="r1" Type="${REL}/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
  );
  // a German document: the ids are translated, the names are not
  zip.file(
    "word/styles.xml",
    `<w:styles ${W}><w:style w:type="paragraph" w:styleId="Verzeichnis1"><w:name w:val="toc 1"/></w:style><w:style w:type="paragraph" w:styleId="V2"><w:name w:val="TOC 2"/></w:style><w:style w:type="paragraph" w:styleId="V3"><w:name w:val="toc notes"/></w:style></w:styles>`,
  );
  const p = (style, text) =>
    `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
  zip.file(
    "word/document.xml",
    `<w:document ${W}><w:body>${p("Verzeichnis1", "Eins 1")}${p("V2", "Zwei 2")}${p("V3", "Kept")}</w:body></w:document>`,
  );
  const { value } = await require("mammoth").convertToHtml(
    { buffer: await zip.generateAsync({ type: "nodebuffer" }) },
    { styleMap: DOCX_STYLE_MAP },
  );
  assert.equal(value, "<p>Kept</p>");
});
