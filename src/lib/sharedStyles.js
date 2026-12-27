"use strict";
/**
 * One copy of each stylesheet in a page a static build drew
 * (haxtheweb/issues#3560). Lit SSR writes an element's whole stylesheet into
 * the declarative shadow root of every copy, so a page with 84 of one element
 * carried that sheet 84 times.
 *
 * shareDrawnStyles() keeps the first copy of a repeated sheet where it is and
 * puts a small placeholder where each later copy was:
 *
 *   first:  <haxcms-ssr-style hidden n="0"><style>…</style></haxcms-ssr-style>
 *   later:  <haxcms-ssr-style hidden n="0"><noscript><link rel="stylesheet"
 *             href="…/<hash>.css"></noscript></haxcms-ssr-style>
 *
 * - With JavaScript, a script in the head defines haxcms-ssr-style before the
 *   body is read. The parser runs a later copy's connectedCallback as it
 *   meets the tag, which puts a clone of the first copy's <style> in its
 *   place: same place in the cascade, same shadow root as before sharing, no
 *   request, and no frame without the styles.
 * - Without JavaScript the <noscript> is read, and every later copy links the
 *   same file, which the browser fetches once.
 *
 * Invariants:
 * - only a plain <style> (no attributes) that starts or ends its shadow root
 *   is shared: there it can't sit inside an svg, a table or anything else
 *   that treats a style and another element differently
 * - a sheet inside a <template> that is not a shadow root is never touched:
 *   it isn't part of the page until a script uses it
 * - a sheet whose addresses depend on where it is (a relative url(), an
 *   @import) stays inline: in a file they would point somewhere else
 * - everything outside those <style> elements comes back byte for byte
 */

const { createHash } = require("crypto");

const SHARED_STYLE_TAG = "haxcms-ssr-style";
const SHARED_STYLE_DIR = "files/haxcms-managed/ssr";
// under this a placeholder saves too little to be worth it
const MIN_SHARED_STYLE = 1024;
const SHADOW_ROOT_MODE = /\sshadowrootmode=["']?open["'\s>]/i;
// read as text by the HTML parser, up to their own closing tag
const RAW_TEXT = new Set([
  "script",
  "style",
  "noscript",
  "textarea",
  "iframe",
  "title",
]);

const SHARED_STYLE_SCRIPT =
  "<script data-haxcms-ssr-style>(function(){" +
  'if(customElements.get("' +
  SHARED_STYLE_TAG +
  '")){return}var first={};customElements.define("' +
  SHARED_STYLE_TAG +
  '",class extends HTMLElement{connectedCallback(){' +
  'var n=this.getAttribute("n");var f=first[n];if(!f){first[n]=this;return}' +
  'var s=f!==this&&f.querySelector("style");' +
  "if(s){this.replaceWith(s.cloneNode(true))}}})})()</script>";

// the ">" that ends the tag opened at `at`, past quoted attribute values
function tagEnd(html, at) {
  let quote = "";
  for (let i = at; i < html.length; i++) {
    const ch = html[i];
    if (quote !== "") {
      if (ch === quote) {
        quote = "";
      }
    } else if (ch === ">") {
      return i;
    } else if ((ch === '"' || ch === "'") && html[i - 1] === "=") {
      quote = ch;
    }
  }
  return -1;
}

/**
 * Every <style> that may be shared, in document order: { start, end, css }
 * where start..end is the whole element.
 * @param {string} html
 * @returns {Array<{start:number,end:number,css:string}>}
 */
function shareableStyles(html) {
  const lower = html.toLowerCase();
  const found = [];
  // the templates open at this point: root (a shadow root, and so is every
  // one around it), lead (nothing but styles so far), run (the styles since
  // anything else)
  const open = [];
  const top = () => open[open.length - 1];
  const other = () => {
    if (open.length > 0) {
      top().lead = false;
      top().run = [];
    }
  };
  let at = 0;
  while (at < html.length) {
    const next = lower.indexOf("<", at);
    if (next === -1) {
      break;
    }
    if (open.length > 0 && html.substring(at, next).trim() !== "") {
      other();
    }
    if (lower.startsWith("<!--", next)) {
      const close = lower.indexOf("-->", next + 4);
      if (close === -1) {
        break;
      }
      at = close + 3;
      continue;
    }
    const named = /^<(\/?)([a-z][a-z0-9-]*)/.exec(
      lower.substring(next, next + 80),
    );
    if (!named) {
      other();
      at = next + 1;
      continue;
    }
    const gt = tagEnd(html, next);
    if (gt === -1) {
      break;
    }
    const closing = named[1] === "/";
    const name = named[2];
    if (name === "template") {
      if (closing) {
        const frame = open.pop();
        if (frame && frame.root) {
          found.push(...frame.run);
        }
      } else {
        other();
        open.push({
          root:
            SHADOW_ROOT_MODE.test(html.substring(next, gt + 1)) &&
            (open.length === 0 || top().root),
          lead: true,
          run: [],
        });
      }
      at = gt + 1;
      continue;
    }
    if (!closing && RAW_TEXT.has(name)) {
      const close = lower.indexOf("</" + name, gt + 1);
      const closeEnd = close === -1 ? -1 : lower.indexOf(">", close);
      if (closeEnd === -1) {
        break;
      }
      if (name === "style" && open.length > 0) {
        if (gt - next === "<style".length) {
          const style = {
            start: next,
            end: closeEnd + 1,
            css: html.substring(gt + 1, close),
          };
          if (top().lead && top().root) {
            found.push(style);
          } else {
            top().run.push(style);
          }
        }
      } else {
        other();
      }
      at = closeEnd + 1;
      continue;
    }
    other();
    at = gt + 1;
  }
  return found.sort((a, b) => a.start - b.start);
}

/**
 * Whether a sheet means the same in a file of its own: no @import, and every
 * url() is absolute, from the host's root, or data
 * @param {string} css
 */
function worksAsFile(css) {
  if (/@import/i.test(css)) {
    return false;
  }
  const lower = css.toLowerCase();
  let at = lower.indexOf("url(");
  while (at !== -1) {
    const address = lower
      .substring(at + 4, at + 200)
      .trimStart()
      .replace(/^["']/, "")
      .trimStart();
    if (!/^(?:https?:|data:|\/)/.test(address)) {
      return false;
    }
    at = lower.indexOf("url(", at + 4);
  }
  return true;
}

/**
 * The page with each repeated stylesheet written once.
 * @param {string} html
 * @param {string} base what goes before files/… in the links, escaped for an
 *   attribute
 * @returns {{html: string, files: Array<{path: string, html: string}>,
 *   links: string[]}} files: the stylesheets the page links when JavaScript
 *   is off; links: their addresses
 */
function shareDrawnStyles(html, base = "") {
  const none = { html, files: [], links: [] };
  if (typeof html !== "string") {
    return none;
  }
  const sheets = new Map();
  const styles = shareableStyles(html).filter(
    (style) => style.css.length >= MIN_SHARED_STYLE,
  );
  for (const style of styles) {
    sheets.set(style.css, (sheets.get(style.css) || 0) + 1);
  }
  const shared = new Map();
  for (const [css, copies] of sheets) {
    if (copies > 1 && worksAsFile(css)) {
      const hash = createHash("sha256").update(css).digest("hex");
      shared.set(css, {
        n: shared.size,
        path: SHARED_STYLE_DIR + "/" + hash.substring(0, 16) + ".css",
        written: false,
      });
    }
  }
  if (shared.size === 0) {
    return none;
  }
  let out = "";
  let at = 0;
  for (const style of styles) {
    const sheet = shared.get(style.css);
    if (!sheet) {
      continue;
    }
    out +=
      html.substring(at, style.start) +
      "<" +
      SHARED_STYLE_TAG +
      ' hidden n="' +
      sheet.n +
      '">' +
      (sheet.written
        ? '<noscript><link rel="stylesheet" href="' +
          base +
          sheet.path +
          '"></noscript>'
        : html.substring(style.start, style.end)) +
      "</" +
      SHARED_STYLE_TAG +
      ">";
    sheet.written = true;
    at = style.end;
  }
  const list = Array.from(shared, ([css, sheet]) => ({
    path: sheet.path,
    html: css,
  }));
  return {
    html: out + html.substring(at),
    files: list,
    links: list.map((file) => base + file.path),
  };
}

module.exports = {
  SHARED_STYLE_DIR,
  SHARED_STYLE_SCRIPT,
  SHARED_STYLE_TAG,
  shareDrawnStyles,
};
