"use strict";

// The addresses an imported page had where it came from (haxtheweb/issues#3580),
// as importers put them on a page's `oldAddresses`: paths from the root of the
// old website, percent-decoded, the one visitors used most first. createSite
// makes redirects of them; what can be one is decided there
// (siteRedirects.imported), so a path that can't be is harmless here.
// Kept the same in haxcms-php (imports/importUtils.php).

const hostOf = (url) => url.host.toLowerCase().replace(/^www\./, "");

function decoded(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    // not valid percent-encoding
    return path;
  }
}

/** Without its outer slashes; a loop, as /\/+$/ is slow on a long run of them. */
function trimmed(path) {
  let start = 0;
  let end = path.length;
  while (start < end && path[start] === "/") {
    start++;
  }
  while (end > start && path[end - 1] === "/") {
    end--;
  }
  return path.slice(start, end);
}

/**
 * A page's web address as a path from the root of its website.
 * @param {string} address
 * @param {string} root the website's own address
 * @returns {string} "" for the home page and for another website
 */
function pathOnSite(address, root) {
  let url;
  let base;
  try {
    base = new URL(root);
    url = new URL(address, base);
  } catch {
    return "";
  }
  if (hostOf(url) !== hostOf(base)) {
    return "";
  }
  const path = trimmed(decoded(url.pathname));
  const folder = trimmed(decoded(base.pathname));
  if (path === folder) {
    return "";
  }
  return folder !== "" && path.startsWith(`${folder}/`)
    ? trimmed(path.slice(folder.length))
    : path;
}

/**
 * Where a site builder publishes the page it makes of a file.
 * @param {string} file guide/intro.md, or the link to it
 * @param {boolean} clean whether guide/intro comes before guide/intro.html
 * @returns {string[]}
 */
function builtPageAddresses(file, clean = false) {
  if (typeof file !== "string" || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(file)) {
    return [];
  }
  const path = file
    .split("#")[0]
    .split("?")[0]
    .replace(/^(?:\.?\/)+/, "");
  const page = path.replace(/\.(?:md|qmd|rmd|ipynb|html?)$/i, "");
  if (
    path === "" ||
    path.endsWith("/") ||
    /(?:^|\/)(?:index|readme)$/i.test(page)
  ) {
    // the page a folder shows
    return [trimmed(page.replace(/(?:^|\/)(?:index|readme)$/i, ""))];
  }
  return clean ? [page, `${page}.html`] : [`${page}.html`, page];
}

/** Put a page's old addresses on it; a page without any gets nothing. */
function keepOldAddresses(item, addresses) {
  const list = [
    ...new Set(addresses.filter((a) => typeof a === "string" && a !== "")),
  ];
  if (list.length > 0) {
    item.oldAddresses = list;
  }
  return item;
}

module.exports = { pathOnSite, builtPageAddresses, keepOldAddresses };
