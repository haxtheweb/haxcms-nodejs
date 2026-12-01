"use strict";
/**
 * Preload hints in a page that is not at the site's root folder.
 *
 * Every page is the site shell; its <base> is written by a script (the
 * shell's base script, or the static route script), so it only exists once
 * that script has run. The browser's preload scanner fetches a
 * <link rel="preload|modulepreload" href="./..."> from the raw markup before
 * then, against the page's own folder: /menu/specials asked for
 * /menu/build.js, /menu/wc-registry.json and so on, each a 404 or a wrong
 * file, before loading the real ones.
 *
 * Invariant: in the HTML of a page served from a folder below the site root,
 * a preload or modulepreload hint whose href starts "./" points "../" per
 * level up to the site root instead, which is the same address the <base>
 * gives it, from any host prefix. Nothing else in the page changes: scripts,
 * stylesheets and links are read after the <base> exists. haxcms-php writes
 * a real <base> into each page on the server, which the preload scanner
 * reads, so it needs no rewrite.
 */

/**
 * "../" once per folder between a page's address and the site root. The path
 * is the request's path below the site root: "/menu/specials" is one folder
 * down ("../"), "/menu/specials/" two, "/visit" and "/" none ("").
 */
function upToSiteRoot(siteRelativePath) {
  let rest = String(siteRelativePath || "")
    .split("?")[0]
    .split("#")[0];
  rest = rest.replace(/^\/+/, "");
  const depth = (rest.match(/\//g) || []).length;
  return "../".repeat(depth);
}

/**
 * The page's HTML with its "./" preload and modulepreload hints pointed up
 * to the site root ("up" is upToSiteRoot's answer; "" changes nothing).
 */
function rootPageHints(html, up) {
  if (!up || typeof html !== "string") {
    return html;
  }
  return html.replace(/<link\b[^>]*>/gi, (tag) => {
    if (!/\brel=["'](?:preload|modulepreload)["']/i.test(tag)) {
      return tag;
    }
    return tag.replace(/(\s)href=(["'])\.\/(?!\.)/i, "$1href=$2" + up);
  });
}

module.exports = { upToSiteRoot, rootPageHints };
