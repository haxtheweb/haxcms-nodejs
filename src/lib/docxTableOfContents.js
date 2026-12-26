"use strict";

const JSZip = require("jszip");
const { Parser } = require("htmlparser2");

/**
 * A Word document's table of contents is not imported: it repeats the
 * headings, and the site's menu already lists them. The OpenDocument import
 * skips it the same way (odtToHtml.js).
 *
 * Only what Word itself marks as one is skipped, never text that looks like
 * one:
 * - the block Word inserts from References > Table of Contents, a w:sdt whose
 *   gallery is "Table of Contents" (the same words in every language)
 * - the lines of one inserted without that block, which have Word's own
 *   styles toc 1 to toc 9 (DOCX_STYLE_MAP)
 *
 * Parity: haxcms-php keeps the same two rules in lib/DocxToHtml.php.
 */
const TOC_GALLERY = "Table of Contents";

// mammoth options for importing a document; `!` drops the paragraph
const DOCX_STYLE_MAP = ["u => em", "strike => del"].concat(
  [1, 2, 3, 4, 5, 6, 7, 8, 9].map(
    (level) => `p[style-name='toc ${level}'] => !`,
  ),
);

const localName = (name) => name.slice(name.indexOf(":") + 1);

/**
 * The document's XML without its table of contents blocks.
 * @param {string} xml word/document.xml
 * @returns {string}
 */
function withoutTocBlocks(xml) {
  const open = [];
  let result = "";
  let copied = 0;
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        const tag = localName(name);
        if (tag === "sdt") {
          open.push({ start: parser.startIndex, toc: false });
        } else if (tag === "docPartGallery" && open.length > 0) {
          const value = Object.keys(attributes).find(
            (key) => localName(key) === "val",
          );
          if (value && attributes[value] === TOC_GALLERY) {
            open[open.length - 1].toc = true;
          }
        }
      },
      onclosetag(name, implied) {
        if (implied || localName(name) !== "sdt" || open.length === 0) {
          return;
        }
        const block = open.pop();
        // one inside another goes with the outer one
        if (block.toc && !open.some((outer) => outer.toc)) {
          result += xml.slice(copied, block.start);
          copied = parser.endIndex + 1;
        }
      },
    },
    { xmlMode: true },
  );
  parser.end(xml);
  return result + xml.slice(copied);
}

/**
 * A .docx without its table of contents blocks.
 * @param {Buffer} buffer what boundZipBuffer returned: entries are stored
 *   uncompressed, so a document that has none is seen without opening it
 * @returns {Promise<Buffer>}
 */
async function withoutTableOfContents(buffer) {
  if (!buffer.includes(TOC_GALLERY)) {
    return buffer;
  }
  const zip = await JSZip.loadAsync(buffer, { createFolders: false });
  const part = zip.file("word/document.xml");
  if (!part) {
    return buffer;
  }
  const xml = await part.async("string");
  const rest = withoutTocBlocks(xml);
  if (rest === xml) {
    return buffer;
  }
  zip.file("word/document.xml", rest, { createFolders: false });
  return zip.generateAsync({ type: "nodebuffer", compression: "STORE" });
}

/**
 * Converted HTML without the links Word's bookmarks leave behind. A bookmark
 * becomes a named, empty link; stripMSWord takes the name, and what is left
 * leads nowhere and holds nothing. Run after stripMSWord. A link with any
 * attribute or content is never touched.
 * @param {string} html
 * @returns {string}
 */
function withoutBookmarkLeftovers(html) {
  return html.replaceAll("<a></a>", "");
}

module.exports = {
  DOCX_STYLE_MAP,
  withoutTocBlocks,
  withoutTableOfContents,
  withoutBookmarkLeftovers,
};
