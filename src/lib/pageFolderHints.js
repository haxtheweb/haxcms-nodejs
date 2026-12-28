"use strict";
/**
 * Preload hints in a page that is not at the site's root folder.
 *
 * Every page is the site shell; its <base> is written by a script (the
 * shell's base script, or the static route script), so a "./" hint is read
 * against two different addresses. The browser's preload scanner fetches it
 * from the raw markup before that script runs, against the page's own
 * folder: /menu/specials asked for /menu/build.js, /menu/wc-registry.json and
 * so on. The parser then reads the same tag after the <base> exists, against
 * the site root. No fixed relative href satisfies both once the site itself
 * sits in a folder (a GitHub Pages project site at /repo/, a multi-site
 * server at /sites/<name>/): "../build.js" is right for the scanner there and
 * points above the site for the parser.
 *
 * Invariant: in the HTML of a page served from a folder below the site root,
 * every preload or modulepreload hint whose href starts "./" and that comes
 * after the script-written <base> is written by one inline script instead
 * (document.write, right where the first of them was), so it is read only
 * after the <base> exists and resolves against the site root at any host
 * prefix. The scanner never sees those hints and fetches nothing wrong.
 * The page's other "./" addresses (build.js, images, links in its content)
 * stay in the markup, so the same page also carries a plain
 * <base href="../"> (one "../" per folder), right after the script that
 * writes the real one. A document uses its first <base>, so with JavaScript
 * the scripted one still decides, at any host prefix; the plain one is what
 * the preload scanner, and a reader that runs no scripts, resolve against.
 * It is relative, so it names the site root wherever the site is mounted.
 * Hints the page shows the scanner from the site root (a root page, or a
 * page with a real <base> tag, as haxcms-php writes) are left as they are,
 * and so is everything that is not such a hint.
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

// a script that writes the page's <base> (the shell's or the route script's)
const SCRIPT_BASE = /document\.write\(\s*["']<base\b/i;
// a preload or modulepreload hint at a "./" address (not data-...-href)
function isPageHint(tag) {
  return (
    /\brel=["'](?:preload|modulepreload)["']/i.test(tag) &&
    /\shref=["']\.\/(?!\.)/i.test(tag)
  );
}

/**
 * The page with <base href="../"> (up) after the script that writes its real
 * <base>, never before it: the first <base> is the one a document uses.
 */
function addPlainBase(html, baseAt, up) {
  const scriptEnd = html.indexOf("</script>", baseAt);
  if (scriptEnd === -1) {
    return html;
  }
  const at = scriptEnd + "</script>".length;
  return html.slice(0, at) + `\n  <base href="${up}" />` + html.slice(at);
}

/**
 * The page's HTML with its "./" preload and modulepreload hints written by
 * script after the <base> ("up" is upToSiteRoot's answer: "" is a page at
 * the site root, which changes nothing).
 */
function rootPageHints(source, up) {
  if (!up || typeof source !== "string") {
    return source;
  }
  const baseAt = source.search(SCRIPT_BASE);
  if (baseAt === -1) {
    return source;
  }
  const html = addPlainBase(source, baseAt, up);
  const hints = [];
  let firstAt = -1;
  const rest = html.slice(baseAt).replace(/<link\b[^>]*>/gi, (tag, offset) => {
    if (!isPageHint(tag)) {
      return tag;
    }
    if (firstAt === -1) {
      firstAt = offset;
    }
    hints.push(tag);
    return "";
  });
  if (hints.length === 0) {
    return html;
  }
  // "<" as \u003c: the written markup can never close this script early
  const write =
    "<script data-haxcms-page-hints>document.write(" +
    JSON.stringify(hints.join("")).replace(/</g, "\\u003c") +
    ");</script>";
  return (
    html.slice(0, baseAt) + rest.slice(0, firstAt) + write + rest.slice(firstAt)
  );
}

module.exports = { upToSiteRoot, rootPageHints };
