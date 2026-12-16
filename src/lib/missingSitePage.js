"use strict";

// The page a browser gets for a site address that names no site
// (haxtheweb/issues#3542 A12): /_sites/<missing>/ and any page under it.
// It was a 404 with an empty body; haxcms-php showed the dashboard shell.
// Both backends now answer 404 with this same small page. It is
// self-contained: no scripts, no third-party requests, so it renders the same
// with JavaScript off and never sits on "Loading…". Same markup as haxcms-php
// lib/MissingSitePage.php.
//
// Invariants:
// - the site name comes from the URL and is HTML-escaped before it is shown,
//   and shown at most MAX_NAME_LENGTH characters long;
// - the link back goes to the install's own base path (a path, never a host),
//   and only a path that starts with one "/" and holds no quote, angle
//   bracket, backslash or white space is used; anything else links to "/".

const MAX_NAME_LENGTH = 100;

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeBasePath(basePath) {
  const value = typeof basePath === "string" ? basePath : "";
  if (/^\/(?!\/)[^"'<>\\\s]*$/.test(value)) {
    return value.endsWith("/") ? value : value + "/";
  }
  return "/";
}

function shownName(siteName) {
  let name = typeof siteName === "string" ? siteName : "";
  try {
    name = decodeURIComponent(name);
  } catch {
    // shown as it was sent
  }
  // control characters are never shown
  name = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (name.length > MAX_NAME_LENGTH) {
    name = name.substring(0, MAX_NAME_LENGTH) + "…";
  }
  return name;
}

/**
 * @param {object} options
 * @param {string} options.basePath the install's base path, e.g. "/" or "/hax/"
 * @param {string} options.siteName the site name as it was in the address
 * @returns {string} the HTML page
 */
function renderMissingSitePage(options) {
  const opts = options && typeof options === "object" ? options : {};
  const href = escapeHtml(safeBasePath(opts.basePath));
  const name = shownName(opts.siteName);
  const which =
    name === ""
      ? "There is no site at this address."
      : "There is no site named <strong>" +
        escapeHtml(name) +
        "</strong> here.";
  return (
    "<!DOCTYPE html>\n" +
    '<html lang="en">\n' +
    "<head>\n" +
    '<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<meta name="robots" content="noindex">\n' +
    "<title>Site not found</title>\n" +
    "<style>\n" +
    ":root{color-scheme:light dark}\n" +
    "body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;" +
    "font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;line-height:1.5;" +
    "background:#ffffff;color:#001e44}\n" +
    "main{max-width:36rem;padding:2rem 1.5rem}\n" +
    "h1{font-size:2rem;line-height:1.2;margin:0 0 1rem}\n" +
    "p{font-size:1.125rem;margin:0 0 1.5rem}\n" +
    "a{color:#005fa9;font-weight:700}\n" +
    "a:focus-visible{outline:3px solid currentColor;outline-offset:3px}\n" +
    "@media (prefers-color-scheme:dark){body{background:#001e44;color:#ffffff}a{color:#8fd1ff}}\n" +
    "</style>\n" +
    "</head>\n" +
    "<body>\n" +
    "<main>\n" +
    "<h1>Site not found</h1>\n" +
    "<p>" +
    which +
    " It may have been renamed, archived or deleted.</p>\n" +
    '<p><a href="' +
    href +
    '">Go to your sites</a></p>\n' +
    "</main>\n" +
    "</body>\n" +
    "</html>\n"
  );
}

/**
 * Whether a missing site's address asks for a page (an HTML response) rather
 * than one of its files (an image, a script): no file extension in its last
 * segment, or .html / .htm.
 * @param {string} subPath the address below the site's folder
 */
function isPageAddress(subPath) {
  const value = String(subPath || "").split(/[?#]/)[0];
  const last = value.substring(value.lastIndexOf("/") + 1);
  const dot = last.lastIndexOf(".");
  if (dot <= 0) {
    return true;
  }
  return /^\.html?$/i.test(last.substring(dot));
}

module.exports = {
  renderMissingSitePage,
  isPageAddress,
  MAX_NAME_LENGTH,
};
