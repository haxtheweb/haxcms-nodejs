/**
 * haxtheweb/issues#3468: cross-document view transitions between HAX
 * documents (the workbench, a site, another site).
 *
 * The markup lives in viewTransitions.html, kept byte-identical with
 * haxcms-php system/backend/php/lib/viewTransitions.html. getSiteMetadata
 * writes it into the managed head of every site shell (served pages, the
 * static build, ghpages.html), so existing sites get it without a change to
 * their own files; the dashboard shell (public/index.html) carries the same
 * markup inline.
 *
 * Invariants:
 * - The script is inline and classic: pagereveal fires before any module
 *   runs, so a module could never name the elements of its own page.
 * - It holds no value from a site or a request. It is the same bytes on
 *   every page, and the nonce CSP stamps it like the shell's other inline
 *   scripts.
 * - Motion is off under prefers-reduced-motion: the opt-in sits inside that
 *   media query.
 */
const fs = require("fs");
const path = require("path");

let markup = null;
function viewTransitionsMarkup() {
  if (markup === null) {
    markup = fs
      .readFileSync(path.join(__dirname, "viewTransitions.html"), "utf8")
      .replace(/\n+$/, "");
  }
  return markup;
}

module.exports = { viewTransitionsMarkup };
