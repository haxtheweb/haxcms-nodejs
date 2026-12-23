const {
  getApiBasePath,
  resolveSiteForRequest,
  getSiteBasePath,
  sendFormattedResponse,
  findItemByIdOrSlug,
  getOrderedItems,
  getItemContent,
  getQueryValue,
  itemToSummary,
  serializePayload,
  isAnonymousSiteApiRequest,
  isItemVisibleToAnonymous,
  getSiteLanguage,
} = require("./siteRouteUtils.js");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { HAXCMS } = require("../../lib/HAXCMS.js");
const {
  convertHtmlToDocxBuffer,
  htmlToPdfBuffer,
} = require("../../lib/convertUtils.js");
const {
  resolveExportImages,
  resolveExportImageToFileUrl,
  finalizeExportHtml,
  createExportImageBudget,
} = require("../../lib/exportImageResolver.js");
const os = require("os");
const {
  CSV_TABLE_SELECTOR,
  csvElementExportHtml,
} = require("../../lib/exportCsvTables.js");
const EPUB = require("epub-gen-memory");
const { parse } = require("node-html-parser");
const TurndownService = require("turndown");
// Security (SEC-ROUTE): client-safe exception text (no paths / stack internals)
const { clientSafeErrorDetail } = require("../../lib/clientErrorMessage.js");

const turndownService = new TurndownService();

const SITE_EXPORT_FORMATS = [
  "zip",
  "markdown",
  "md",
  "pdf",
  "docx",
  "epub",
  "html",
  "skeleton",
];
const ITEM_EXPORT_FORMATS = [
  "pdf",
  "docx",
  "html",
  "md",
  "json",
  "yaml",
  "xml",
  "epub",
];
const EXPORT_MEDIA_TYPES = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  epub: "application/epub+zip",
  html: "text/html",
  md: "text/markdown",
  json: "application/json",
  yaml: "application/yaml",
  xml: "application/xml",
};

const EPUB_EXPORT_CSS = `body { font-family: serif; line-height: 1.6; margin: 0; padding: 1em; }
h1, h2, h3, h4, h5, h6 { font-family: sans-serif; margin-top: 1.5em; margin-bottom: 0.5em; }
p { margin: 0.5em 0; }
img { max-width: 100%; height: auto; }
table { border-collapse: collapse; width: 100%; }
td, th { border: 1px solid #ccc; padding: 0.5em; }
blockquote { margin: 1em; padding: 0.5em 1em; border-left: 3px solid #ccc; }
pre { background: #f4f4f4; padding: 1em; overflow-x: auto; }
.responsive-iframe-container { position: relative; overflow: hidden; width: 100%; padding-top: 56.25%; }
.responsive-iframe { position: absolute; top: 0; left: 0; bottom: 0; right: 0; width: 100%; height: 100%; }`;

function normalizeFormatValue(value = "") {
  return String(value || "")
    .trim()
    .toLowerCase();
}

function getSystemApiBasePath(apiBasePath = "/x/api") {
  const normalizedSystemRequestBase = String(
    HAXCMS.systemRequestBase || "system/api/",
  )
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  return String(apiBasePath || "/x/api").replace(
    /\/x\/api$/,
    `/${normalizedSystemRequestBase}`,
  );
}

// Accessibility: every exported HTML document declares the site's language
// (WCAG 3.1.1) and its text direction, so screen readers pick the right voice
// and right-to-left sites read in order. Only BCP 47 characters are kept.
const RTL_LANGUAGES = new Set([
  "ar",
  "arc",
  "ckb",
  "dv",
  "fa",
  "he",
  "ks",
  "ku",
  "ps",
  "sd",
  "ug",
  "ur",
  "yi",
]);

function getSiteExportLang(site) {
  const lang = String(getSiteLanguage(site) || "")
    .replace(/[^A-Za-z0-9-]/g, "")
    .slice(0, 35);
  return lang || "en";
}

function getExportLangDirAttributes(lang) {
  const primary = String(lang || "en")
    .split("-")[0]
    .toLowerCase();
  const dir = RTL_LANGUAGES.has(primary) ? "rtl" : "ltr";
  return `lang="${escapeHtmlValue(lang)}" dir="${dir}"`;
}

function escapeHtmlValue(value = "") {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeDownloadFileName(value = "", fallback = "export") {
  const sanitized = String(value || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  if (sanitized !== "") {
    return sanitized;
  }
  return fallback;
}

function getSiteExportFileBaseName(site) {
  if (
    site &&
    site.manifest &&
    site.manifest.metadata &&
    site.manifest.metadata.site &&
    site.manifest.metadata.site.name
  ) {
    return sanitizeDownloadFileName(site.manifest.metadata.site.name, "site");
  }
  if (site && site.manifest && site.manifest.title) {
    return sanitizeDownloadFileName(site.manifest.title, "site");
  }
  if (site && site.name) {
    return sanitizeDownloadFileName(site.name, "site");
  }
  return "site";
}

function getItemExportFileBaseName(item) {
  if (item && item.slug) {
    return sanitizeDownloadFileName(item.slug, "item");
  }
  if (item && item.title) {
    return sanitizeDownloadFileName(item.title, "item");
  }
  if (item && item.id) {
    return sanitizeDownloadFileName(item.id, "item");
  }
  return "item";
}

function buildSiteExportDocumentTitle(site) {
  if (site && site.manifest && site.manifest.title) {
    return String(site.manifest.title);
  }
  if (site && site.name) {
    return String(site.name);
  }
  return "Site export";
}

/**
 * The data-item-parents attribute a site export's container carries, so an
 * import can rebuild the outline: a JSON object of item id to parent id for
 * every exported page whose parent is in the same export (a branch's root,
 * or a page whose parent was left out as not visible, is top level). On the
 * container, not each page, because Insights splits the document export by
 * its exact <article> markup. haxcms-php exportItemParentsAttribute writes
 * the same JSON.
 * @param {Array} items - the exported items, in export order
 * @returns {string}
 */
function exportItemParentsAttribute(items) {
  const ids = new Set();
  for (let i = 0; i < items.length; i++) {
    if (items[i] && items[i].id) {
      ids.add(String(items[i].id));
    }
  }
  const parents = {};
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item && item.id && item.parent && ids.has(String(item.parent))) {
      parents[String(item.id)] = String(item.parent);
    }
  }
  return ` data-item-parents="${escapeHtmlValue(JSON.stringify(parents))}"`;
}

function buildItemExportDocumentTitle(item) {
  if (item && item.title) {
    return String(item.title);
  }
  if (item && item.slug) {
    return String(item.slug);
  }
  if (item && item.id) {
    return String(item.id);
  }
  return "Item export";
}

function getExportMediaType(format = "pdf") {
  if (Object.prototype.hasOwnProperty.call(EXPORT_MEDIA_TYPES, format)) {
    return EXPORT_MEDIA_TYPES[format];
  }
  return "application/octet-stream";
}

/**
 * Build an absolute http(s):// URL to use as the <base> for PDF export so
 * relative image/resource URLs resolve when Puppeteer renders the page.
 * Falls back to the site-relative base path when no Host header is available
 * (e.g. CLI context). Mirrors app.js getRequestAbsoluteUrl by delegating to
 * HAXCMS.resolveTrustedProtocol / resolveTrustedHost for trust-proxy +
 * allowedHosts safety.
 */
function buildAbsoluteSiteBaseUrl(req, site) {
  const siteBasePath = getSiteBasePath(site);
  const protocol = HAXCMS.resolveTrustedProtocol(req);
  const host = HAXCMS.resolveTrustedHost(req);
  if (host === "") {
    return siteBasePath;
  }
  return protocol + "://" + host + siteBasePath;
}

// Security (SEC-SSRF): image-resolution context for a site export. Images are
// resolved against the site directory (and the site's own absolute URL, which
// the PDF path absolutises srcs against) instead of being fetched over the
// network by the export libraries. Mirrors PHP resolvePdfImageSources.
function buildExportImageOptions(site, selfBaseUrl) {
  return {
    siteDir: site && site.siteDirectory ? String(site.siteDirectory) : null,
    siteBasePath: getSiteBasePath(site),
    selfBaseUrl:
      selfBaseUrl && /^https?:\/\//i.test(selfBaseUrl) ? selfBaseUrl : null,
  };
}

async function convertHtmlToDownloadBuffer(
  format = "pdf",
  html = "",
  base = "/",
  imageOptions,
) {
  const normalizedFormat = normalizeFormatValue(format);
  if (normalizedFormat === "docx") {
    try {
      const docxBuffer = await convertHtmlToDocxBuffer(html, imageOptions);
      if (!docxBuffer || docxBuffer.length < 1) {
        const emptyError = new Error("Export conversion returned empty output");
        emptyError.status = 502;
        throw emptyError;
      }
      return docxBuffer;
    } catch (e) {
      const conversionError = new Error(
        clientSafeErrorDetail(e, "Unable to complete DOCX export conversion"),
      );
      conversionError.status = e && e.status ? e.status : 502;
      throw conversionError;
    }
  }
  if (normalizedFormat === "pdf") {
    try {
      const pdfBuffer = await htmlToPdfBuffer(html, base, imageOptions);
      if (!pdfBuffer || pdfBuffer.length < 1) {
        const emptyError = new Error("Export conversion returned empty output");
        emptyError.status = 502;
        throw emptyError;
      }
      return pdfBuffer;
    } catch (e) {
      const conversionError = new Error(
        clientSafeErrorDetail(e, "Unable to complete PDF export conversion"),
      );
      conversionError.status = e && e.status ? e.status : 502;
      throw conversionError;
    }
  }
  throw new Error(`Unsupported conversion format "${normalizedFormat}"`);
}

function sendDownloadResponse(res, buffer, mediaType, filename) {
  const safeMediaType = String(mediaType || "application/octet-stream");
  const safeFilename = String(filename || "export.bin").replace(/"/g, "");
  const safeBuffer = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  res.status(200);
  res.setHeader("Content-Type", safeMediaType);
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${safeFilename}"`,
  );
  res.setHeader("Content-Length", safeBuffer.length);
  return res.send(safeBuffer);
}

// Drop items an anonymous visitor must not see (unpublished or hidden from the
// menu). Applied to whole-site exports served to anonymous callers so they can
// never reveal pages the per-item routes 404 on. Mirrors PHP
// ExportConverters::filterItemsVisibleToAnonymous.
function filterItemsVisibleToAnonymous(items = []) {
  return (Array.isArray(items) ? items : []).filter(
    (item) => item && isItemVisibleToAnonymous(item),
  );
}

// Ordered items for a whole-site export, optionally limited to the branch
// under ancestor. Mirrors PHP ExportConverters::getSiteExportItems.
function getSiteExportItems(site, ancestor) {
  const orderedItems = getOrderedItems(site);
  if (
    !ancestor ||
    !site ||
    !site.manifest ||
    typeof site.manifest.findBranch !== "function"
  ) {
    return orderedItems;
  }
  try {
    const branch = site.manifest.findBranch(ancestor);
    if (Array.isArray(branch)) {
      const branchIds = new Set();
      for (let i = 0; i < branch.length; i++) {
        if (branch[i] && branch[i].id) {
          branchIds.add(branch[i].id);
        }
      }
      return orderedItems.filter(
        (item) => item && item.id && branchIds.has(item.id),
      );
    }
  } catch {
    // intentionally ignored
  }
  return orderedItems;
}

// Percent-encode each slug segment (mirrors PHP SiteRouteUtils::encodeSlugPath).
function encodeSlugPath(slug = "") {
  return String(slug)
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

// Absolute page URL prefix when the site has a domain, otherwise the site
// base path; always ends with a slash.
function getSiteExportPageUrlBase(site) {
  const domain =
    site &&
    site.manifest &&
    site.manifest.metadata &&
    site.manifest.metadata.site
      ? site.manifest.metadata.site.domain
      : "";
  if (typeof domain === "string" && /^https?:\/\//i.test(domain)) {
    return domain.replace(/\/+$/, "") + "/";
  }
  return String(getSiteBasePath(site) || "/").replace(/\/+$/, "") + "/";
}

// Markdown body for one page: the save-time sidecar (pages/<id>/index.md,
// written by writePageAlternateFormats) when present, otherwise a
// conversion of the page HTML.
async function getItemMarkdownBody(site, item) {
  if (
    item &&
    typeof item.location === "string" &&
    item.location !== "" &&
    site &&
    site.siteDirectory
  ) {
    const markdownLocation = itemMarkdownLocation(item.location);
    if (markdownLocation.indexOf("..") === -1) {
      try {
        return fs.readFileSync(
          path.join(String(site.siteDirectory), markdownLocation),
          "utf8",
        );
      } catch {
        // intentionally ignored
      }
    }
  }
  const html = await getItemContent(site, item);
  try {
    return turndownService.turndown(String(html || ""));
  } catch {
    return String(html || "");
  }
}

// Whole site as one markdown document, in outline order: site title and
// description, then each page as a "## Title" section with its canonical
// URL. visibleOnly drops unpublished and hidden pages (always on for
// anonymous callers and llms-full.txt). Mirrors PHP
// ExportConverters::buildSiteExportMarkdown.
async function buildSiteExportMarkdown(site, ancestor, visibleOnly = false) {
  let itemsToExport = getSiteExportItems(site, ancestor);
  if (visibleOnly) {
    itemsToExport = filterItemsVisibleToAnonymous(itemsToExport);
  }
  const parts = [`# ${buildSiteExportDocumentTitle(site)}`];
  const description =
    site && site.manifest && site.manifest.description
      ? String(site.manifest.description).replace(/\s+/g, " ").trim()
      : "";
  if (description !== "") {
    parts.push("");
    parts.push(`> ${description}`);
  }
  const pageUrlBase = getSiteExportPageUrlBase(site);
  for (let i = 0; i < itemsToExport.length; i++) {
    const item = itemsToExport[i];
    if (!item) {
      continue;
    }
    parts.push("");
    parts.push(`## ${buildItemExportDocumentTitle(item)}`);
    parts.push("");
    if (item.slug) {
      parts.push(`Source: ${pageUrlBase}${encodeSlugPath(String(item.slug))}`);
      parts.push("");
    }
    parts.push(String(await getItemMarkdownBody(site, item)).trim());
  }
  return parts.join("\n").trim() + "\n";
}

// llms-full.txt cache. buildSiteExportMarkdown reads and converts every
// page, and llms-full.txt is an anonymous URL, so each hit rebuilt the whole
// site. The cached markdown is reused only while the fingerprint matches:
// the site title, description and page URL base, the exported items (whole
// objects), and the mtime and size of each page's HTML and .md sidecar (for
// the page loadNode would read, as getItemContent does). Any edit through
// any route, or on disk, changes the fingerprint. One entry per site and
// variant, bounded.
const SITE_EXPORT_MARKDOWN_CACHE_MAX = 64;
const siteExportMarkdownCache = new Map();
function statSignature(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return stat.mtimeMs + ":" + stat.size;
  } catch {
    return "-";
  }
}
function itemMarkdownLocation(location) {
  return /\.html?$/i.test(location)
    ? location.replace(/\.html?$/i, ".md")
    : location + ".md";
}
function siteExportMarkdownFingerprint(site, ancestor, visibleOnly) {
  let items = getSiteExportItems(site, ancestor);
  if (visibleOnly) {
    items = filterItemsVisibleToAnonymous(items);
  }
  const firstById = new Map();
  const manifestItems =
    site && site.manifest && Array.isArray(site.manifest.items)
      ? site.manifest.items
      : [];
  for (let i = 0; i < manifestItems.length; i++) {
    const entry = manifestItems[i];
    if (entry && entry.id && !firstById.has(entry.id)) {
      firstById.set(entry.id, entry);
    }
  }
  const siteDirectory = String(site.siteDirectory);
  const hash = crypto.createHash("sha1");
  hash.update(
    JSON.stringify([
      buildSiteExportDocumentTitle(site),
      site.manifest ? site.manifest.description : "",
      getSiteExportPageUrlBase(site),
      items,
    ]),
  );
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const sources = [item, item ? firstById.get(item.id) : null];
    for (let j = 0; j < sources.length; j++) {
      const source = sources[j];
      if (source && typeof source.location === "string" && source.location) {
        hash.update(
          "\n" +
            statSignature(path.join(siteDirectory, source.location)) +
            "|" +
            statSignature(
              path.join(siteDirectory, itemMarkdownLocation(source.location)),
            ),
        );
      }
    }
  }
  return hash.digest("hex");
}
// Same result as buildSiteExportMarkdown(site, ancestor, visibleOnly).
async function buildSiteExportMarkdownCached(site, ancestor, visibleOnly) {
  if (!site || !site.siteDirectory) {
    return buildSiteExportMarkdown(site, ancestor, visibleOnly);
  }
  let fingerprint = null;
  try {
    fingerprint = siteExportMarkdownFingerprint(site, ancestor, visibleOnly);
  } catch {
    fingerprint = null;
  }
  if (fingerprint === null) {
    return buildSiteExportMarkdown(site, ancestor, visibleOnly);
  }
  const cacheKey = JSON.stringify([
    String(site.siteDirectory),
    String(ancestor || ""),
    visibleOnly === true,
  ]);
  const cached = siteExportMarkdownCache.get(cacheKey);
  if (cached && cached.fingerprint === fingerprint) {
    return cached.markdown;
  }
  const markdown = await buildSiteExportMarkdown(site, ancestor, visibleOnly);
  siteExportMarkdownCache.delete(cacheKey);
  if (siteExportMarkdownCache.size >= SITE_EXPORT_MARKDOWN_CACHE_MAX) {
    siteExportMarkdownCache.delete(siteExportMarkdownCache.keys().next().value);
  }
  siteExportMarkdownCache.set(cacheKey, { fingerprint, markdown });
  return markdown;
}

// Send a text export inline with validators so agents and proxies can
// revalidate cheaply. isPublic marks anonymous-view responses as shareable;
// responses that may include unpublished pages are private.
function sendCacheableText(req, res, body, mediaType, isPublic = true) {
  const buffer = Buffer.from(String(body || ""));
  const etag =
    '"' + crypto.createHash("sha1").update(buffer).digest("hex") + '"';
  res.setHeader("Content-Type", mediaType);
  res.setHeader("ETag", etag);
  res.setHeader(
    "Cache-Control",
    isPublic ? "public, max-age=300" : "private, no-cache",
  );
  res.setHeader("Vary", "Authorization");
  const ifNoneMatch =
    req && req.headers && req.headers["if-none-match"]
      ? String(req.headers["if-none-match"]).trim()
      : "";
  if (
    ifNoneMatch !== "" &&
    (ifNoneMatch === etag || ifNoneMatch === "W/" + etag)
  ) {
    return res.status(304).send();
  }
  res.setHeader("Content-Length", buffer.length);
  return res.status(200).send(buffer);
}

async function buildSiteExportHtmlContent(site, ancestor, visibleOnly = false) {
  const orderedItems = getOrderedItems(site);
  const sections = [];
  const siteTitle = buildSiteExportDocumentTitle(site);
  sections.push(`<h1>${escapeHtmlValue(siteTitle)}</h1>`);

  let itemsToExport = orderedItems;
  if (
    ancestor &&
    site.manifest &&
    typeof site.manifest.findBranch === "function"
  ) {
    try {
      const branch = site.manifest.findBranch(ancestor);
      if (Array.isArray(branch)) {
        const branchIds = new Set();
        for (let i = 0; i < branch.length; i++) {
          if (branch[i] && branch[i].id) {
            branchIds.add(branch[i].id);
          }
        }
        itemsToExport = orderedItems.filter(
          (item) => item && item.id && branchIds.has(item.id),
        );
      }
    } catch {
      // intentionally ignored
    }
  }

  if (visibleOnly) {
    itemsToExport = filterItemsVisibleToAnonymous(itemsToExport);
  }

  for (let i = 0; i < itemsToExport.length; i++) {
    const item = itemsToExport[i];
    if (!item) {
      continue;
    }
    const itemContent = await getItemContent(site, item);
    // each page's title before its content, as in the document export
    sections.push(
      `<h2>${escapeHtmlValue(buildItemExportDocumentTitle(item))}</h2>`,
    );
    sections.push(`<div data-jos-item-id="${escapeHtmlValue(item.id || "")}">`);
    sections.push(String(itemContent || ""));
    sections.push("</div>");
  }
  return sections.join("\n");
}

/**
 * The CDN base an html export may load its build from: an absolute http(s)
 * URL of a host, optional port and plain path (no credentials, query,
 * fragment, quotes or other markup characters), answered ending in "/".
 * Anything else answers "" (no wrapping). haxcms-php keeps the same rule
 * (ExportConverters::exportMagicCdn).
 * @param {string} raw - the magic query value
 * @returns {string}
 */
const EXPORT_MAGIC_CDN_PATTERN =
  /^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~%/-]*)?$/;
function exportMagicCdn(raw) {
  if (typeof raw !== "string") {
    return "";
  }
  const value = raw.trim();
  if (value.length > 2048 || !EXPORT_MAGIC_CDN_PATTERN.test(value)) {
    return "";
  }
  return value.endsWith("/") ? value : `${value}/`;
}

/**
 * @param {Function} [onPage] awaited after each page with (done, total),
 *   so a site-export job can report "page 12 of 40" (haxtheweb/issues#3460)
 */
async function buildSiteExportHtml(
  site,
  ancestor,
  magic,
  visibleOnly = false,
  onPage = null,
) {
  const orderedItems = getOrderedItems(site);
  const siteTitle = buildSiteExportDocumentTitle(site);

  let itemsToExport = orderedItems;
  if (
    ancestor &&
    site.manifest &&
    typeof site.manifest.findBranch === "function"
  ) {
    try {
      const branch = site.manifest.findBranch(ancestor);
      if (Array.isArray(branch)) {
        const branchIds = new Set();
        for (let i = 0; i < branch.length; i++) {
          if (branch[i] && branch[i].id) {
            branchIds.add(branch[i].id);
          }
        }
        itemsToExport = orderedItems.filter(
          (item) => item && item.id && branchIds.has(item.id),
        );
      }
    } catch {
      // intentionally ignored
    }
  }

  if (visibleOnly) {
    itemsToExport = filterItemsVisibleToAnonymous(itemsToExport);
  }

  if (magic) {
    const content = await buildSiteExportHtmlContent(
      site,
      ancestor,
      visibleOnly,
    );
    const sections = [];
    sections.push("<!DOCTYPE html>");
    sections.push(
      `<html ${getExportLangDirAttributes(getSiteExportLang(site))}>`,
    );
    sections.push("<head>");
    sections.push('<meta charset="utf-8">');
    sections.push(
      `<link rel="preconnect" crossorigin href="${escapeHtmlValue(magic)}">`,
    );
    sections.push(
      `<link rel="preload" href="${escapeHtmlValue(magic)}build.js" as="script" />`,
    );
    sections.push(
      `<link rel="preload" href="${escapeHtmlValue(magic)}wc-registry.json" as="fetch" crossorigin="anonymous" />`,
    );
    sections.push(
      `<link rel="preload" href="${escapeHtmlValue(magic)}build/es6/node_modules/@haxtheweb/dynamic-import-registry/dynamic-import-registry.js" as="script" crossorigin="anonymous" />`,
    );
    sections.push(
      `<link rel="modulepreload" href="${escapeHtmlValue(magic)}build/es6/node_modules/@haxtheweb/dynamic-import-registry/dynamic-import-registry.js" />`,
    );
    sections.push(
      `<link rel="preload" href="${escapeHtmlValue(magic)}build/es6/node_modules/@haxtheweb/wc-autoload/wc-autoload.js" as="script" crossorigin="anonymous" />`,
    );
    sections.push(
      `<link rel="modulepreload" href="${escapeHtmlValue(magic)}build/es6/node_modules/@haxtheweb/wc-autoload/wc-autoload.js" />`,
    );
    sections.push(
      `<link rel="stylesheet" href="${escapeHtmlValue(magic)}build/es6/node_modules/@haxtheweb/haxcms-elements/lib/base.css" />`,
    );
    sections.push(
      '<meta name="viewport" content="width=device-width, minimum-scale=1, initial-scale=1, user-scalable=yes">',
    );
    sections.push("</head>");
    sections.push("<body>");
    sections.push(
      `<haxcms-print-theme${exportItemParentsAttribute(itemsToExport)}>`,
    );
    sections.push(content);
    sections.push("</haxcms-print-theme>");
    sections.push("</body>");
    sections.push(
      `<script>window.__appCDN="${escapeHtmlValue(magic)}";</script>`,
    );
    sections.push(`<script src="${escapeHtmlValue(magic)}build.js"></script>`);
    sections.push("</html>");
    return sections.join("\n");
  }

  const sections = [];
  sections.push("<!doctype html>");
  sections.push(
    `<html ${getExportLangDirAttributes(getSiteExportLang(site))}>`,
  );
  sections.push("<head>");
  sections.push('<meta charset="utf-8" />');
  sections.push(`<title>${escapeHtmlValue(siteTitle)}</title>`);
  sections.push("</head>");
  sections.push("<body>");
  sections.push(
    `<main data-haxcms-export="site" data-title="${escapeHtmlValue(siteTitle)}"${exportItemParentsAttribute(itemsToExport)}>`,
  );
  sections.push(`<h1>${escapeHtmlValue(siteTitle)}</h1>`);
  for (let i = 0; i < itemsToExport.length; i++) {
    const item = itemsToExport[i];
    if (!item) {
      continue;
    }
    const itemTitle = buildItemExportDocumentTitle(item);
    const itemContent = await getItemContent(site, item);
    if (onPage) {
      await onPage(i + 1, itemsToExport.length);
    }
    sections.push(
      `<article data-item-id="${escapeHtmlValue(item.id || "")}" data-item-slug="${escapeHtmlValue(item.slug || "")}">`,
    );
    sections.push(`<h2>${escapeHtmlValue(itemTitle)}</h2>`);
    sections.push(String(itemContent || ""));
    sections.push("</article>");
  }
  sections.push("</main>");
  sections.push("</body>");
  sections.push("</html>");
  return sections.join("\n");
}

function resolveUrlForEpub(attributeValue, basePath) {
  const value = String(attributeValue || "").trim();
  if (value === "") {
    return "";
  }
  if (value.startsWith("http://") || value.startsWith("https://")) {
    return value;
  }
  if (value.startsWith("/")) {
    return value;
  }
  return basePath + value;
}

function normalizeHtmlForDocumentExport(
  html,
  basePath,
  items,
  mode = "epub",
  site = null,
) {
  if (!html) {
    return "";
  }
  const htmlString = String(html);
  const trimmed = htmlString.trim().toLowerCase();
  const isFullDocument =
    trimmed.startsWith("<!doctype") || trimmed.startsWith("<html");
  const doc = isFullDocument
    ? parse(htmlString)
    : parse(`<div id="wrapper">${htmlString}</div>`);

  // Process videos
  const videos = doc.querySelectorAll(
    'video-player,iframe[src*="youtube.com"],iframe[src*="youtube-nocookie.com"],iframe[src*="vimeo.com"],video[src],video source[src],a11y-media-player',
  );
  for (let i = 0; i < videos.length; i++) {
    const el = videos[i];
    let videoUrl = "";
    const source = el.getAttribute("source");
    const src = el.getAttribute("src");

    if (source) {
      videoUrl = resolveUrlForEpub(source, basePath);
    } else if (src) {
      videoUrl = resolveUrlForEpub(src, basePath);
    }

    // PDF and DOCX can't render iframe/embed content; replace with a
    // clickable link so the video reference is preserved instead of an empty
    // box (PDF) or being stripped entirely (DOCX's html-to-docx removes
    // <iframe> tags, which would silently drop the video). Aligns with the
    // PHP ExportConverters pdf/docx branch.
    if (mode === "pdf" || mode === "docx") {
      if (videoUrl) {
        const link = `<p><a href="${escapeHtmlValue(videoUrl)}">[Video] ${escapeHtmlValue(videoUrl)}</a></p>`;
        el.replaceWith(link);
      } else {
        el.remove();
      }
      continue;
    }

    if (videoUrl) {
      let videoId = "";
      try {
        const urlData = new URL(videoUrl);
        if (
          urlData.hostname === "www.youtube.com" ||
          urlData.hostname === "youtube.com" ||
          urlData.hostname === "www.youtube-nocookie.com"
        ) {
          if (urlData.searchParams.get("v")) {
            videoId = urlData.searchParams.get("v");
          } else if (urlData.pathname.startsWith("/embed/")) {
            videoId = urlData.pathname.replace("/embed/", "");
          }
          if (videoId) {
            videoId = `https://www.youtube-nocookie.com/embed/${videoId}`;
          }
        } else if (urlData.hostname === "youtu.be") {
          videoId = `https://www.youtube-nocookie.com/embed/${urlData.pathname.replace("/", "")}`;
        } else {
          videoId = videoUrl;
        }
      } catch {
        videoId = videoUrl;
      }

      if (videoId) {
        // Accessibility: an embedded frame needs a title (WCAG 4.1.2); use
        // the video's own title or caption, else a generic "Video" label.
        const videoTitle =
          el.getAttribute("title") ||
          el.getAttribute("media-title") ||
          el.getAttribute("caption") ||
          el.getAttribute("aria-label") ||
          "Video";
        const embed = `<div class="responsive-iframe-container"><iframe class="responsive-iframe" title="${escapeHtmlValue(videoTitle)}" width="100%" height="100%" frameborder="0" src="${escapeHtmlValue(videoId)}" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe></div>`;
        el.replaceWith(embed);
      } else {
        el.remove();
      }
    } else {
      el.remove();
    }
  }

  // Process images
  const images = doc.querySelectorAll("media-image,img,simple-img");
  for (let i = 0; i < images.length; i++) {
    const el = images[i];
    let imageUrl = "";
    const source = el.getAttribute("source");
    const src = el.getAttribute("src");

    if (source) {
      imageUrl = resolveUrlForEpub(source, basePath);
    } else if (src) {
      imageUrl = resolveUrlForEpub(src, basePath);
    }

    if (imageUrl) {
      const alt = escapeHtmlValue(el.getAttribute("alt") || "");
      const img = `<img src="${escapeHtmlValue(imageUrl)}" alt="${alt}" />`;
      el.replaceWith(img);
    } else {
      el.remove();
    }
  }

  // Tables kept in a .csv file have no rows in the page's HTML: read them
  // from the site's file so the document carries the table
  const csvTables = doc.querySelectorAll(CSV_TABLE_SELECTOR);
  for (let i = 0; i < csvTables.length; i++) {
    csvTables[i].replaceWith(
      csvElementExportHtml(
        csvTables[i],
        (value) => resolveUrlForEpub(value, basePath),
        site ? getSiteBasePath(site) : "/",
        site && site.siteDirectory ? String(site.siteDirectory) : "",
      ),
    );
  }

  // Process tables - strip inline styles
  const tables = doc.querySelectorAll("table,tr,td,th");
  for (let i = 0; i < tables.length; i++) {
    tables[i].removeAttribute("style");
  }

  // Process links — epub mode rewrites internal links to .xhtml chapter files;
  // docx mode leaves links site-relative (per A4)
  if (mode === "epub") {
    const slugSet = new Set();
    for (let i = 0; i < items.length; i++) {
      if (items[i] && items[i].slug) {
        slugSet.add(items[i].slug);
      }
    }

    const links = doc.querySelectorAll("a");
    for (let i = 0; i < links.length; i++) {
      const el = links[i];
      let href = el.getAttribute("href") || "";
      if (!href) {
        el.remove();
        continue;
      }

      try {
        let urlData;
        try {
          urlData = new URL(href, basePath);
        } catch {
          el.remove();
          continue;
        }

        if (href.startsWith("/")) {
          const pathname = urlData.pathname.replace(/^\/+/, "");
          if (slugSet.has(pathname)) {
            href = pathname.replace(/\//g, "-") + ".xhtml";
          } else if (urlData.searchParams && urlData.searchParams.has("q")) {
            href = urlData.searchParams.get("q").replace(/\//g, "-") + ".xhtml";
          }
        } else {
          const pathname = urlData.pathname.replace(/^\/+/, "");
          if (slugSet.has(pathname)) {
            href = pathname.replace(/\//g, "-") + ".xhtml";
          }
        }

        if (href) {
          el.setAttribute("href", href);
        } else {
          el.remove();
        }
      } catch {
        el.remove();
      }
    }
  }

  if (isFullDocument) {
    return doc.toString();
  }
  const wrapper = doc.querySelector("#wrapper");
  return wrapper ? wrapper.innerHTML : htmlString;
}

// Security (SEC-SSRF): epub-gen-memory downloads every <img src> (and the
// cover) with an unguarded node-fetch and also reads file:// URLs. Resolve
// images ourselves first (site file / safeFetch with a byte cap / dropped)
// and hand the generator only file:// URLs to copies in a private temp dir
// that is removed after the build.
function createEpubImageTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-epub-"));
}

function removeEpubImageTempDir(dir) {
  if (!dir) {
    return;
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // intentionally ignored
  }
}

// One image context per EPUB build: shared temp dir and a single per-export
// byte budget across every chapter and the cover.
function createEpubImageContext() {
  return {
    tempDir: createEpubImageTempDir(),
    budget: createExportImageBudget(),
  };
}

async function resolveEpubImages(html, site, imageContext) {
  let resolved = "";
  try {
    resolved = await resolveExportImages(
      html,
      Object.assign(buildExportImageOptions(site, null), {
        output: "file",
        tempDir: imageContext.tempDir,
        budget: imageContext.budget,
        allowSvg: false,
      }),
    );
  } catch {
    resolved = String(html || "").replace(
      /<img(?![a-z0-9_:.-])[^>]*(?:>|$)/gi,
      "",
    );
  }
  // fail-closed final pass with epub-gen-memory's own htmlparser2 build
  return finalizeExportHtml(resolved, {
    consumer: "epub",
    tempDir: imageContext.tempDir,
  });
}

async function resolveEpubCover(cover, site, imageContext) {
  if (!cover) {
    return "";
  }
  return await resolveExportImageToFileUrl(
    cover,
    Object.assign(buildExportImageOptions(site, null), {
      tempDir: imageContext.tempDir,
      budget: imageContext.budget,
      allowSvg: false,
    }),
  );
}

function processHtmlForEpub(html, basePath, items, site = null) {
  return normalizeHtmlForDocumentExport(html, basePath, items, "epub", site);
}

async function buildSiteExportEpubBuffer(
  site,
  basePath = "/",
  ancestor,
  onPage = null,
) {
  const orderedItems = getOrderedItems(site);
  let itemsToExport = orderedItems;

  // Apply ancestor filtering with unpublished parent/child checks
  if (
    ancestor &&
    site.manifest &&
    typeof site.manifest.findBranch === "function"
  ) {
    try {
      const branch = site.manifest.findBranch(ancestor);
      if (Array.isArray(branch)) {
        const branchIds = new Set();
        for (let i = 0; i < branch.length; i++) {
          if (branch[i] && branch[i].id) {
            branchIds.add(branch[i].id);
          }
        }
        itemsToExport = orderedItems.filter((item) => {
          if (!item || !item.id || !branchIds.has(item.id)) {
            return false;
          }
          // Skip unpublished items
          if (item.metadata && item.metadata.published === false) {
            return false;
          }
          // Walk up tree to ensure no parent is unpublished
          if (item.parent) {
            let tmpEl = { ...item };
            while (tmpEl.parent) {
              tmpEl = findItemByIdOrSlug(site, tmpEl.parent);
              if (
                tmpEl &&
                tmpEl.metadata &&
                tmpEl.metadata.published === false
              ) {
                return false;
              }
            }
            if (tmpEl && tmpEl.metadata && tmpEl.metadata.published === false) {
              return false;
            }
          }
          return true;
        });
      }
    } catch {
      // intentionally ignored
    }
  }

  const siteTitle = buildSiteExportDocumentTitle(site);
  const author =
    site &&
    site.manifest &&
    site.manifest.metadata &&
    site.manifest.metadata.author &&
    site.manifest.metadata.author.name
      ? String(site.manifest.metadata.author.name)
      : "HAX The Web";
  const description =
    site && site.manifest && site.manifest.description
      ? String(site.manifest.description)
      : "";
  const cover =
    site &&
    site.manifest &&
    site.manifest.metadata &&
    site.manifest.metadata.site &&
    site.manifest.metadata.site.logo
      ? String(site.manifest.metadata.site.logo)
      : "";

  const imageContext = createEpubImageContext();
  try {
    const content = [];
    for (let i = 0; i < itemsToExport.length; i++) {
      const item = itemsToExport[i];
      if (!item) {
        continue;
      }
      const itemTitle = buildItemExportDocumentTitle(item);
      let itemContent = await getItemContent(site, item);
      if (itemContent) {
        itemContent = processHtmlForEpub(
          itemContent,
          basePath,
          itemsToExport,
          site,
        );
        itemContent = await resolveEpubImages(itemContent, site, imageContext);
      }
      if (onPage) {
        await onPage(i + 1, itemsToExport.length);
      }
      content.push({
        title: itemTitle,
        content: String(itemContent || ""),
        filename:
          (item.slug ? item.slug.replace(/\//g, "-") : item.id) + ".xhtml",
      });
    }

    const options = {
      title: siteTitle,
      author: author,
      publisher: "HAX The Web",
      description: description,
      cover: await resolveEpubCover(cover, site, imageContext),
      tocTitle: "Table of Contents",
      css: EPUB_EXPORT_CSS,
      date:
        site &&
        site.manifest &&
        site.manifest.metadata &&
        site.manifest.metadata.site &&
        site.manifest.metadata.site.updated
          ? new Date(site.manifest.metadata.site.updated * 1000).toISOString()
          : new Date().toISOString(),
      lang: getSiteExportLang(site),
      fetchTimeout: 3000,
      ignoreFailedDownloads: true,
    };

    const epubGenerator =
      EPUB.default && EPUB.default.default
        ? EPUB.default.default
        : EPUB.default || EPUB;
    return await epubGenerator(options, content);
  } finally {
    removeEpubImageTempDir(imageContext.tempDir);
  }
}

async function buildItemExportEpubBuffer(site, item, basePath = "/") {
  const imageContext = createEpubImageContext();
  try {
    const itemTitle = buildItemExportDocumentTitle(item);
    let itemContent = await getItemContent(site, item);
    if (itemContent) {
      itemContent = processHtmlForEpub(
        itemContent,
        basePath,
        getOrderedItems(site),
        site,
      );
      itemContent = await resolveEpubImages(itemContent, site, imageContext);
    }

    const author =
      site &&
      site.manifest &&
      site.manifest.metadata &&
      site.manifest.metadata.author &&
      site.manifest.metadata.author.name
        ? String(site.manifest.metadata.author.name)
        : "HAX The Web";
    const description =
      site && site.manifest && site.manifest.description
        ? String(site.manifest.description)
        : "";
    const cover =
      site &&
      site.manifest &&
      site.manifest.metadata &&
      site.manifest.metadata.site &&
      site.manifest.metadata.site.logo
        ? String(site.manifest.metadata.site.logo)
        : "";

    const content = [
      {
        title: itemTitle,
        content: String(itemContent || ""),
        filename:
          (item.slug ? item.slug.replace(/\//g, "-") : item.id) + ".xhtml",
      },
    ];

    const options = {
      title: itemTitle,
      author: author,
      publisher: "HAX The Web",
      description: description,
      cover: await resolveEpubCover(cover, site, imageContext),
      tocTitle: "Table of Contents",
      css: EPUB_EXPORT_CSS,
      date:
        site &&
        site.manifest &&
        site.manifest.metadata &&
        site.manifest.metadata.site &&
        site.manifest.metadata.site.updated
          ? new Date(site.manifest.metadata.site.updated * 1000).toISOString()
          : new Date().toISOString(),
      lang: getSiteExportLang(site),
      fetchTimeout: 3000,
      ignoreFailedDownloads: true,
    };

    const epubGenerator =
      EPUB.default && EPUB.default.default
        ? EPUB.default.default
        : EPUB.default || EPUB;
    return await epubGenerator(options, content);
  } finally {
    removeEpubImageTempDir(imageContext.tempDir);
  }
}

async function buildItemExportHtml(site, item) {
  const itemTitle = buildItemExportDocumentTitle(item);
  const itemContent = await getItemContent(site, item);
  const sections = [];
  sections.push("<!doctype html>");
  sections.push(
    `<html ${getExportLangDirAttributes(getSiteExportLang(site))}>`,
  );
  sections.push("<head>");
  sections.push('<meta charset="utf-8" />');
  sections.push(`<title>${escapeHtmlValue(itemTitle)}</title>`);
  sections.push("</head>");
  sections.push("<body>");
  sections.push(
    `<article data-haxcms-export="item" data-item-id="${escapeHtmlValue(item && item.id ? item.id : "")}" data-item-slug="${escapeHtmlValue(item && item.slug ? item.slug : "")}">`,
  );
  sections.push(`<h1>${escapeHtmlValue(itemTitle)}</h1>`);
  sections.push(String(itemContent || ""));
  sections.push("</article>");
  sections.push("</body>");
  sections.push("</html>");
  return sections.join("\n");
}

function convertItemHtmlToMarkdown(item, html) {
  const title = buildItemExportDocumentTitle(item);
  const body = String(html || "");
  let markdown = "";
  try {
    markdown = turndownService.turndown(body);
  } catch {
    markdown = body;
  }
  const sections = [];
  sections.push(`# ${title}`);
  sections.push("");
  sections.push(markdown);
  return sections.join("\n").trim();
}

async function buildItemExportRecord(site, item, apiBasePath = "/x/api") {
  const content = await getItemContent(site, item);
  const record = itemToSummary(item, apiBasePath);
  record.content = String(content || "");
  return record;
}

function buildSiteExportDetails(site, apiBasePath = "/x/api", format = "") {
  const systemApiBasePath = getSystemApiBasePath(apiBasePath);
  const normalizedFormat = normalizeFormatValue(format);
  const siteName =
    site &&
    site.manifest &&
    site.manifest.metadata &&
    site.manifest.metadata.site &&
    site.manifest.metadata.site.name
      ? String(site.manifest.metadata.site.name)
      : "";
  const exportDescriptors = {
    markdown: {
      rel: "download",
      mediaType: "text/markdown",
      href: `${apiBasePath}/v1/site/export/md`,
    },
    zip: {
      rel: "download",
      mediaType: "application/zip",
      href: `${systemApiBasePath}/v1/sites/${encodeURIComponent(siteName)}/download`,
      authenticatedEndpoint: `${systemApiBasePath}/v1/sites/${encodeURIComponent(siteName)}/download`,
      method: "POST",
    },
    pdf: {
      rel: "download",
      mediaType: "application/pdf",
      href: `${apiBasePath}/v1/site/export/pdf`,
    },
    docx: {
      rel: "download",
      mediaType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      href: `${apiBasePath}/v1/site/export/docx`,
    },
    epub: {
      rel: "download",
      mediaType: "application/epub+zip",
      href: `${apiBasePath}/v1/site/export/epub`,
    },
    html: {
      rel: "download",
      mediaType: "text/html",
      href: `${apiBasePath}/v1/site/export/html`,
    },
    skeleton: {
      rel: "download",
      mediaType: "application/json",
      href: `${systemApiBasePath}/v1/sites/${encodeURIComponent(siteName)}/download-skeleton`,
      authenticatedEndpoint: `${systemApiBasePath}/v1/sites/${encodeURIComponent(siteName)}/download-skeleton`,
      method: "POST",
    },
  };
  if (
    Object.prototype.hasOwnProperty.call(exportDescriptors, normalizedFormat)
  ) {
    return exportDescriptors[normalizedFormat];
  }
  return null;
}

/**
 * Build a whole-site pdf, docx or epub. What the export route sends and what
 * a site-export job saves (haxtheweb/issues#3460) are the same bytes.
 * @param {Object} site a loaded site
 * @param {string} format pdf, docx or epub
 * @param {{ ancestor?: string, pdfBase?: string, onPage?: Function }} options
 *   pdfBase is the absolute site address relative images resolve against in
 *   the PDF renderer; onPage(done, total) is awaited after each page
 * @returns {Promise<Buffer>}
 */
async function buildSiteExportBinary(site, format, options = {}) {
  const ancestor = options.ancestor || "";
  const onPage = typeof options.onPage === "function" ? options.onPage : null;
  if (format === "epub") {
    return await buildSiteExportEpubBuffer(
      site,
      getSiteBasePath(site),
      ancestor,
      onPage,
    );
  }
  let html = "";
  try {
    html = await buildSiteExportHtml(site, ancestor, "", false, onPage);
  } catch (e) {
    // a stopped job (cancelled, out of time) is not an HTML failure
    if (e && e.name === "JobStopped") {
      throw e;
    }
    const err = new Error(
      `Unable to build site export HTML: ${clientSafeErrorDetail(e)}`,
    );
    err.status = 500;
    throw err;
  }
  if (format === "docx") {
    try {
      html = normalizeHtmlForDocumentExport(
        html,
        getSiteBasePath(site),
        getOrderedItems(site),
        "docx",
        site,
      );
    } catch {
      // intentionally ignored
    }
    return await convertHtmlToDownloadBuffer(
      format,
      html,
      getSiteBasePath(site),
      buildExportImageOptions(site, null),
    );
  }
  // pdf: normalize so media-image/simple-img become <img>, and pass an
  // absolute base URL so relative image srcs resolve in Puppeteer
  const pdfBase = options.pdfBase || getSiteBasePath(site);
  try {
    html = normalizeHtmlForDocumentExport(
      html,
      pdfBase,
      getOrderedItems(site),
      "pdf",
      site,
    );
  } catch {
    // intentionally ignored
  }
  return await convertHtmlToDownloadBuffer(
    format,
    html,
    pdfBase,
    buildExportImageOptions(site, pdfBase),
  );
}

async function siteExport(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest) {
    return res.status(404).json({
      status: 404,
      data: {
        message:
          "Unable to resolve site context for /x/api/v1/site/export/:format",
      },
    });
  }
  const apiBasePath = getApiBasePath(req);
  const format = normalizeFormatValue(
    req && req.params && req.params.format ? req.params.format : "",
  );
  if (SITE_EXPORT_FORMATS.indexOf(format) === -1) {
    return res.status(400).json({
      status: 400,
      data: {
        message: `Unsupported site export format "${format}"`,
        supportedFormats: SITE_EXPORT_FORMATS,
      },
    });
  }
  const ancestor = getQueryValue(req, "filter.ancestor", "");
  const isAnonymousRequest = isAnonymousSiteApiRequest(req);
  // Security: the magic CDN becomes a <script src> in the wrapped document,
  // so anonymous callers can't choose it and it is only ever an absolute
  // http(s) base URL (see exportMagicCdn)
  const magic = isAnonymousRequest
    ? ""
    : exportMagicCdn(getQueryValue(req, "magic", ""));
  if (format === "pdf" || format === "docx" || format === "epub") {
    // Binary whole-site exports render the entire site on every request
    // (500+ page sites are common), so they are reserved for logged-in users.
    // Anonymous agents get the cheap html / markdown exports instead.
    if (isAnonymousRequest) {
      return res.status(401).json({
        status: 401,
        data: {
          message: `Authentication required for ${format} site exports`,
        },
      });
    }
    const pdfBase = buildAbsoluteSiteBaseUrl(req, site);
    // haxtheweb/issues#3460: ?job=true answers with a site-export job at
    // once; the file is made by the site-export job kind (lib/jobKinds.js)
    // and the client polls GET /system/api/v1/jobs/{jobId}. Without it the
    // answer is the file, as before, for the CLI, MCP and older front ends.
    if (String(getQueryValue(req, "job", "")).toLowerCase() === "true") {
      const jobsModule = require("../../lib/jobs.js");
      require("../../lib/jobKinds.js");
      // the signed-in person the site API saw (the same JWT user the jobs
      // routes read), so only they can follow the job
      const auth =
        req && req.haxcmsSiteApiAuth && req.haxcmsSiteApiAuth.authenticated
          ? req.haxcmsSiteApiAuth
          : null;
      const owner =
        auth && auth.userName ? auth.userName : jobsModule.ownerOf(req);
      if (!owner) {
        return res.status(401).json({
          status: 401,
          data: {
            message: `Authentication required for ${format} site exports`,
          },
        });
      }
      try {
        const job = await jobsModule.startJob(
          HAXCMS,
          "site-export",
          {
            siteName: site.name,
            format,
            ancestor: String(ancestor || ""),
            baseUrl: pdfBase,
          },
          owner,
        );
        return res.status(200).json({ status: 200, data: { job } });
      } catch (e) {
        const status = e && e.status ? e.status : 500;
        return res.status(status).json({
          status,
          data: {
            message: clientSafeErrorDetail(e, "Unable to start the export"),
          },
        });
      }
    }
    let outputBuffer = null;
    try {
      outputBuffer = await buildSiteExportBinary(site, format, {
        ancestor,
        pdfBase,
      });
    } catch (e) {
      return res.status(e && e.status ? e.status : 502).json({
        status: e && e.status ? e.status : 502,
        data: {
          message: clientSafeErrorDetail(
            e,
            "Unable to complete export conversion",
          ),
        },
      });
    }
    return sendDownloadResponse(
      res,
      outputBuffer,
      getExportMediaType(format),
      `${getSiteExportFileBaseName(site)}.${format}`,
    );
  }
  if (format === "md") {
    // Whole site as one markdown document for agents (also served as
    // llms-full.txt). Pages are concatenated from their save-time markdown
    // sidecars, so this stays cheap on large sites.
    let markdown = "";
    try {
      markdown = await buildSiteExportMarkdown(
        site,
        ancestor,
        isAnonymousRequest,
      );
    } catch (e) {
      return res.status(500).json({
        status: 500,
        data: {
          message: `Unable to build site export markdown: ${clientSafeErrorDetail(e)}`,
        },
      });
    }
    return sendCacheableText(
      req,
      res,
      markdown,
      "text/markdown; charset=utf-8",
      isAnonymousRequest,
    );
  }
  if (format === "html") {
    try {
      // anonymous callers only ever see pages they could open directly
      const html = await buildSiteExportHtml(
        site,
        ancestor,
        magic,
        isAnonymousRequest,
      );
      // E4: send html export as a file download with Content-Disposition
      // (mirrors PHP sendFileDownload / other binary export formats)
      return sendDownloadResponse(
        res,
        Buffer.from(html),
        "text/html; charset=utf-8",
        `${getSiteExportFileBaseName(site)}.html`,
      );
    } catch (e) {
      return res.status(500).json({
        status: 500,
        data: {
          message: `Unable to build site export HTML: ${clientSafeErrorDetail(e)}`,
        },
      });
    }
  }
  const exportDetails = buildSiteExportDetails(site, apiBasePath, format);
  return sendFormattedResponse(
    req,
    res,
    {
      format,
      supportedFormats: SITE_EXPORT_FORMATS,
      export: exportDetails,
      links: {
        self: `${apiBasePath}/v1/site/export/${format}`,
        site: `${apiBasePath}/v1/site`,
      },
    },
    {
      allowedFormats: ["json"],
      defaultFormat: "json",
    },
  );
}

async function itemExport(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest) {
    return res.status(404).json({
      status: 404,
      data: {
        message:
          "Unable to resolve site context for /x/api/v1/items/:idOrSlug/export/:format",
      },
    });
  }
  const idOrSlug =
    req && req.params && req.params.idOrSlug ? req.params.idOrSlug : "";
  const item = findItemByIdOrSlug(site, idOrSlug);
  if (!item) {
    return res.status(404).json({
      status: 404,
      data: {
        message: `Item not found for idOrSlug "${idOrSlug}"`,
      },
    });
  }
  if (isAnonymousSiteApiRequest(req) && !isItemVisibleToAnonymous(item)) {
    return res.status(404).json({
      status: 404,
      data: {
        message: `Item not found for idOrSlug "${idOrSlug}"`,
      },
    });
  }
  const format = normalizeFormatValue(
    req && req.params && req.params.format ? req.params.format : "",
  );
  if (ITEM_EXPORT_FORMATS.indexOf(format) === -1) {
    return res.status(400).json({
      status: 400,
      data: {
        message: `Unsupported item export format "${format}"`,
        supportedFormats: ITEM_EXPORT_FORMATS,
      },
    });
  }
  const apiBasePath = getApiBasePath(req);
  const fileBaseName = getItemExportFileBaseName(item);

  if (format === "pdf" || format === "docx") {
    // rendered binaries are generated per request; logged-in users only
    if (isAnonymousSiteApiRequest(req)) {
      return res.status(401).json({
        status: 401,
        data: {
          message: `Authentication required for ${format} exports`,
        },
      });
    }
    let html = "";
    try {
      html = await buildItemExportHtml(site, item);
    } catch (e) {
      return res.status(500).json({
        status: 500,
        data: {
          message: `Unable to build item export HTML: ${clientSafeErrorDetail(e)}`,
        },
      });
    }
    // pdf uses an absolute base URL so relative image srcs resolve in Puppeteer;
    // docx keeps the site-relative base (html-to-docx embeds images directly).
    const exportBase =
      format === "pdf"
        ? buildAbsoluteSiteBaseUrl(req, site)
        : getSiteBasePath(site);
    try {
      html = normalizeHtmlForDocumentExport(
        html,
        exportBase,
        getOrderedItems(site),
        format,
        site,
      );
    } catch {
      // intentionally ignored
    }
    let outputBuffer = null;
    try {
      outputBuffer = await convertHtmlToDownloadBuffer(
        format,
        html,
        exportBase,
        buildExportImageOptions(site, format === "pdf" ? exportBase : null),
      );
    } catch (e) {
      return res.status(e && e.status ? e.status : 502).json({
        status: e && e.status ? e.status : 502,
        data: {
          message: clientSafeErrorDetail(
            e,
            "Unable to complete export conversion",
          ),
        },
      });
    }
    return sendDownloadResponse(
      res,
      outputBuffer,
      getExportMediaType(format),
      `${fileBaseName}.${format}`,
    );
  }

  if (format === "html") {
    let html = "";
    try {
      html = await buildItemExportHtml(site, item);
    } catch (e) {
      return res.status(500).json({
        status: 500,
        data: {
          message: `Unable to build item export HTML: ${clientSafeErrorDetail(e)}`,
        },
      });
    }
    return sendDownloadResponse(
      res,
      Buffer.from(html),
      "text/html; charset=utf-8",
      `${fileBaseName}.html`,
    );
  }

  if (format === "md") {
    let html = "";
    try {
      html = await getItemContent(site, item);
    } catch {
      html = "";
    }
    const markdown = convertItemHtmlToMarkdown(item, html);
    return sendDownloadResponse(
      res,
      Buffer.from(markdown),
      "text/markdown; charset=utf-8",
      `${fileBaseName}.md`,
    );
  }

  if (format === "epub") {
    // rendered binaries are generated per request; logged-in users only
    // (same gate as pdf / docx above and the site-level epub export)
    if (isAnonymousSiteApiRequest(req)) {
      return res.status(401).json({
        status: 401,
        data: {
          message: `Authentication required for ${format} exports`,
        },
      });
    }
    let epubBuffer = null;
    try {
      epubBuffer = await buildItemExportEpubBuffer(
        site,
        item,
        getSiteBasePath(site),
      );
    } catch (e) {
      return res.status(e && e.status ? e.status : 502).json({
        status: e && e.status ? e.status : 502,
        data: {
          message: clientSafeErrorDetail(
            e,
            "Unable to complete EPUB export conversion",
          ),
        },
      });
    }
    return sendDownloadResponse(
      res,
      epubBuffer,
      "application/epub+zip",
      `${fileBaseName}.epub`,
    );
  }

  let record;
  try {
    record = await buildItemExportRecord(site, item, apiBasePath);
  } catch (e) {
    return res.status(500).json({
      status: 500,
      data: {
        message: `Unable to build item export record: ${clientSafeErrorDetail(e)}`,
      },
    });
  }
  const serialized = serializePayload(record, format);
  return sendDownloadResponse(
    res,
    Buffer.from(serialized),
    getExportMediaType(format),
    `${fileBaseName}.${format}`,
  );
}

// D43: POST v1/site/export/:format mutation handler. Mirrors PHP
// exportsMutation.php: returns the JSON export descriptor (never the binary
// download). Authenticated-site gating is applied by the route registration
// layer (all POST site routes require authenticated-site).
async function siteExportMutation(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest) {
    return res.status(404).json({
      status: 404,
      data: {
        message:
          "Unable to resolve site context for /x/api/v1/site/export/:format",
      },
    });
  }
  const apiBasePath = getApiBasePath(req);
  const format = normalizeFormatValue(
    req && req.params && req.params.format ? req.params.format : "",
  );
  if (SITE_EXPORT_FORMATS.indexOf(format) === -1) {
    return res.status(400).json({
      status: 400,
      data: {
        message: `Unsupported site export format "${format}"`,
        supportedFormats: SITE_EXPORT_FORMATS,
      },
    });
  }
  const exportDetails = buildSiteExportDetails(site, apiBasePath, format);
  return sendFormattedResponse(
    req,
    res,
    {
      format,
      supportedFormats: SITE_EXPORT_FORMATS,
      export: exportDetails,
      links: {
        self: `${apiBasePath}/v1/site/export/${format}`,
        site: `${apiBasePath}/v1/site`,
      },
    },
    {
      allowedFormats: ["json"],
      defaultFormat: "json",
    },
  );
}

module.exports = {
  getSiteExportLang,
  getExportLangDirAttributes,
  buildSiteExportMarkdown,
  buildSiteExportMarkdownCached,
  sendCacheableText,
  siteExport,
  exportMagicCdn,
  siteExportMutation,
  itemExport,
  ITEM_EXPORT_FORMATS,
  normalizeHtmlForDocumentExport,
  buildSiteExportBinary,
  getSiteExportFileBaseName,
  getExportMediaType,
};
