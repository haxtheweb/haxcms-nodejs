"use strict";

// The dashboard page (public/index.html) is a static file whose <app-hax>
// says it is served from the web root: base-path="/". When HAXcms is mounted
// under a path (HAXCMS.basePath is not "/"), the site list it receives has
// links that start with that path, so the dashboard has to be told the same
// path or its router cannot match them and reports a missing page.
// haxcms-php prints HAXCMS->basePath into the same attribute (index.php).
//
// Security: the value goes into an HTML attribute, so it is escaped here.

const ROOT_MARKER = '<app-hax base-path="/"';

function normalizeBasePath(basePath) {
  let value = typeof basePath === "string" ? basePath.trim() : "";
  if (value === "") {
    return "/";
  }
  if (value.charAt(0) !== "/") {
    value = "/" + value;
  }
  if (value.charAt(value.length - 1) !== "/") {
    value += "/";
  }
  return value;
}

function escapeAttribute(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Give the dashboard page the base path HAXcms is served from.
 * At the web root ("/") the page is returned unchanged.
 */
function stampDashboardBasePath(indexFile, basePath) {
  const output = String(indexFile || "");
  const normalized = normalizeBasePath(basePath);
  if (normalized === "/") {
    return output;
  }
  return output
    .split(ROOT_MARKER)
    .join('<app-hax base-path="' + escapeAttribute(normalized) + '"');
}

// The static page works out its <base> from the address bar, so a mistyped
// deeper path (e.g. /sites/<name>/ instead of /_sites/<name>/) made every
// relative script resolve under that path, and the page never got past
// "Loading...". The server knows where HAXcms is served from, so it writes a
// fixed <base> instead, like haxcms-php's index.php does.
const BASE_SCRIPT_PATTERN =
  /<script type="text\/javascript">\s*document\.write\("<base href='"[^<]*?<\/script>/;

/**
 * Replace the page's address-bar <base> script with the base path HAXcms is
 * served from. A page without that script is returned unchanged.
 */
function stampDashboardBaseHref(indexFile, basePath) {
  const output = String(indexFile || "");
  const normalized = normalizeBasePath(basePath);
  return output.replace(
    BASE_SCRIPT_PATTERN,
    () => '<base href="' + escapeAttribute(normalized) + '" />',
  );
}

module.exports = {
  stampDashboardBasePath,
  stampDashboardBaseHref,
  ROOT_MARKER,
};
