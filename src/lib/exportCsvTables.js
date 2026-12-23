/**
 * CSV tables in document exports (haxtheweb/issues#3559 S60).
 *
 * lrn-table and csv-render keep a page's table in a .csv file and draw it in
 * the browser, so the page's HTML has no rows for a DOCX, PDF or EPUB to
 * carry. This reads the file and writes the rows as a plain <table>; a file
 * that is not in the site becomes a link to it, so a table is never dropped
 * without a trace.
 *
 * Security (SEC-PATH): only a .csv / .tsv / .txt file that resolves inside the
 * site directory is read (resolveLocalImageFile: no "..", no NUL, realpath
 * contained). Nothing is fetched. Cells are escaped as text.
 *
 * Mirrors haxcms-php ExportConverters::csvExportRows; keep the two in step.
 */
const fs = require("fs");
const path = require("path");
const { resolveLocalImageFile } = require("./exportImageResolver.js");

const CSV_TABLE_SELECTOR = "lrn-table,csv-render";
const CSV_EXTENSIONS = [".csv", ".tsv", ".txt"];
const CSV_MAX_BYTES = 5 * 1024 * 1024;
const CSV_MAX_ROWS = 5000;

function escapeText(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Rows of a delimited file, the way csv-render reads one: quoted cells, ""
 * for a quote, and no extra row for the line break at the end.
 * @returns {string[][]}
 */
function parseCsvRows(text, delimiter = ",") {
  const source = String(text || "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const endRow = () => {
    row.push(cell);
    rows.push(row);
    row = [];
    cell = "";
  };
  for (let i = 0; i < source.length && rows.length < CSV_MAX_ROWS; i++) {
    const c = source[i];
    if (quoted) {
      if (c === '"' && source[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        cell += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === delimiter) {
      row.push(cell);
      cell = "";
    } else if (c === "\n") {
      endRow();
    } else if (c !== "\r") {
      cell += c;
    }
  }
  if (rows.length < CSV_MAX_ROWS && (cell !== "" || row.length)) {
    endRow();
  }
  return rows;
}

/**
 * The rows of a site's CSV file, or null when it is not one we may read.
 */
function csvExportRows(source, siteBasePath, siteDirectory) {
  if (!siteDirectory) {
    return null;
  }
  try {
    const value = String(source || "")
      .trim()
      .replace(/[?#].*$/, "");
    const file = resolveLocalImageFile(
      decodeURIComponent(value),
      siteBasePath || "/",
      fs.realpathSync(siteDirectory),
    );
    if (!file) {
      return null;
    }
    const extension = path.extname(file).toLowerCase();
    if (
      CSV_EXTENSIONS.indexOf(extension) === -1 ||
      fs.statSync(file).size > CSV_MAX_BYTES
    ) {
      return null;
    }
    const rows = parseCsvRows(
      fs.readFileSync(file, "utf8"),
      extension === ".tsv" ? "\t" : ",",
    );
    return rows.length ? rows : null;
  } catch {
    return null;
  }
}

/**
 * HTML for one CSV table element: its rows as a table, or a link to the file.
 */
function csvElementExportHtml(el, linkHref, siteBasePath, siteDirectory) {
  const source = el.getAttribute("csv-file") || el.getAttribute("data-source");
  if (!source) {
    return "";
  }
  const caption = el.getAttribute("caption") || el.getAttribute("title") || "";
  // words the author placed inside the element stay with the table
  const inner = el.innerHTML || "";
  const rows = csvExportRows(source, siteBasePath, siteDirectory);
  if (!rows) {
    const label = caption || source.split("/").pop();
    return `${inner}<p><a href="${escapeText(linkHref(source))}">[Table] ${escapeText(label)}</a></p>`;
  }
  const cells = (row, tag) =>
    `<tr>${row.map((c) => `<${tag}>${escapeText(c)}</${tag}>`).join("")}</tr>`;
  const title = caption ? `<p><strong>${escapeText(caption)}</strong></p>` : "";
  return (
    title +
    inner +
    `<table><thead>${cells(rows[0], "th")}</thead>` +
    `<tbody>${rows
      .slice(1)
      .map((row) => cells(row, "td"))
      .join("")}</tbody></table>`
  );
}

module.exports = {
  CSV_TABLE_SELECTOR,
  parseCsvRows,
  csvExportRows,
  csvElementExportHtml,
};
