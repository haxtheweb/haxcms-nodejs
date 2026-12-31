// Static page renderer: the HTML a static host serves for a site.
//
// The live page route renders every request with the site's metadata (title,
// description, canonical, social cards, JSON-LD) and the page's content in
// the shell. A static host has no server, so a site published to Surge,
// GitHub Pages, Netlify, Vercel or from haxcms-browser shipped the bare
// ghpages.html shell instead: no description, the title "HAXcms", no text for
// anything that reads the page without running JavaScript (search and AI
// crawlers, agents), and deep links that only work through 404.html's
// JavaScript redirect.
//
// renderStaticPages() produces the same output the live route gives, for the
// home page (index.html) and for every published page (<slug>/index.html),
// so each URL is a real file with its own metadata and text
// (haxtheweb/issues#3327). It only returns { path, html } entries: callers
// (the HAX CLI static publish, haxcms-browser's packer) decide where they go.
//
// Invariants:
// - nothing is written and the site is never changed
// - only pages an anonymous visitor may see are rendered (published, not
//   theme-region content); private sites render nothing
// - a page whose path would land on a file or folder the site already has
//   (files/, pages/, assets/, ...) or that is not a plain relative path is
//   skipped, so publishing never replaces site files
// - page content goes through the same helpers as the live route
//   (replaceSiteBuilderContent), and the page title is escaped
// - the shell's own scripts are kept; a page in a folder adds one script
//   that sets the site's base before the shell's base script runs, so the
//   page finds the site's files at any depth and on any host
// - every address the output links is a file in the output: each rendered
//   page's alternate formats (<slug>.md, .json, ...) are copied from the
//   page's own sidecar files, the way the live route answers them, and
//   llms.txt is the static-host copy (no x/api routes)
// - <slug>.html is the rendered page itself, never the raw content the live
//   route answers at that address: static hosts (GitHub Pages, Vercel with
//   clean URLs) answer /<slug> with <slug>.html, so the page's own address
//   serves the page with a 200 instead of a redirect to /<slug>/. Static
//   pages link no text/html alternate for the same reason.
// - STATIC_HOST_LIVE_ONLY names the live-server files a static host must not
//   ship as they are; callers take those out of what they publish before
//   writing these entries, which include a static replacement where there
//   is one (llms.txt)
// - every rendered page declares the public WebMCP tools as plain forms
//   (toolname/tooldescription, the declarative WebMCP API): search_site, and
//   remix_site when the site's license allows derivatives and its address is
//   known. Nothing runs; they work without JavaScript and are what an agent
//   or scanner reading the HTML finds. The front end removes them when it
//   boots and registers the same tools itself (HAXCMSWebMCP.js).
// - the same public tools are registered from a script the site serves
//   itself (haxcms-webmcp.js, from shared/, with the site's remix terms),
//   which every page loads with defer: agents get them before the front end
//   loads, and a reader that only follows the site's own scripts finds them
//   (the front end comes from a CDN). It withdraws when the front end takes
//   over, so a tool name is only ever registered once. A site's own file of
//   that name is never replaced, and then no page loads it.
// - with a known address the static copy of .well-known/ard.json (the
//   agent discovery catalog, getArdCatalog without the x/api entry) is
//   returned too
// - a drawn theme whose site-active-title drew the page's h1 in the theme's
//   own shadow root gets a text copy of it as light DOM, in a slot no theme
//   has (lightPageTitle): a reader that skips shadow roots finds the h1,
//   while browsers render nothing new and assistive technology meets one h1.
//   It is written first in the theme (the first heading in the page's
//   order) and a script moves it after the content as the browser reads the
//   page (PAGE_TITLE_PLACE_SCRIPT)
// - the files a static copy ships are its readable data, and openapi.json
//   says how to read them (getStaticOpenApi: site.json, each page's
//   markdown, llms.txt, llms-full.txt, the search index; GET only, no
//   routes; haxtheweb/issues#3550). The static .well-known/api-catalog and ard.json point at it,
//   llms.txt lists it and every page links it (rel="service-desc"). A site's
//   own openapi.json is never replaced, and then nothing points at one.
// - plugin front ends (plugins/staticPlugins.js, haxtheweb/issues#3513): the
//   staticCapable plugins a published page uses get their frontend/dist text
//   files under files/haxcms-managed/plugins/<id>/ and a registry.json
//   beside them that every page names with <meta name="hax-plugin-registry">;
//   a block of an active plugin that needs a server becomes a notice saying
//   so (linking the live page when options.liveUrl is given)
// - the MCP servers a site lists for agents (metadata.site.mcp, an opt in;
//   siteDiscovery.js) get their server cards in .well-known/mcp/, never over
//   a card the site placed itself; ard.json and llms.txt list them
// - a drawn page carries each repeated element's stylesheet once
//   (sharedStyles.js, haxtheweb/issues#3560). The files later copies link
//   when JavaScript is off go to files/haxcms-managed/ssr/<hash>.css, linked
//   from the site's address when it is known, otherwise from the page's own
//   folder
// - a drawn page stays under a size cap (options.maxPageBytes, 768 KiB by
//   default; capDrawnWeight), counted after its styles are shared. Over the
//   cap, the copies of an element after the first few
//   are written without their declarative shadow root (the element draws
//   itself when its code loads, as it did before pages were drawn), then
//   the largest remaining ones, until the page fits. The theme's own shadow
//   root, light DOM and every word of the page's text stay.
// - an address a page used to have, or one set by hand, is a small page that
//   sends the visitor on (redirectFiles, haxtheweb/issues#3580), only where
//   the output and the site have no file, and never for a page that is not in
//   the output. The published list of redirects leaves those out too, so it
//   never names a page a visitor can't see. Hosts that read a _redirects
//   file (Netlify) answer with a real redirect
// - the search page the search form opens (x/displays/search) is published
//   as a page too, so it answers 200 on a static host
// - the home page says where the site lives (<meta name="haxcms-base-path">,
//   haxtheweb/issues#3427): the address's path when it is known, otherwise
//   "./", the folder it was loaded from, so a static export works at a
//   domain root or any number of folders down without a request to find
//   out; with a known address 404.html carries the same path
// - a drawn page has the region records it shows (haxtheweb/issues#3408)
//   stamped into every <site-region> of the drawn theme, as the light DOM
//   the front end would insert, so they are in the HTML at first paint
// - a caller can draw the site's theme into each page (options.renderShell,
//   haxtheweb/issues#3431): the theme element goes inside
//   haxcms-site-builder with the shadow root the caller rendered and the
//   page content as its light DOM, marked data-haxcms-ssr so the front end
//   adopts it instead of replacing it. The page then shows without
//   JavaScript, so it has no loading screen, and it carries the
//   page-level sheet the caller gives (options.shellStyles: the design
//   system's tokens the browser would put on the document from JavaScript),
//   once, in a <style> nothing in it can close, and a head script that
//   keeps the elements drawn inside the theme from starting before the theme
//   replaces them (DEFER_NESTED_SCRIPT). With the theme's
//   breakpoints (renderShell's responsive), a small script first in the
//   theme sets the size and menu state the theme's code will, before the
//   first paint, and removes itself. Only a theme name that
//   is a custom element name and an open declarative shadow root are
//   written, and on a site that picks another design system than DDD (a
//   sheet the browser applies) only when the renderer answers which system
//   it drew on (its styles come in shellStyles);
//   anything else (or a renderer that fails) leaves the page as it would be
//   without one. Nothing here depends on Lit: the caller brings the renderer

const fs = require("fs-extra");
const path = require("path");
const {
  replaceManagedHeadMarkup,
  replaceSiteBuilderContent,
} = require("./indexMarkup.js");
const { trimLeadingSlashes, trimTrailingSlashes } = require("./linearText.js");
const { resolveContainedPath } = require("./pathConfinement.js");
const { homePageItem } = require("./outlineUpkeep.js");
const { upToSiteRoot, rootPageHints } = require("./pageFolderHints.js");
const { getLicense } = require("./licenses.js");
const {
  regionsForPage,
  stampRegions,
  siteRegionRecords,
} = require("./regions.js");
const lineage = require("./lineage.js");
const pluginRender = require("./plugins/pluginRender.js");
const staticPlugins = require("./plugins/staticPlugins.js");
const { SHARED_STYLE_SCRIPT, shareDrawnStyles } = require("./sharedStyles.js");
const siteRedirects = require("./siteRedirects.js");

const STATIC_TEMPLATE = "ghpages.html";
const MAX_SLUG_LENGTH = 1024;
// the formats getPageAlternateLinkTags links from a page's head that a
// static publish copies; html is left out (<slug>.html is the page itself)
const PAGE_VARIANT_FORMATS = ["md", "json", "yaml", "xml"];
// the raw-content text/html alternate getPageAlternateLinkTags writes
const HTML_ALTERNATE_LINK =
  /[ \t]*<link rel="alternate" type="text\/html" href="[^"]*" \/>\n?/g;
// Files the live server answers that describe routes a static host does not
// have: llms.txt links x/api/v1/site/export/html (renderStaticPages returns
// a static llms.txt), and .well-known/api-catalog advertises the x/api
// OpenAPI documents (a static host has no API, so it ships none).
// .well-known/ard.json lists the x/api OpenAPI document too. renderStaticPages
// returns static copies of both that describe the files instead.
const STATIC_HOST_LIVE_ONLY = Object.freeze([
  "llms.txt",
  ".well-known/api-catalog",
  ".well-known/ard.json",
]);
// the site's public WebMCP tools as a script served from the site itself
// (shared/haxcms-webmcp.js with the site's remix terms filled in)
const WEBMCP_FILE = "haxcms-webmcp.js";
const WEBMCP_SOURCE = path.join(__dirname, "shared", WEBMCP_FILE);
const WEBMCP_CONFIG = "/* haxcms-webmcp-config */ {}";
// the static copy's description of its readable files
const OPENAPI_FILE = "openapi.json";
// where site-region reads the site's region records on a static host
const REGION_INDEX_FILE = "_config/entities/regions.json";
// the site's redirects as published, and the rules Netlify reads
const REDIRECTS_FILE = "_config/settings/redirects.json";
const HOST_REDIRECTS_FILE = "_redirects";
// a drawn page's size cap, and the least a caller may set it to
const MAX_PAGE_BYTES = 768 * 1024;
const MIN_PAGE_BYTES = 64 * 1024;
// how many copies of one element keep their drawn shadow root, tried in
// turn until the page fits
const DRAWN_COPIES = Object.freeze([16, 8, 4, 2, 1]);
// the front end's search route; the search_site form opens it
const SEARCH_ROUTE = "x/displays/search";
// where remix_site opens a copy of the site: HAXcms in the browser, which
// imports a published HAX site from its address (haxcms-browser ?remix=)
const REMIX_APP = "https://browser.hax.cloud/";
// licenses that keep others from making a derivative; any other license on
// HAX's list allows a remix (the same rule as HAXCMSWebMCP.js remixTerms)
const NO_DERIVATIVES = Object.freeze([
  "by-nd",
  "by-nc-nd",
  "all-rights-reserved",
]);

// a theme name the shell can write as a tag: a custom element name, the
// form haxcms-site-builder creates (lowercase, a hyphen, no markup)
const THEME_TAG = /^[a-z][a-z0-9._]*-[a-z0-9._-]*$/;
// what renderShell answers: an open declarative shadow root, whole
const SHADOW_ROOT_MODE = /\sshadowrootmode=["']?open["'\s>]/i;
// the shell template's placeholder look for a theme whose code has not loaded
// (padding, a grey background); a theme the server drew is already styled
const UNDEFINED_THEME_SELECTOR = /\.haxcms-theme-element:not\(:defined\)/g;
// the loading screen's id
const LOADING_ID = /\sid=["']loading["']/i;

function escapeHtml(value = "") {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * The site's theme for a drawn shell: { element, attributes } where
 * attributes are the ones the page writes on the theme element (the
 * renderer draws it with the same ones), or null when the theme name can't
 * be written as a tag.
 */
function shellTheme(manifest, item) {
  const theme =
    manifest && manifest.metadata && manifest.metadata.theme
      ? manifest.metadata.theme
      : null;
  const element =
    theme && typeof theme.element === "string"
      ? theme.element.trim().toLowerCase()
      : "";
  if (!THEME_TAG.test(element)) {
    return null;
  }
  const designSystem =
    typeof theme.designSystem === "string"
      ? theme.designSystem.trim().toLowerCase()
      : "";
  const attributes = {
    class: "haxcms-theme-element",
    "data-haxcms-ssr": String(item.id),
    "theme-ready": "",
  };
  const palette =
    theme.variables && theme.variables.palette !== undefined
      ? String(theme.variables.palette).trim()
      : "";
  if (/^\d{1,2}$/.test(palette)) {
    attributes["data-palette"] = palette;
  }
  // a site on another design system than DDD gets its look from a sheet the
  // browser applies (haxcms-site-builder); the renderer has to say it drew
  // the page with that in mind (see drawShell)
  return {
    element,
    attributes,
    designSystem: designSystem === "ddd" ? "" : designSystem,
  };
}

/**
 * Drawn page content from a renderer (renderShell's content): markup with
 * the page's custom elements drawn as declarative shadow roots. null when
 * there is none, or when it would end the theme element or the page early.
 * @param {*} content
 * @returns {string|null}
 */
function drawnContent(content) {
  if (typeof content !== "string" || content.trim() === "") {
    return null;
  }
  if (
    /<\/?(?:html|head|body)[\s>]/i.test(content) ||
    /<script[\s>]/i.test(content)
  ) {
    return null;
  }
  return content;
}

/**
 * Drawn markup a site keeps above its theme (options.siteChrome: the HAX
 * network bar, drawn by the renderer), or "" when there is none or it could
 * end the page early.
 * @param {*} chrome
 * @returns {string}
 */
function drawnChrome(chrome) {
  if (typeof chrome !== "string" || chrome.trim() === "") {
    return "";
  }
  if (
    /<\/?(?:html|head|body)[\s>]/i.test(chrome) ||
    /<script[\s>]/i.test(chrome)
  ) {
    return "";
  }
  return chrome;
}

// marks the drawn markup above the theme as read (data-haxcms-read) once
// all of it is: a browser can paint while it is still reading it, and the
// page styles keep it hidden until then, so nothing in it moves on screen
const CHROME_READ_SCRIPT =
  "<script data-haxcms-ssr-chrome>(function(s){var p=s.previousElementSibling;s.remove();" +
  'if(p){p.setAttribute("data-haxcms-read","")}})(document.currentScript)</script>';

/** markup put first in <body>, before the site builder */
function atBodyStart(html, markup) {
  const open = /<body(?:\s[^>]*)?>/i.exec(html);
  if (!open) {
    return html;
  }
  const at = open.index + open[0].length;
  return html.substring(0, at) + markup + html.substring(at);
}

function attributeMarkup(attributes) {
  return Object.keys(attributes)
    .map((name) =>
      attributes[name] === ""
        ? " " + name
        : " " + name + '="' + escapeHtml(attributes[name]) + '"',
    )
    .join("");
}

// what a theme may reflect onto its drawn host: a plain name, not an event
// handler, nothing the page writes or the sizing script sets itself
const REFLECTED_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const NOT_REFLECTED = new Set([
  "class",
  "style",
  "id",
  "slot",
  "part",
  "theme-ready",
  "data-palette",
  "defer-hydration",
  "responsive-size",
  "responsive-width",
  "menu-open",
]);
const MAX_REFLECTED = 16;

/**
 * The attributes the renderer says the theme reflected onto itself while
 * it was drawn (renderShell's reflected: landing, header-layout and the
 * like, which the theme's :host() styles lay out by), so the drawn host
 * matches its shadow root (haxtheweb/issues#3431). Only plain names and
 * string values up to 200 characters; never an event handler (on*), a
 * data-haxcms-* attribute, one in NOT_REFLECTED or one already written.
 * @param {Object} reflected name -> value
 * @param {Object} written the attributes the page already writes
 * @returns {Object}
 */
function reflectedAttributes(reflected, written) {
  const out = {};
  if (!reflected || typeof reflected !== "object" || Array.isArray(reflected)) {
    return out;
  }
  let count = 0;
  for (const name of Object.keys(reflected)) {
    const value = reflected[name];
    if (
      count >= MAX_REFLECTED ||
      !REFLECTED_NAME.test(name) ||
      name.startsWith("on") ||
      name.startsWith("data-haxcms") ||
      NOT_REFLECTED.has(name) ||
      Object.prototype.hasOwnProperty.call(written, name) ||
      typeof value !== "string" ||
      value.length > 200
    ) {
      continue;
    }
    out[name] = value;
    count++;
  }
  return out;
}

// the page title the theme drew, as light DOM a reader that doesn't attach
// declarative shadow roots finds. Its slot is one no theme has, so a
// browser never renders it and leaves it out of the accessibility tree: the
// theme's own h1 stays the one people see and hear.
const PAGE_TITLE_OPEN = '<h1 slot="haxcms-page-title" data-haxcms-page-title>';

// Where the copy goes. It is written first in the theme, so a reader that
// takes the document in order meets the page's h1 before the headings of
// its content (after them, the first heading it met was an h2 and the page
// read as having no title at its top). The page content must keep its first
// and last children and the element before it all the same (themes style
// :first-child, and base styles such as "h1 + p"), so this script, written
// right after the content, moves the copy there as the browser reads the
// page: once it has run, the theme's children are the content, the copy,
// then the tool forms. The theme is not shown before that
// (FONT_HOLD_SCRIPT). Without JavaScript the copy stays first, ahead of the
// theme's other scripts, which stay too: a script is still what comes right
// before the content, as it was.
const PAGE_TITLE_PLACE_SCRIPT =
  "<script data-haxcms-page-title-place>(function(s){var t=s.parentNode;" +
  'var h=t&&t.querySelector(":scope>h1[data-haxcms-page-title]");' +
  "if(h){s.replaceWith(h)}else{s.remove()}})(document.currentScript)</script>";

/**
 * Markup with every <template>…</template> taken out, nested ones included
 * (a shadow root's styles are not text a reader sees). Read tag by tag; an
 * unclosed template drops the rest.
 * @param {string} markup
 * @returns {string}
 */
function outsideTemplates(markup) {
  const lower = markup.toLowerCase();
  let out = "";
  let at = 0;
  let depth = 0;
  for (;;) {
    const open = lower.indexOf("<template", at);
    const close = lower.indexOf("</template>", at);
    if (depth === 0) {
      if (open === -1) {
        return out + markup.substring(at);
      }
      out += markup.substring(at, open);
      depth = 1;
      at = open + "<template".length;
      continue;
    }
    if (close === -1) {
      return out;
    }
    if (open !== -1 && open < close) {
      depth++;
      at = open + "<template".length;
    } else {
      depth--;
      at = close + "</template>".length;
    }
  }
}

/**
 * The text of markup between its tags, read character by character: a tag
 * is "<" followed by a letter, "/" or "!" up to the next ">"; a "<" that
 * starts no tag (or one never closed) stays as text. Every "<" and ">" left
 * is escaped, so the result can't open or close a tag, whatever it held.
 * Entities stay as they were written.
 * @param {string} markup
 * @returns {string}
 */
function textOutsideTags(markup) {
  let out = "";
  let at = 0;
  while (at < markup.length) {
    const ch = markup.charAt(at);
    if (ch === "<" && /[A-Za-z/!]/.test(markup.charAt(at + 1))) {
      const close = markup.indexOf(">", at + 1);
      if (close !== -1) {
        at = close + 1;
        continue;
      }
    }
    if (ch === "<") {
      out += "&lt;";
    } else if (ch === ">") {
      out += "&gt;";
    } else {
      out += ch;
    }
    at++;
  }
  return out;
}

/**
 * Markup without the named elements and what they hold (script, style: not
 * text a reader sees). Read tag by tag; an unclosed one drops the rest.
 * @param {string} markup
 * @param {string[]} names lowercase tag names
 * @returns {string}
 */
function withoutElements(markup, names) {
  let out = markup;
  for (const name of names) {
    const lower = out.toLowerCase();
    let kept = "";
    let at = 0;
    for (;;) {
      const open = lower.indexOf("<" + name, at);
      if (open === -1) {
        kept += out.substring(at);
        break;
      }
      kept += out.substring(at, open);
      const close = lower.indexOf("</" + name + ">", open);
      if (close === -1) {
        break;
      }
      at = close + name.length + 3;
    }
    out = kept;
  }
  return out;
}

/**
 * haxtheweb/issues#3431: a drawn theme's page title lives in its declarative
 * shadow root, which a reader that doesn't attach shadow roots (search and
 * AI crawlers) skips, so for them the page has no h1. When the theme drew
 * site-active-title's h1 in its own shadow root (not a nested one), the
 * title's text is copied into the theme's light DOM as an h1 assigned to a
 * slot no theme has (PAGE_TITLE_OPEN): the drawing is not changed, nothing
 * new is shown, and assistive technology still meets one h1. Returns the
 * markup to write as the theme's light DOM (see PAGE_TITLE_PLACE_SCRIPT for
 * where), or "" when there is nothing to copy.
 * The text keeps the markup's escaping; tags, scripts, styles and shadow
 * roots inside the heading are left out.
 * @param {string} shadow the theme's whole shadow root markup
 * @returns {string}
 */
function lightPageTitle(shadow) {
  if (typeof shadow !== "string") {
    return "";
  }
  const holder = /<site-active-title(?:\s[^>]*)?>/i.exec(shadow);
  if (!holder) {
    return "";
  }
  // site-active-title is in the theme's own root: every shadow root opened
  // before it but the theme's is closed again
  const before = shadow.substring(0, holder.index);
  const opened = (before.match(/<template\s[^>]*shadowrootmode/gi) || [])
    .length;
  const closed = (before.match(/<\/template>/gi) || []).length;
  if (opened - closed !== 1) {
    return "";
  }
  const from = holder.index + holder[0].length;
  const holderEnd = shadow.indexOf("</site-active-title>", from);
  const open = /<h1(?:\s[^>]*)?>/i.exec(shadow.substring(from));
  if (!open || holderEnd === -1) {
    return "";
  }
  const innerStart = from + open.index + open[0].length;
  const end = shadow.indexOf("</h1>", innerStart);
  if (end === -1 || end > holderEnd) {
    return "";
  }
  const text = textOutsideTags(
    withoutElements(outsideTemplates(shadow.substring(innerStart, end)), [
      "script",
      "style",
    ]),
  )
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // the text as the shadow root wrote it (already escaped; a stray "<" or
  // ">" left by broken markup was escaped by textOutsideTags)
  if (text === "") {
    return "";
  }
  return PAGE_TITLE_OPEN + text + "</h1>";
}

/**
 * A page whose theme the server drew: the placeholder look for a theme
 * without its code leaves the drawn theme alone, the page-level sheet goes
 * in the head, and there is no loading screen (there is a page to see).
 */
function showDrawnShell(html, styles) {
  let page = insertBeforeShellScripts(html, DEFER_NESTED_SCRIPT).replace(
    UNDEFINED_THEME_SELECTOR,
    ".haxcms-theme-element:not(:defined):not([data-haxcms-ssr])",
  );
  if (styles) {
    const headEnd = page.indexOf("</head>");
    if (headEnd !== -1) {
      page =
        page.substring(0, headEnd) +
        fontPreloads(styles, page) +
        "<style data-haxcms-ssr>" +
        // nothing in the sheet can close the style element
        styles.replace(/</g, "\\3c ") +
        "</style>\n" +
        page.substring(headEnd);
    }
  }
  // the <section id="loading"> opening tag, read tag by tag
  let from = 0;
  for (;;) {
    const start = page.indexOf("<section", from);
    if (start === -1) {
      return page;
    }
    const end = page.indexOf(">", start);
    if (end === -1) {
      return page;
    }
    const tag = page.substring(start, end);
    if (LOADING_ID.test(tag)) {
      // the whole loading screen goes (its script copes with no #loading)
      const close = page.indexOf("</section>", end);
      if (close === -1) {
        return page;
      }
      return (
        page.substring(0, start) + page.substring(close + "</section>".length)
      );
    }
    from = end;
  }
}

const MAX_FONT_PRELOADS = 4;

// does a unicode-range (or none) cover "A"? the face a page's text uses
function coversLatin(range) {
  if (!range) {
    return true;
  }
  return range.split(",").some((part) => {
    const m = /^\s*U\+([0-9a-f?]{1,6})(?:-([0-9a-f]{1,6}))?\s*$/i.exec(part);
    if (!m) {
      return false;
    }
    const start = parseInt(m[1].replace(/\?/g, "0"), 16);
    const end = m[2]
      ? parseInt(m[2], 16)
      : parseInt(m[1].replace(/\?/g, "f"), 16);
    return start <= 0x41 && end >= 0x41;
  });
}

/**
 * Preload links for the fonts a drawn page's text starts in
 * (haxtheweb/issues#3431): the upright face of each family the page styles
 * declare, for the range holding Latin letters. The browser only fetches a
 * font once text needs it, after the theme's shadow root is read, and drew
 * that text in a fallback font first: a wider one, so lines wrapped and
 * moved when the font came in. Fetched from the head, it is usually in by
 * then. Only woff2 files on a plain path or http(s) address go in, at most
 * MAX_FONT_PRELOADS.
 * A file the page already preloads isn't listed again.
 * @param {string} css the page styles (shellStyles)
 * @param {string} page the page's HTML
 * @returns {string} the link elements, or ""
 */
function fontPreloads(css, page) {
  const links = [];
  const faces = String(css).match(/@font-face\s*\{[^}]*\}/gi) || [];
  for (const face of faces) {
    if (links.length >= MAX_FONT_PRELOADS) {
      break;
    }
    const style = /font-style\s*:\s*([a-z]+)/i.exec(face);
    if (style && style[1].toLowerCase() !== "normal") {
      continue;
    }
    const range = /unicode-range\s*:\s*([^;}]+)/i.exec(face);
    if (!coversLatin(range ? range[1] : "")) {
      continue;
    }
    const src = /url\(\s*["']?([^"')\s]+)["']?\s*\)/i.exec(face);
    if (
      !src ||
      !/^(?:https?:\/\/[\w.-]+(?::\d+)?\/|\.?\/(?!\/)|[\w@])[\w@.~/%+-]*\.woff2$/i.test(
        src[1],
      ) ||
      links.includes(src[1]) ||
      String(page).indexOf(`href="${src[1]}"`) !== -1
    ) {
      continue;
    }
    links.push(src[1]);
  }
  return links
    .map(
      (href) =>
        `<link rel="preload" href="${href}" as="font" type="font/woff2" crossorigin>\n`,
    )
    .join("");
}

/**
 * The script a drawn theme carries before its shadow root (only the page
 * title's unrendered copy comes before it), so its first paint has the
 * layout its code will give it
 * (haxtheweb/issues#3431): a theme sizes itself from its width
 * (responsive-size, responsive-width, with the theme's breakpoints), and
 * one with the mobile menu opens it from md up (menu-open), all in
 * JavaScript. On the server neither is known, so the page drew the theme
 * closed and at its smallest size, then moved when the theme's code ran.
 * This runs while the page is read, before the theme's shadow root is
 * attached (so no paint shows it unsized), measures the builder the theme
 * fills, sets the same attributes the theme will, and removes itself.
 * A theme whose navigation starts closed below a width (sidebarMediaQuery,
 * a max-width in px) gets sidebar-open set the way its code will set it.
 * Without JavaScript nothing changes. Only numbers from the renderer go in.
 * @param {{sm, md, lg, xl, menu, sidebar}} responsive the theme's
 *   breakpoints, whether it has the mobile menu, and its sidebar query
 * @returns {string} the script, or "" when there is nothing usable
 */
function sizingScript(responsive) {
  if (!responsive || typeof responsive !== "object") {
    return "";
  }
  // where the navigation starts closed: only "(max-width: <n>px)"
  const sidebar =
    typeof responsive.sidebar === "string" &&
    /^\(max-width: \d{1,5}px\)$/.test(responsive.sidebar)
      ? responsive.sidebar
      : "";
  const points = ["sm", "md", "lg", "xl"].map((key) => responsive[key]);
  const usable = points.every(
    (value, i) =>
      Number.isInteger(value) &&
      value > 0 &&
      value < 100000 &&
      (i === 0 || value > points[i - 1]),
  );
  if (!usable && !sidebar) {
    return "";
  }
  let code = "";
  if (usable) {
    const [sm, md, lg, xl] = points;
    const menu = responsive.menu === true;
    code +=
      "var w=t.parentNode.getBoundingClientRect().width;" +
      `var z=w<${sm}?"xs":w<${md}?"sm":w<${lg}?"md":w<${xl}?"lg":"xl";` +
      't.setAttribute("responsive-width",String(Math.round(w)));' +
      't.setAttribute("responsive-size",z);' +
      (menu
        ? 'if(z==="xs"||z==="sm"){t.removeAttribute("menu-open")}else{t.setAttribute("menu-open","")}'
        : "");
  }
  if (sidebar) {
    code +=
      `if(globalThis.matchMedia&&globalThis.matchMedia("${sidebar}").matches){` +
      't.removeAttribute("sidebar-open")}else{t.setAttribute("sidebar-open","")}';
  }
  return (
    "<script data-haxcms-ssr-size>(function(s){var t=s.parentNode;try{" +
    code +
    "}finally{s.remove()}})(document.currentScript)</script>"
  );
}

// haxtheweb/issues#3431: the scripts a drawn theme carries around its page
// content. A drawn page shows the theme as soon as its shadow root is read,
// and its text used a fallback font until the fonts it needs came in
// (font-display: swap): lines laid out in the fallback, then wrapped or
// unwrapped and moved when the font arrived. A font is only fetched once
// text that uses it is laid out, and the page content comes after the
// shadow root, so the wait covers both:
// - FONT_HOLD_SCRIPT, with the sizing script before the theme's shadow root
//   (only the page title's unrendered copy comes before them), hides the
//   theme before any of it paints;
// - FONT_SHOW_SCRIPT, the theme's last child, lays it out once (which
//   starts every font its shadow root and its content use) and shows it
//   when those are in, or at once when none are loading.
// The fonts get FONT_WAIT_MS at most, but the theme never shows before all
// of it is read: on a slow device the time could run out while the browser
// was still reading the page content, and the theme showed half of it (its
// footer on screen), then grew. When the time runs out first, the theme
// shows as soon as FONT_SHOW_SCRIPT runs, or when the document is read
// (DOMContentLoaded), whichever is first. Without JavaScript nothing waits.
// The theme's own visibility rules are left alone (only the inline property
// is set, then removed).
const FONT_WAIT_MS = 1000;
const FONT_HOLD_SCRIPT =
  "<script data-haxcms-ssr-fonts>(function(s){var t=s.parentNode;s.remove();" +
  "if(!t||!document.fonts){return}" +
  't.style.setProperty("visibility","hidden");' +
  "var shown=false;t.__haxcmsSsrShow=function(){if(shown){return}shown=true;" +
  "delete t.__haxcmsSsrShow;delete t.__haxcmsSsrRead;delete t.__haxcmsSsrLate;" +
  't.style.removeProperty("visibility");' +
  'if(t.getAttribute("style")===""){t.removeAttribute("style")}};' +
  "var show=t.__haxcmsSsrShow;setTimeout(function(){" +
  'if(t.__haxcmsSsrRead||document.readyState!=="loading"){show();return}' +
  't.__haxcmsSsrLate=true;document.addEventListener("DOMContentLoaded",show)' +
  `},${FONT_WAIT_MS})})(document.currentScript)</script>`;
const FONT_SHOW_SCRIPT =
  "<script data-haxcms-ssr-fonts-show>(function(s){var t=s.parentNode;s.remove();" +
  "var show=t&&t.__haxcmsSsrShow;if(!show){return}t.__haxcmsSsrRead=true;" +
  "void t.offsetWidth;var f=document.fonts;" +
  'if(t.__haxcmsSsrLate||f.status!=="loading"){show();return}' +
  "f.ready.then(show,show)})(document.currentScript)</script>";

// haxtheweb/issues#3431: the elements a server drew inside the theme carry
// defer-hydration (Lit SSR writes it on every element in a shadow root). Lit
// calls globalThis.litElementHydrateSupport when it loads; this answer to it
// keeps such an element from starting until the attribute goes, so the
// server's copy stays as drawn (an element that started drew its own render
// next to the server's) until the theme replaces it. An element the server
// drew in the page itself (the page content's elements, the network bar)
// clears the server's copy right before its first render and draws itself
// fresh. It doesn't hydrate: nothing else about Lit changes. A classic script in the head, so it is
// there before any module loads Lit.
const DEFER_NESTED_SCRIPT =
  "<script data-haxcms-ssr-defer>(function(){if(globalThis.litElementHydrateSupport){return}" +
  "globalThis.litElementHydrateSupport=function(o){var L=o&&o.LitElement;if(!L){return}" +
  'var d=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(L),"observedAttributes");' +
  "var get=d&&d.get;" +
  'Object.defineProperty(L,"observedAttributes",{configurable:true,get:function(){' +
  'return (get?get.call(this):[]).concat("defer-hydration")}});' +
  "var c=L.prototype.connectedCallback;var a=L.prototype.attributeChangedCallback;" +
  'L.prototype.connectedCallback=function(){if(!this.hasAttribute("defer-hydration")){c.call(this)}};' +
  "L.prototype.attributeChangedCallback=function(n,o2,v){" +
  'if(n==="defer-hydration"&&v===null&&this.isConnected){c.call(this)}' +
  "a.call(this,n,o2,v)};" +
  // an element the server drew (its declarative shadow root is there when
  // its code runs) draws itself fresh: the server's copy goes right before
  // its first render, in the same task, so no frame shows neither and Lit
  // doesn't add its render next to the copy
  "var r=L.prototype.createRenderRoot;L.prototype.createRenderRoot=function(){" +
  "var s=this.shadowRoot;var x=r.call(this);if(s&&x===s&&!this.hasUpdated){this.__haxcmsSsrDrawn=true}return x};" +
  "var u=L.prototype.update;L.prototype.update=function(p){if(this.__haxcmsSsrDrawn){" +
  "this.__haxcmsSsrDrawn=false;if(this.shadowRoot){this.shadowRoot.replaceChildren()}" +
  "if(this.renderOptions){this.renderOptions.renderBefore=null}}u.call(this,p)}}})()</script>";

/**
 * The renderer's answer when it is an open declarative shadow root (a
 * <template shadowrootmode="open"> holding everything, nothing around it),
 * otherwise null.
 */
function shadowRootMarkup(value) {
  if (typeof value !== "string") {
    return null;
  }
  const markup = value.trim();
  const openEnd = markup.indexOf(">");
  if (
    !markup.startsWith("<template") ||
    !markup.endsWith("</template>") ||
    openEnd === -1 ||
    !SHADOW_ROOT_MODE.test(markup.substring(0, openEnd + 1))
  ) {
    return null;
  }
  return markup;
}

// a style layer of its own: any rule the theme writes for its host wins
// over both rules, whatever their order
const WHOLE_PAINT_HIDE =
  "<style>@layer haxcms-ssr-paint{:host{visibility:hidden}}</style>";
const WHOLE_PAINT_SHOW =
  "<style>@layer haxcms-ssr-paint{:host{visibility:inherit}}</style>";

/**
 * The shadow root with the theme hidden until all of it is read
 * (haxtheweb/issues#3431). The browser paints a page while it is still
 * reading it, and the theme's styles come at the end of its shadow root
 * (where its adopted stylesheets sit in the cascade), so a paint partway
 * through showed the shadow root's start unstyled, then moved it. The first
 * rule hides the theme as soon as its shadow root opens; the last one,
 * after the theme's styles, shows it. Without JavaScript this works the
 * same; once the theme draws itself, both go with the rest of the server
 * copy.
 * @param {string} markup an open declarative shadow root (shadowRootMarkup)
 * @returns {string}
 */
function paintsWhole(markup) {
  const openEnd = markup.indexOf(">") + 1;
  const close = markup.length - "</template>".length;
  return (
    markup.substring(0, openEnd) +
    WHOLE_PAINT_HIDE +
    markup.substring(openEnd, close) +
    WHOLE_PAINT_SHOW +
    markup.substring(close)
  );
}

/**
 * Every declarative shadow root in a page, outermost first in document
 * order: { start, end, tag, keep } where start..end is the whole
 * <template shadowrootmode>…</template>, tag is the element it belongs to
 * ("" when the template is not the first thing in its element), and keep is
 * true for a root that is never taken out (the drawn theme's own, marked
 * data-haxcms-ssr, and any whose element can't be told). A template that is
 * never closed ends the list.
 * @param {string} html
 * @returns {Array<{start:number,end:number,tag:string,keep:boolean}>}
 */
function drawnShadowRoots(html) {
  const lower = html.toLowerCase();
  const roots = [];
  const open = [];
  let at = 0;
  for (;;) {
    const next = lower.indexOf("<template", at);
    const close = lower.indexOf("</template>", at);
    if (close === -1) {
      return roots;
    }
    if (next !== -1 && next < close) {
      const tagEnd = lower.indexOf(">", next);
      if (tagEnd === -1) {
        return roots;
      }
      const isRoot = SHADOW_ROOT_MODE.test(html.substring(next, tagEnd + 1));
      let tag = "";
      let keep = true;
      if (isRoot) {
        // the element's opening tag ends right before its shadow root
        const before = html.substring(Math.max(0, next - 4096), next).trimEnd();
        const hostStart = before.lastIndexOf("<");
        const host =
          before.endsWith(">") && hostStart !== -1
            ? before.substring(hostStart)
            : "";
        const name = /^<([a-z][a-z0-9._]*-[a-z0-9._-]*)[\s>]/.exec(host);
        if (name) {
          tag = name[1];
          keep = /\sdata-haxcms-ssr[\s=>]/.test(host);
        }
      }
      open.push({ start: next, end: -1, tag, keep, isRoot });
      at = tagEnd + 1;
    } else {
      const root = open.pop();
      at = close + "</template>".length;
      if (root && root.isRoot) {
        root.end = at;
        roots.push(root);
      }
    }
  }
}

/**
 * A drawn page within a size cap (haxtheweb/issues#3550). Lit SSR writes an
 * element's whole stylesheet into every copy's declarative shadow root, so
 * a page that repeats an element carries that sheet once per copy. When the
 * page is over maxBytes, shadow roots are taken out until it fits: first the
 * copies of each element after the first 16, then 8, 4, 2 and 1, counted in
 * document order; then, largest first, whatever else may go. An element left
 * without its shadow root keeps its tag, attributes and light DOM, and draws
 * itself when its code loads. The theme's own root (data-haxcms-ssr) and
 * everything outside shadow roots are never touched, so the page's text is
 * all still there. A page already within the cap comes back as it is.
 * @param {string} html
 * @param {number} maxBytes
 * @returns {string}
 */
function capDrawnWeight(html, maxBytes) {
  if (typeof html !== "string" || !(maxBytes > 0)) {
    return html;
  }
  const size = Buffer.byteLength(html, "utf8");
  if (size <= maxBytes) {
    return html;
  }
  const roots = drawnShadowRoots(html)
    .filter((root) => !root.keep)
    .sort((a, b) => a.start - b.start);
  if (roots.length === 0) {
    return html;
  }
  // the outermost of the roots picked: one inside another goes with it
  const outermost = (picked) => {
    const out = [];
    let until = -1;
    for (const root of picked) {
      if (root.start >= until) {
        out.push(root);
        until = root.end;
      }
    }
    return out;
  };
  const saved = (picked) =>
    picked.reduce((sum, root) => sum + (root.end - root.start), 0);
  let drop = [];
  for (const copies of DRAWN_COPIES) {
    const seen = new Map();
    const picked = [];
    for (const root of roots) {
      const count = (seen.get(root.tag) || 0) + 1;
      seen.set(root.tag, count);
      if (count > copies) {
        picked.push(root);
      }
    }
    drop = outermost(picked);
    // characters, never more than the bytes they take: the page ends up at
    // or under what is counted here
    if (size - saved(drop) <= maxBytes) {
      break;
    }
  }
  if (size - saved(drop) > maxBytes) {
    // still over with one copy of each: the largest of the rest go too
    const dropped = (root) =>
      drop.some((other) => other.start <= root.start && other.end >= root.end);
    const rest = outermost(roots.filter((root) => !dropped(root))).sort(
      (a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start,
    );
    for (const root of rest) {
      if (size - saved(drop) <= maxBytes) {
        break;
      }
      drop = outermost(
        drop
          .filter((other) => other.start < root.start || other.end > root.end)
          .concat(root)
          .sort((a, b) => a.start - b.start),
      );
    }
  }
  let out = "";
  let at = 0;
  for (const root of drop) {
    out += html.substring(at, root.start);
    at = root.end;
  }
  return out + html.substring(at);
}

// stands for the way up to the site root in the shared styles' addresses until
// each page's path is known (the same page is written at two depths)
const STYLES_BASE = "{haxcms-ssr-styles}/";

/**
 * A drawn page with its repeated stylesheets written once
 * (haxtheweb/issues#3560), then within the size cap. Sharing comes first in
 * what counts: a page is only cut back by what it still weighs once shared.
 * Cutting works on the page before sharing, so the copy that carries a sheet
 * for the others is never the one taken out from under them.
 * @param {string} html
 * @param {number} maxBytes 0 for no cap
 * @param {string} base see shareDrawnStyles
 * @returns {{html: string, files: Array<{path: string, html: string}>}}
 */
function lightDrawnPage(html, maxBytes, base) {
  const finish = (page) => {
    const shared = shareDrawnStyles(page, base);
    if (shared.files.length === 0) {
      return shared;
    }
    // with JavaScript off the browser learns of the files before the body
    const preloads =
      "<noscript>" +
      shared.links
        .map((href) => '<link rel="preload" as="style" href="' + href + '">')
        .join("") +
      "</noscript>";
    return {
      html: atHeadEnd(
        insertBeforeShellScripts(shared.html, SHARED_STYLE_SCRIPT),
        preloads,
      ),
      files: shared.files,
    };
  };
  let result = finish(html);
  if (!(maxBytes > 0)) {
    return result;
  }
  const size = Buffer.byteLength(html, "utf8");
  let limit = size;
  for (;;) {
    const over = Buffer.byteLength(result.html, "utf8") - maxBytes;
    if (over <= 0) {
      return result;
    }
    if (limit <= maxBytes) {
      return result;
    }
    // at least a 64th of the page each time, so this ends in a few rounds
    limit = Math.max(maxBytes, limit - Math.max(over, Math.ceil(size / 64)));
    result = finish(capDrawnWeight(html, limit));
  }
}

function isAbsoluteHttpUrl(value) {
  return typeof value === "string" && /^https?:\/\/[^/\s]+/i.test(value);
}

// the path part of the site's address, without a trailing "/"
// ("https://org.github.io/repo/" -> "/repo", "https://example.com" -> "")
function domainBasePath(domain) {
  if (!isAbsoluteHttpUrl(domain)) {
    return "";
  }
  try {
    return trimTrailingSlashes(new URL(domain).pathname);
  } catch {
    return "";
  }
}

/**
 * The folder path a page is published at, or "" when its slug can't be a
 * folder: empty, absolute, with "." or ".." parts, a part starting with "."
 * (static hosts and publishers drop dot folders), backslashes, characters a
 * URL path or file name can't carry, or longer than MAX_SLUG_LENGTH.
 */
function staticPagePath(slug) {
  if (typeof slug !== "string") {
    return "";
  }
  const clean = trimTrailingSlashes(trimLeadingSlashes(slug));
  if (clean === "" || clean.length > MAX_SLUG_LENGTH) {
    return "";
  }
  if (/[\\?#%:*"<>|\u0000-\u001f\u007f]/.test(clean)) {
    return "";
  }
  const parts = clean.split("/");
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === "" || parts[i].charAt(0) === ".") {
      return "";
    }
  }
  return clean;
}

/**
 * Script for a page in a folder: the site's base is the page's address
 * without the page's slug, so it is set before the shell's own base script
 * runs (a document uses its first <base>). The address is also put in the
 * form the site router uses (no trailing "/" or "index.html"), so a host that
 * answers /slug with /slug/ still opens the page.
 */
function staticRouteScript(pagePath) {
  // JSON keeps it a plain string; "<" is escaped so it can't end the script.
  // Compared with the decoded address: browsers leave some characters
  // (&, =, +, ...) unescaped in a path that encodeURIComponent escapes.
  const route = JSON.stringify("/" + pagePath).replace(/</g, "\\u003c");
  return `<script data-haxcms-static-route>
    (function () {
      var route = ${route};
      var pathname = globalThis.location.pathname;
      try {
        pathname = decodeURIComponent(pathname);
      } catch (e) {}
      if (pathname.substring(pathname.length - 11) === "/index.html") {
        pathname = pathname.substring(0, pathname.length - 11);
      }
      while (pathname.charAt(pathname.length - 1) === "/") {
        pathname = pathname.substring(0, pathname.length - 1);
      }
      if (pathname.length < route.length || pathname.substring(pathname.length - route.length) !== route) {
        return;
      }
      var base = document.createElement("base");
      base.setAttribute("href", pathname.substring(0, pathname.length - route.length) + "/");
      document.head.appendChild(base);
      var raw = globalThis.location.pathname;
      if ((raw.charAt(raw.length - 1) === "/" || raw.substring(raw.length - 11) === "/index.html") && globalThis.history && globalThis.history.replaceState) {
        globalThis.history.replaceState(globalThis.history.state, "", pathname + globalThis.location.search + globalThis.location.hash);
      }
    })();
  </script>`;
}

/**
 * haxtheweb/issues#3427: where the site lives, for the home page and 404.html
 * (<meta name="haxcms-base-path">, read by the boilerplate's base script and
 * 404.html before anything else). With a known address it is the address's
 * path ("/repo/", "/" at a domain root): exact, whatever the host does with
 * unknown addresses. Without one it is "./", the folder the home page was
 * loaded from, which a static host answers with this index.html; the site
 * then works at a domain root or any number of folders down.
 */
// a <meta name="haxcms-base-path" content=...> tag already in the markup (the
// shell's own comments and script name it too, without content)
const BASE_PATH_META = /<meta\s+name="haxcms-base-path"\s+content=/i;

function basePathMeta(basePath, known) {
  const value = known ? basePath + "/" : "./";
  return `<meta name="haxcms-base-path" content="${escapeHtml(value)}">`;
}

// the site's 404.html with the meta, so a missing address goes to the
// site's folder without looking for it; null when the site has none
function static404(site, basePath) {
  if (!site || !site.siteDirectory) {
    return null;
  }
  let html = "";
  try {
    const file = path.join(site.siteDirectory, "404.html");
    if (!fs.lstatSync(file).isFile()) {
      return null;
    }
    html = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  if (BASE_PATH_META.test(html)) {
    return null;
  }
  if (!/<head[^>]*>/i.test(html)) {
    return null;
  }
  // ahead of its script, after <meta charset>
  return insertBeforeShellScripts(html, basePathMeta(basePath, true));
}

// the shell's base and CDN scripts come first in <head> (the managed head
// keeps them ahead of the metadata), so the route script goes before them
function insertBeforeShellScripts(html, markup) {
  const head = /<head[^>]*>/i.exec(html);
  if (!head) {
    return html;
  }
  const headEnd = html.indexOf("</head>", head.index);
  const firstScript = html.indexOf("<script", head.index);
  if (firstScript !== -1 && (headEnd === -1 || firstScript < headEnd)) {
    return (
      html.substring(0, firstScript) +
      markup +
      "\n  " +
      html.substring(firstScript)
    );
  }
  const at = head.index + head[0].length;
  return html.substring(0, at) + "\n  " + markup + html.substring(at);
}

// haxtheweb/issues#3428: a shell whose template has the
// data-haxcms-cdn-preloads script gives each preload hint its address after
// the head is read, from the place the shell chose for build/ (this site or
// the CDN). The managed head's hints for build/ and wc-registry.json move
// their path to data-haxcms-cdn-href so the browser doesn't fetch them from
// ./ first, which 404s on a host that doesn't ship build/.
const CDN_PRELOADS_MARKER = "data-haxcms-cdn-preloads";

function deferShellPreloads(metadata) {
  return String(metadata).replace(/<link [^>]*>/g, (tag) => {
    if (
      tag.indexOf(' rel="modulepreload"') === -1 &&
      tag.indexOf(' rel="preload"') === -1
    ) {
      return tag;
    }
    const at = tag.indexOf(' href="./');
    if (at === -1) {
      return tag;
    }
    const end = tag.indexOf('"', at + 7);
    if (end === -1) {
      return tag;
    }
    const href = tag.substring(at + 7, end);
    if (href.indexOf("./build/") !== 0 && href !== "./wc-registry.json") {
      return tag;
    }
    return (
      tag.substring(0, at) +
      ' data-haxcms-cdn-href="' +
      href +
      '"' +
      tag.substring(end + 1)
    );
  });
}

// haxtheweb/issues#3429: site:build-static knows where build/ comes from
// (its output ships a real build/, or it relies on the CDN), so it can write
// that answer in place of the shell's check, a synchronous HEAD request that
// blocked every page load. Accepted: "./" or a plain https base ending in "/".
const CDN_CHECK = /<script data-haxcms-cdn-check>[\s\S]*?<\/script>/;
const CDN_PRELOADS_SCRIPT =
  /\s*<script data-haxcms-cdn-preloads>[\s\S]*?<\/script>/;

function validStaticCdn(cdn) {
  if (cdn === "./") {
    return cdn;
  }
  if (
    typeof cdn === "string" &&
    /^https:\/\/[a-z0-9.-]+(:[0-9]+)?\/([a-z0-9._~-]+\/)*$/i.test(cdn)
  ) {
    return cdn;
  }
  return null;
}

// the decided shell: where build/ comes from, and the import map that sends
// custom/build/'s @haxtheweb/* imports to the same place
function decidedCdnMarkup(cdn) {
  const map = {
    scopes: {
      "./custom/build/": {
        "@haxtheweb/": cdn + "build/es6/node_modules/@haxtheweb/",
      },
    },
  };
  return (
    "<script data-haxcms-cdn-check>globalThis.__appCDN = " +
    JSON.stringify(cdn) +
    ';</script>\n  <script type="importmap">' +
    JSON.stringify(map) +
    "</script>"
  );
}

// the managed head's hints for build/ and wc-registry.json, pointed straight
// at the decided place (the shell no longer moves them after the check)
function resolveShellPreloads(metadata, cdn) {
  return String(metadata).replace(/<link [^>]*>/g, (tag) => {
    if (
      tag.indexOf(' rel="modulepreload"') === -1 &&
      tag.indexOf(' rel="preload"') === -1
    ) {
      return tag;
    }
    const at = tag.indexOf(' href="./');
    if (at === -1) {
      return tag;
    }
    const end = tag.indexOf('"', at + 7);
    if (end === -1) {
      return tag;
    }
    const href = tag.substring(at + 7, end);
    if (href.indexOf("./build/") !== 0 && href !== "./wc-registry.json") {
      return tag;
    }
    return (
      tag.substring(0, at) +
      ' href="' +
      escapeHtml(cdn + href.substring(2)) +
      '"' +
      tag.substring(end + 1)
    );
  });
}

// a relative canonical or og:url points at the wrong page once the site sits
// under a path, so without an absolute address the page carries neither
function dropRelativeAddresses(metadata) {
  return String(metadata)
    .replace(/<link rel="canonical" href="(?!https?:\/\/)[^"]*" \/>/i, "")
    .replace(
      /<meta name="og:url" property="og:url" content="(?!https?:\/\/)[^"]*" \/>/i,
      "",
    );
}

/**
 * Page content in the shell: the page title as the document's heading
 * (themes render the title outside the content, so the content alone has no
 * h1) and the content, in <main>. The front end replaces all of it when it
 * boots, as it does on the live route.
 */
function staticPageBody(item, content) {
  const body = typeof content === "string" ? content : "";
  let heading = "";
  if (!/<h1[\s>]/i.test(body) && item && item.title) {
    heading = "<h1>" + escapeHtml(item.title) + "</h1>\n";
  }
  return "<main>\n" + heading + body + "\n</main>";
}

/**
 * Whether and on what terms a site's content may be remixed, from its
 * license code: { allowed, license: { code, name, link } | null,
 * conditions: [...] }. An unset or unknown license allows nothing.
 */
function remixTerms(code) {
  const license = getLicense(typeof code === "string" ? code.trim() : "");
  if (!license) {
    return { allowed: false, license: null, conditions: [] };
  }
  const conditions = [];
  if (/^by(-|$)/.test(license.code)) {
    conditions.push("attribution");
  }
  if (/(^|-)sa$/.test(license.code)) {
    conditions.push("share-alike");
  }
  if (/(^|-)nc(-|$)/.test(license.code)) {
    conditions.push("non-commercial");
  }
  return {
    allowed: !NO_DERIVATIVES.includes(license.code),
    license: { code: license.code, name: license.name, link: license.link },
    conditions,
  };
}

/**
 * The public WebMCP tools as declarative forms (toolname/tooldescription on
 * a <form>), placed after a page's content. search_site opens the site's
 * search page; remix_site opens browser.hax.cloud to import a copy, which
 * waits for the person to confirm. remix_site is left out without an
 * absolute site address or a license that allows derivatives.
 */
function agentToolForms(searchAction, siteUrl, terms) {
  let markup =
    '\n<aside aria-label="Site tools" data-haxcms-agent-tools>\n' +
    '<form role="search" method="get" action="' +
    escapeHtml(searchAction) +
    '" toolname="search_site" tooldescription="Search this site\'s pages by keyword and show the pages that match." toolautosubmit data-haxcms-agent-tool>\n' +
    '<label for="haxcms-tool-search">Search this site</label>\n' +
    '<input id="haxcms-tool-search" type="search" name="search" required toolparamdescription="Words to search for.">\n' +
    '<button type="submit">Search</button>\n' +
    "</form>\n";
  if (siteUrl !== "" && terms.allowed) {
    const conditions =
      terms.conditions.length > 0
        ? " (" + terms.conditions.join(", ") + ")"
        : "";
    markup +=
      '<form method="get" action="' +
      REMIX_APP +
      '" target="_blank" rel="noopener" toolname="remix_site" tooldescription="Open a copy of this site in HAX (browser.hax.cloud) to remix it. Nothing is made until the person confirms there; the copy is theirs, under this site\'s license." data-haxcms-agent-tool>\n' +
      '<input type="hidden" name="remix" value="' +
      escapeHtml(siteUrl) +
      '">\n' +
      '<button type="submit">Remix this site in HAX</button>\n' +
      '<p>Licensed <a href="' +
      escapeHtml(terms.license.link) +
      '" rel="license">' +
      escapeHtml(terms.license.name) +
      "</a>" +
      escapeHtml(conditions) +
      ".</p>\n" +
      "</form>\n";
  }
  return markup + "</aside>";
}

/**
 * The site's WebMCP script (shared/haxcms-webmcp.js) with its remix terms
 * filled in: { allowed, link, license, conditions }, link only with a known
 * address and a license that allows derivatives. "" when the source is
 * missing. JSON keeps the values plain data; "<" is escaped as well.
 */
function webmcpScript(siteUrl, terms) {
  let source = "";
  try {
    source = fs.readFileSync(WEBMCP_SOURCE, "utf8");
  } catch {
    return "";
  }
  if (source.indexOf(WEBMCP_CONFIG) === -1) {
    return "";
  }
  let link = "";
  if (siteUrl !== "" && terms.allowed) {
    const url = new URL(REMIX_APP);
    url.searchParams.set("remix", siteUrl);
    link = url.href;
  }
  const config = JSON.stringify({
    remix: {
      allowed: link !== "",
      link,
      license: terms.license,
      conditions: terms.conditions,
    },
  }).replace(/</g, "\\u003c");
  return source.replace(WEBMCP_CONFIG, () => config);
}

/**
 * The tag that loads the site's WebMCP script: from the site's address when
 * it is known (right on any page, before any script runs), else from the
 * site's root through the page's <base>.
 */
function webmcpScriptTag(basePath, known) {
  const src = known ? basePath + "/" + WEBMCP_FILE : "./" + WEBMCP_FILE;
  return (
    '<script src="' +
    escapeHtml(src) +
    '" defer data-haxcms-webmcp-static></script>'
  );
}

// put markup at the end of <head>; the page as it is without one
function atHeadEnd(html, markup) {
  const end = html.indexOf("</head>");
  if (end === -1) {
    return html;
  }
  return html.substring(0, end) + "  " + markup + "\n" + html.substring(end);
}

function readTemplate(site) {
  const candidates = [];
  if (site && site.siteDirectory) {
    candidates.push(path.join(site.siteDirectory, STATIC_TEMPLATE));
  }
  candidates.push(
    path.join(__dirname, "..", "boilerplate", "site", STATIC_TEMPLATE),
  );
  for (let i = 0; i < candidates.length; i++) {
    try {
      const stat = fs.lstatSync(candidates[i]);
      if (stat.isFile()) {
        return fs.readFileSync(candidates[i], "utf8");
      }
    } catch {
      // try the next one
    }
  }
  return "";
}

/**
 * Render the static pages for a loaded HAXCMSSite.
 *
 * options.domain: the address the site is published at (used when site.json
 * has no metadata.site.domain), e.g. "https://example.com/" or
 * "https://org.github.io/repo/". Without an absolute address the pages have
 * no canonical link or og:url.
 *
 * options.renderShell: optional async ({ item, content, element, attributes })
 * => string, the theme's shadow root for that page as one
 * <template shadowrootmode="open">…</template> (Lit SSR output, for
 * example), drawn for the theme element `element` with `attributes` and
 * `content` as its light DOM; or { shadow, palette, responsive } where
 * palette ("0" to "99") is the one the theme drew itself with, written when
 * the site picked none, designSystem names the design system the page was
 * drawn on ("" for DDD; required for a site that picks another one), and
 * responsive ({ sm, md, lg, xl, menu }) gives the
 * theme's breakpoints so the page sizes the theme before its first paint
 * (sizingScript), and content is the page content with its own elements
 * drawn the same way (written in place of the page's markup; anything but
 * a string, or markup with a script or document tags, keeps the page's
 * own). Answering anything else, or throwing, leaves
 * that page without a drawn theme (haxtheweb/issues#3431).
 *
 * options.siteChrome: drawn markup written first in <body> on each page with
 * a drawn theme, above the site builder: what the site keeps above its
 * theme (the HAX network bar for a site in the network whose theme doesn't
 * draw it). Its styles come in shellStyles. Markup with a script or
 * document tags is left out. A script after it marks its last element
 * data-haxcms-read once it is all read (the styles can hide it until then).
 *
 * options.shellStyles: CSS text written once in the head of each page with a
 * drawn theme (the design system's page-level sheet, e.g. the SSR kit's
 * globalCss); pages without a drawn theme don't get it.
 *
 * options.liveUrl: the live site's address (http(s), the site's folder on
 * the server that edits it), when the caller knows it: a block of a plugin
 * that needs the live site links to its page there (haxtheweb/issues#3513).
 * options.maxPageBytes: the size cap for a page with a drawn theme, in
 * bytes (lightDrawnPage); 768 KiB when not given, never under 64 KiB, and 0
 * for no cap.
 *
 * Returns [{ path, html }] (paths relative to the site folder, "/"
 * separated): "index.html" first, then one "<slug>/index.html" per page,
 * each followed by that page's "<slug>.<format>" alternate files, then
 * "404.html" when the site's address is known, then "llms.txt", then
 * "haxcms-webmcp.js" (unless the site has its own file of that name), then
 * ".well-known/ard.json" when the address is known, then the listed MCP
 * servers' cards (".well-known/mcp/server-card.json", ...), then "openapi.json"
 * (unless the site has its own) and, with a known address,
 * ".well-known/api-catalog", then an empty "_config/entities/regions.json"
 * when the site has no region records file, then the shared stylesheets
 * ("files/haxcms-managed/ssr/<hash>.css") when a drawn page has any, then,
 * for a site with redirects, the redirect pages (`redirect: true`),
 * "_redirects" and "_config/settings/redirects.json", which replaces the
 * site's own in a copy. `html` is the text to write for every entry.
 */
async function renderStaticPages(site, options = {}) {
  if (!site || !site.manifest || !Array.isArray(site.manifest.items)) {
    return [];
  }
  const settings =
    site.manifest.metadata &&
    site.manifest.metadata.site &&
    site.manifest.metadata.site.settings
      ? site.manifest.metadata.site.settings
      : {};
  if (settings.private === true || settings.private === "true") {
    return [];
  }
  const template = readTemplate(site);
  if (template === "") {
    return [];
  }
  // lazy require: siteRouteUtils requires HAXCMS.js
  const { isItemPublished } = require("../siteRoutes/v1/siteRouteUtils.js");
  const siteDomain =
    site.manifest.metadata && site.manifest.metadata.site
      ? site.manifest.metadata.site.domain
      : "";
  // getSiteMetadata prefers the site's own domain, so the base path does too
  let domain = "";
  if (isAbsoluteHttpUrl(siteDomain)) {
    domain = siteDomain;
  } else if (isAbsoluteHttpUrl(options.domain)) {
    domain = options.domain;
  }
  const basePath = domainBasePath(domain);
  // where build/ comes from, when the caller knows (#3429); only a shell
  // that carries the marked check can take the answer
  const cdn = validStaticCdn(options.cdn);
  const decided = cdn !== null && CDN_CHECK.test(template);
  const regionIds =
    typeof site.getThemeRegionItemIds === "function"
      ? site.getThemeRegionItemIds()
      : new Set();
  const isRendered = (item) =>
    item && isItemPublished(item) && !regionIds.has(String(item.id));
  // the site's own address with a trailing "/", or "" when it is not known
  const siteUrl = domain === "" ? "" : trimTrailingSlashes(domain) + "/";
  const terms = remixTerms(site.manifest.license);
  // with no known address the copy may sit in any folder: the page's <base>
  // says where
  const tools = agentToolForms(
    (domain === "" ? "." : basePath) + "/" + SEARCH_ROUTE,
    siteUrl,
    terms,
  );
  // the same tools registered from a script the site serves itself; never
  // over a file the site already has
  let webmcp = "";
  if (
    !site.siteDirectory ||
    !fs.existsSync(path.join(site.siteDirectory, WEBMCP_FILE))
  ) {
    webmcp = webmcpScript(siteUrl, terms);
  }
  const webmcpTag =
    webmcp !== "" ? webmcpScriptTag(basePath, domain !== "") : "";
  // the description of the site's readable files; never over the site's own
  let openapi = "";
  if (
    typeof site.getStaticOpenApi === "function" &&
    (!site.siteDirectory ||
      !fs.existsSync(path.join(site.siteDirectory, OPENAPI_FILE)))
  ) {
    openapi = site.getStaticOpenApi(domain);
  }
  const openapiTag =
    openapi !== ""
      ? '<link rel="service-desc" type="application/vnd.oai.openapi+json" href="' +
        escapeHtml(
          domain !== "" ? basePath + "/" + OPENAPI_FILE : "./" + OPENAPI_FILE,
        ) +
        '" />'
      : "";
  let maxPageBytes = MAX_PAGE_BYTES;
  if (options.maxPageBytes === 0) {
    maxPageBytes = 0;
  } else if (
    typeof options.maxPageBytes === "number" &&
    Number.isFinite(options.maxPageBytes) &&
    options.maxPageBytes > 0
  ) {
    maxPageBytes = Math.max(MIN_PAGE_BYTES, Math.floor(options.maxPageBytes));
  }

  const renderShell =
    typeof options.renderShell === "function" ? options.renderShell : null;
  const shellStyles =
    typeof options.shellStyles === "string" ? options.shellStyles : "";
  const siteChrome = drawnChrome(options.siteChrome);
  // the site's region records, stamped into each drawn page's site-region
  // tags (haxtheweb/issues#3408)
  const regionRecords = renderShell
    ? siteRegionRecords(site)
    : { records: [], contentOf: () => "" };
  // a remixed site's lineage: its attribution notice goes on every drawn
  // page (haxtheweb/issues#2743)
  const lineageEntries = lineage.entriesOf(site);
  // the theme drawn for one page, or null to leave the page without it
  async function drawShell(item, content) {
    if (!renderShell) {
      return null;
    }
    const theme = shellTheme(site.manifest, item);
    if (theme === null) {
      return null;
    }
    let shadow = null;
    try {
      shadow = await renderShell({
        item,
        content,
        element: theme.element,
        attributes: { ...theme.attributes },
      });
    } catch {
      return null;
    }
    // a string, or { shadow, palette } with the palette the theme drew
    // itself with, written when the site picked none
    const drawn =
      shadow && typeof shadow === "object" ? shadow : { shadow, palette: "" };
    // a site on another design system is only drawn by a renderer that says
    // which system it drew on (its styles are in options.shellStyles; a theme
    // that takes no system draws on DDD, as in the browser)
    if (theme.designSystem !== "" && typeof drawn.designSystem !== "string") {
      return null;
    }
    let markup = shadowRootMarkup(drawn.shadow);
    if (markup === null) {
      return null;
    }
    if (regionRecords.records.length > 0) {
      markup = stampRegions(
        markup,
        regionsForPage(regionRecords.records, site.manifest.items, item.id),
        regionRecords.contentOf,
      );
    }
    // the notice as the last child of footerPrimary, when the theme draws it
    if (lineageEntries.length > 0 && markup.indexOf("</body>") === -1) {
      markup = lineage.stampNotice(markup, lineageEntries);
    }
    const attributes = { ...theme.attributes };
    const sizing = sizingScript(drawn.responsive);
    if (
      attributes["data-palette"] === undefined &&
      typeof drawn.palette === "string" &&
      /^\d{1,2}$/.test(drawn.palette)
    ) {
      attributes["data-palette"] = drawn.palette;
    }
    Object.assign(attributes, reflectedAttributes(drawn.reflected, attributes));
    // a theme with a sidebar query draws its navigation open (as on a wide
    // screen, and without JavaScript); the sizing script closes it below
    // the query's width, before the first paint
    if (
      sizing.indexOf("sidebar-open") !== -1 &&
      attributes["sidebar-open"] === undefined
    ) {
      attributes["sidebar-open"] = "";
    }
    return {
      element: theme.element,
      attributes,
      // the hold goes before the shadow root: placed after it, a slow
      // device painted the theme between the end of its shadow root and
      // the hold, with none of the page content read yet
      shadow: sizing + FONT_HOLD_SCRIPT + paintsWhole(markup),
      closing: FONT_SHOW_SCRIPT,
      // the page content with its own elements drawn too, when the
      // renderer drew them; the page's markup as it is otherwise
      content: drawnContent(drawn.content),
      // the page title's text as light DOM, never shown ("" when none)
      title: lightPageTitle(markup),
    };
  }

  // plugin front ends (haxtheweb/issues#3513): the staticCapable plugins a
  // published page uses travel with the copy, with a registry beside their
  // files; blocks of the rest become a notice that they need the live site
  const pluginPlan = await staticPlugins.staticPluginPlan(site);
  const pluginFiles = staticPlugins.staticPluginFiles(pluginPlan);
  const pluginRegistryTag =
    (pluginFiles.hasRegistry
      ? staticPlugins.registryMeta(basePath, domain !== "")
      : "") +
    (pluginFiles.hasXapi
      ? staticPlugins.xapiMeta(basePath, domain !== "")
      : "");
  // the front end draws a page's content itself on every page change, so what plugins do to content, and the notices,
  // are also written as files of their own, named in every page (haxtheweb/issues#3518, spec/07 8.3)
  const writesContent =
    pluginPlan.liveOnly.length > 0 || (await pluginRender.changesContent(site));
  site.staticPageContentAddress = writesContent
    ? staticPlugins.PAGE_CONTENT_FILE
    : "";
  const noticed = (content, pagePath) =>
    pluginPlan.liveOnly.length
      ? staticPlugins.withLiveOnlyNotices(
          content,
          pluginPlan,
          liveBase !== "" ? liveBase + pagePath : "",
          settings.lang,
        )
      : content;
  const liveBase = isAbsoluteHttpUrl(options.liveUrl)
    ? trimTrailingSlashes(options.liveUrl) + "/"
    : "";
  // the stylesheets drawn pages link when JavaScript is off, by path
  const styleFiles = new Map();
  const stylesBase = domain !== "" ? escapeHtml(basePath + "/") : STYLES_BASE;
  async function renderPage(item, canonicalPath, pagePath, bodyContent) {
    let metadata = await site.getSiteMetadata(
      item || null,
      domain,
      "",
      canonicalPath,
      "publish",
    );
    if (domain === "") {
      metadata = dropRelativeAddresses(metadata);
    }
    if (decided) {
      metadata = resolveShellPreloads(metadata, cdn);
    } else if (template.indexOf(CDN_PRELOADS_MARKER) !== -1) {
      metadata = deferShellPreloads(metadata);
    }
    let html = replaceManagedHeadMarkup(
      template,
      String(metadata).replace(HTML_ALTERNATE_LINK, ""),
      "",
    );
    if (decided) {
      // the answer in place of the check, and nothing left to move
      html = html
        .replace(CDN_CHECK, () => decidedCdnMarkup(cdn))
        .replace(CDN_PRELOADS_SCRIPT, "");
    }
    let content = typeof bodyContent === "string" ? bodyContent : "";
    if (item) {
      try {
        content = (await site.getPageContent(item)) || "";
      } catch {
        content = "";
      }
    }
    // the site's plugins render with core in publish mode (haxcms-plugins spec/06, plugins/pluginRender.js): they may
    // change the page content and add to head and body; with none active this is a no-op
    const rendered = item
      ? await pluginRender.start(site, { item, content, mode: "publish" })
      : null;
    if (rendered && typeof rendered.respond === "string") {
      return rendered.respond;
    }
    if (rendered) {
      content = rendered.content;
    }
    content = noticed(content, pagePath);
    const shell = item ? await drawShell(item, content) : null;
    if (shell !== null) {
      const pageContent = shell.content !== null ? shell.content : content;
      // a theme whose h1 couldn't be copied (drawn in a nested shadow root,
      // or not drawn at all) and a page with no h1 of its own: the page's
      // title, the way staticPageBody writes it for a page with no drawn theme
      let lightTitle = shell.title;
      if (
        lightTitle === "" &&
        item &&
        item.title &&
        !/<h1[\s>]/i.test(outsideTemplates(pageContent))
      ) {
        lightTitle = PAGE_TITLE_OPEN + escapeHtml(item.title) + "</h1>";
      }
      // the content goes in as the front end inserts it: the theme draws
      // the page title and the main landmark itself. The tool forms follow
      // it, at the end of the page.
      html = showDrawnShell(
        replaceSiteBuilderContent(
          html,
          "<" +
            shell.element +
            attributeMarkup(shell.attributes) +
            ">" +
            // first, for a reader that takes the page in order; the script
            // after the content moves it there, so no content element's
            // place among its siblings changes
            lightTitle +
            shell.shadow +
            pageContent +
            (lightTitle !== "" ? PAGE_TITLE_PLACE_SCRIPT : "") +
            tools +
            shell.closing +
            "</" +
            shell.element +
            ">",
        ),
        shellStyles,
      );
      if (siteChrome !== "") {
        html = atBodyStart(html, siteChrome + CHROME_READ_SCRIPT);
      }
      const light = lightDrawnPage(html, maxPageBytes, stylesBase);
      html = light.html;
      for (const file of light.files) {
        styleFiles.set(file.path, file);
      }
    } else {
      html = replaceSiteBuilderContent(
        html,
        staticPageBody(item, content) + tools,
      );
    }
    // a theme that draws no footerPrimary, or a page not drawn here: the
    // notice goes just before </body>
    if (
      lineageEntries.length > 0 &&
      html.indexOf("data-haxcms-attribution") === -1
    ) {
      html = lineage.stampNotice(html, lineageEntries);
    }
    if (webmcpTag !== "") {
      html = atHeadEnd(html, webmcpTag);
    }
    if (openapiTag !== "") {
      html = atHeadEnd(html, openapiTag);
    }
    if (pluginRegistryTag !== "") {
      html = atHeadEnd(html, pluginRegistryTag);
    }
    if (pagePath !== "") {
      html = insertBeforeShellScripts(html, staticRouteScript(pagePath));
    } else if (!BASE_PATH_META.test(html)) {
      html = insertBeforeShellScripts(
        html,
        basePathMeta(basePath, domain !== ""),
      );
    }
    return rendered ? rendered.finish(html) : html;
  }

  const pages = [];
  // the page the router shows at / (homePageId, else first in outline order)
  const home = homePageItem(site.manifest);
  pages.push({
    path: "index.html",
    html: await renderPage(
      isRendered(home) ? home : null,
      basePath === "" ? "/" : basePath + "/",
      "",
    ),
  });
  const taken = new Set(["index.html"]);
  for (let i = 0; i < site.manifest.items.length; i++) {
    const item = site.manifest.items[i];
    if (!isRendered(item)) {
      continue;
    }
    const pagePath = staticPagePath(item.slug);
    if (pagePath === "") {
      continue;
    }
    const filePath = pagePath + "/index.html";
    if (taken.has(filePath)) {
      continue;
    }
    // never over a file or folder the site already has
    if (site.siteDirectory) {
      const top = pagePath.split("/")[0];
      if (fs.existsSync(path.join(site.siteDirectory, top))) {
        continue;
      }
    }
    taken.add(filePath);
    const rendered = await renderPage(
      item,
      basePath + "/" + pagePath,
      pagePath,
    );
    pages.push({ path: filePath, html: rendered });
    // the page at its own address: /<slug> is answered with <slug>.html
    const pageFile = pagePath + ".html";
    if (
      !taken.has(pageFile) &&
      !fs.existsSync(path.join(site.siteDirectory, pageFile))
    ) {
      taken.add(pageFile);
      pages.push({ path: pageFile, html: rendered });
    }
    // the <slug>.<format> files this page's head links as alternates
    const variants = pageVariantFiles(site, item, pagePath);
    for (let v = 0; v < variants.length; v++) {
      if (!taken.has(variants[v].path)) {
        taken.add(variants[v].path);
        pages.push(variants[v]);
      }
    }
  }
  if (writesContent) {
    for (const item of site.manifest.items) {
      const file = staticPlugins.pageContentFile(item);
      if (
        file === "" ||
        !isItemPublished(item) ||
        regionIds.has(String(item.id))
      ) {
        continue;
      }
      let content = "";
      try {
        content = (await site.getPageContent(item)) || "";
      } catch {
        content = "";
      }
      content = await pluginRender.renderContent(site, {
        item,
        content,
        mode: "publish",
      });
      pages.push({ path: file, html: noticed(content, item.slug || "") });
    }
    site.staticPageContentAddress = "";
  }
  // the search page the search_site form opens: a page at the front end's
  // search route, so the address answers 200 and the front end shows results
  const searchPath = SEARCH_ROUTE + "/index.html";
  const searchTop = path.join(site.siteDirectory, SEARCH_ROUTE.split("/")[0]);
  if (!taken.has(searchPath) && !fs.existsSync(searchTop)) {
    taken.add(searchPath);
    const searchPage = await renderPage(
      null,
      basePath + "/" + SEARCH_ROUTE,
      SEARCH_ROUTE,
      "<h1>Search</h1>",
    );
    pages.push({ path: searchPath, html: searchPage });
    // the form opens the address without a "/": answered with the page too
    taken.add(SEARCH_ROUTE + ".html");
    pages.push({ path: SEARCH_ROUTE + ".html", html: searchPage });
  }
  // a missing address on a host with a 404 fallback: straight to the site's
  // folder when the address is known (the shell looks for it otherwise)
  if (domain !== "") {
    const notFound = static404(site, basePath);
    if (notFound !== null) {
      pages.push({ path: "404.html", html: notFound });
    }
  }
  if (typeof site.getLLMSTxt === "function") {
    pages.push({
      path: "llms.txt",
      html: site.getLLMSTxt(domain, {
        staticHost: true,
        openapi: openapi !== "",
      }),
    });
  }
  if (webmcp !== "") {
    pages.push({ path: WEBMCP_FILE, html: webmcp });
  }
  // the agent discovery catalog without the x/api entry (only with a known
  // address: its identifiers are anchored to it)
  if (domain !== "" && typeof site.getArdCatalog === "function") {
    const ard = site.getArdCatalog(domain, {
      staticHost: true,
      openapi: openapi !== "",
    });
    if (ard !== "") {
      pages.push({ path: ".well-known/ard.json", html: ard });
    }
  }
  // the server cards of the MCP servers the site lists (opt in), never over
  // a card the site placed itself
  if (typeof site.getMcpServerCards === "function") {
    const { isWrittenCard } = require("./siteDiscovery.js");
    for (const card of site.getMcpServerCards()) {
      const own = site.siteDirectory
        ? path.join(site.siteDirectory, card.path)
        : "";
      let theirs = false;
      if (own !== "" && fs.existsSync(own)) {
        try {
          theirs = !isWrittenCard(JSON.parse(fs.readFileSync(own, "utf8")));
        } catch {
          theirs = true;
        }
      }
      if (!theirs && !taken.has(card.path)) {
        taken.add(card.path);
        pages.push({ path: card.path, html: card.text });
      }
    }
  }
  if (openapi !== "") {
    pages.push({ path: OPENAPI_FILE, html: openapi });
    // the static API catalog names it (absolute addresses only)
    const catalog =
      typeof site.getStaticApiCatalog === "function"
        ? site.getStaticApiCatalog(domain)
        : "";
    if (catalog !== "") {
      pages.push({ path: ".well-known/api-catalog", html: catalog });
    }
  }
  // every page asks for the region index, which a site with no region records
  // doesn't have; a static copy answers with an empty one instead of a 404
  // (haxtheweb/issues#3550). Never over the site's own.
  if (
    !site.siteDirectory ||
    !fs.existsSync(path.join(site.siteDirectory, REGION_INDEX_FILE))
  ) {
    pages.push({
      path: REGION_INDEX_FILE,
      html: JSON.stringify({ items: [] }, null, 2) + "\n",
    });
  }
  // a page file below the site root (menu/specials/index.html served at
  // /menu/specials/, menu/specials.html at /menu/specials) points its "./"
  // preload hints at the site root: the preload scanner fetches them from
  // the page's folder before the route script has set the <base>
  for (let i = 0; i < pages.length; i++) {
    if (/\.html$/.test(pages[i].path) && typeof pages[i].html === "string") {
      const up = upToSiteRoot(pages[i].path);
      pages[i].html = rootPageHints(pages[i].html, up);
      if (styleFiles.size > 0) {
        pages[i].html = pages[i].html.split(STYLES_BASE).join(up || "./");
      }
    }
  }
  for (const file of styleFiles.values()) {
    pages.push(file);
  }
  // the carried plugins' files and their registry, in the managed folder;
  // after the page fix-ups, which are for pages only
  for (const file of pluginFiles.files) {
    pages.push(file);
  }
  // last, so they give way to everything else
  for (const file of redirectFiles(site, pages, domain, settings.lang)) {
    pages.push(file);
  }
  return pages;
}

/**
 * A page that sends the visitor to another address. The link works without
 * JavaScript and is what a reader sees if nothing else moves them; the script
 * keeps the query string and fragment of the address they used.
 */
function redirectPage({ to, canonical, title, lang, external }) {
  const href = escapeHtml(to);
  return (
    "<!DOCTYPE html>\n" +
    `<html lang="${escapeHtml(lang || "en")}">\n<head>\n` +
    '<meta charset="utf-8">\n' +
    `<title>${escapeHtml(title)}</title>\n` +
    (canonical === ""
      ? ""
      : `<link rel="canonical" href="${escapeHtml(canonical)}">\n`) +
    '<meta name="robots" content="noindex">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<meta name="color-scheme" content="light dark">\n' +
    `<meta http-equiv="refresh" content="0; url=${href}">\n` +
    "</head>\n<body>\n" +
    `<main><h1><a href="${href}">${escapeHtml(title)}</a></h1></main>\n` +
    (external
      ? ""
      : '<script>(function (a) { location.replace(a.href + location.search + location.hash); })(document.querySelector("a"));</script>\n') +
    "</body>\n</html>\n"
  );
}

/**
 * The files that keep old page addresses working on a static host
 * (haxtheweb/issues#3580): a page at each old address, the _redirects rules,
 * and the site's list of redirects without those that lead nowhere here.
 * [] when the site has no redirects.
 * @param {Object} site
 * @param {Array<{path: string}>} pages everything else in the output
 * @param {string} domain the site's address, or ""
 * @param {string} lang the site's language
 * @returns {Array<{path: string, html: string, redirect?: boolean}>} redirect
 *   marks a page that only sends visitors on
 */
function redirectFiles(site, pages, domain, lang) {
  const redirects = siteRedirects.redirectsOf(site);
  if (redirects.length === 0) {
    return [];
  }
  const items = site.manifest.items;
  const basePath = domainBasePath(domain);
  const taken = new Set();
  const folders = new Set();
  const claim = (file) => {
    taken.add(file);
    const parts = file.split("/");
    for (let i = parts.length - 1; i > 0; i--) {
      folders.add(parts.slice(0, i).join("/"));
    }
  };
  pages.forEach((page) => claim(page.path));
  const published = new Set(taken);
  // an address that differs from a page's only by case is that page on a
  // host that ignores case, which would then send visitors in a circle
  const addresses = new Set(
    items.map((item) => staticPagePath(item.slug).toLowerCase()),
  );
  const free = (file) => {
    const parts = file.split("/");
    if (taken.has(file) || folders.has(file)) {
      return false;
    }
    for (let i = parts.length - 1; i > 0; i--) {
      if (taken.has(parts.slice(0, i).join("/"))) {
        return false;
      }
    }
    return !fs.existsSync(path.join(site.siteDirectory, parts[0]));
  };
  const files = [];
  const rules = [];
  const kept = [];
  for (const entry of redirects) {
    let target = siteRedirects.resolve(items, redirects, entry.from);
    if (target === null) {
      // a page has this address: kept unless its own page can't be seen here
      const item = items.find((i) => String(i.id) === entry.item);
      if (
        entry.url !== undefined ||
        (item && published.has(staticPagePath(item.slug) + "/index.html"))
      ) {
        kept.push(entry);
      }
      continue;
    }
    if (
      target.slug !== undefined &&
      !published.has(staticPagePath(target.slug) + "/index.html")
    ) {
      continue;
    }
    kept.push(entry);
    const from = staticPagePath(entry.from);
    if (from === "" || addresses.has(from.toLowerCase())) {
      continue;
    }
    const external = target.url !== undefined;
    const slug = external ? "" : siteRedirects.encodePath(target.slug);
    const item = external
      ? null
      : items.find((i) => String(i.id) === target.item);
    // /<from> is answered with <from>.html, /<from>/ with its index.html; an
    // old address that ends in .html is that file
    const names = /\.html$/i.test(from)
      ? [from]
      : [from + "/index.html", from + ".html"];
    for (const name of names) {
      if (!free(name)) {
        continue;
      }
      claim(name);
      let to = target.url;
      if (!external) {
        // without a known address, relative to the folder of this file
        to =
          domain !== ""
            ? basePath + "/" + slug
            : (upToSiteRoot(name) || "./") + slug;
      }
      files.push({
        path: name,
        html: redirectPage({
          to,
          canonical:
            external || domain === ""
              ? ""
              : trimTrailingSlashes(domain) + "/" + slug,
          title: (item && item.title) || to,
          lang,
          external,
        }),
        redirect: true,
      });
    }
    // "!" because the page above is a file, which would win over the rule. A
    // ":name" in an address is a placeholder to the host, so it gets no rule
    const rule = (source, to) =>
      rules.push(`${basePath}/${siteRedirects.encodePath(source)} ${to} 301!`);
    if (external) {
      if (!/:[a-z_]/i.test(target.url.replace(/^https?:/i, ""))) {
        rule(from, target.url);
      }
      continue;
    }
    rule(from, basePath + "/" + slug);
    for (const format of names.length > 1 ? PAGE_VARIANT_FORMATS : []) {
      const variant = staticPagePath(target.slug) + "." + format;
      if (published.has(variant) && free(from + "." + format)) {
        rule(`${from}.${format}`, `${basePath}/${slug}.${format}`);
      }
    }
  }
  if (rules.length > 0 && free(HOST_REDIRECTS_FILE)) {
    files.push({ path: HOST_REDIRECTS_FILE, html: rules.join("\n") + "\n" });
  }
  files.push({
    path: REDIRECTS_FILE,
    html: JSON.stringify({ redirects: kept }, null, 2) + "\n",
  });
  return files;
}

/**
 * The alternate formats a rendered page's head links (<link rel="alternate">
 * from getPageAlternateLinkTags, href "<slug>.<format>"), read from the page's
 * own sidecar files: [{ path: "<pagePath>.<format>", html }]. A sidecar that
 * is missing or outside the site is left out, and so is one whose path the
 * site already has a file or folder at.
 */
function pageVariantFiles(site, item, pagePath) {
  const files = [];
  if (
    !site ||
    !site.siteDirectory ||
    !item ||
    typeof item.location !== "string" ||
    typeof site.getPageAlternateLocation !== "function"
  ) {
    return files;
  }
  for (let i = 0; i < PAGE_VARIANT_FORMATS.length; i++) {
    const format = PAGE_VARIANT_FORMATS[i];
    const location = site.getPageAlternateLocation(item.location, format);
    if (!location) {
      continue;
    }
    const source = resolveContainedPath(site.siteDirectory, location);
    const filePath = pagePath + "." + format;
    try {
      if (
        source === false ||
        !fs.lstatSync(source).isFile() ||
        fs.existsSync(path.join(site.siteDirectory, filePath))
      ) {
        continue;
      }
      files.push({ path: filePath, html: fs.readFileSync(source, "utf8") });
    } catch {
      // no sidecar in this format
    }
  }
  return files;
}

module.exports = {
  validStaticCdn,
  deferShellPreloads,
  REMIX_APP,
  SEARCH_ROUTE,
  STATIC_HOST_LIVE_ONLY,
  WEBMCP_FILE,
  OPENAPI_FILE,
  REGION_INDEX_FILE,
  REDIRECTS_FILE,
  MAX_PAGE_BYTES,
  capDrawnWeight,
  lightDrawnPage,
  lightPageTitle,
  remixTerms,
  renderStaticPages,
  staticPagePath,
  staticPageBody,
  staticRouteScript,
};
