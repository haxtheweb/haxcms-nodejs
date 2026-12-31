"use strict";

// Plugin front ends in static copies (haxtheweb/issues#3513; haxcms-plugins
// spec/07 8.2 item 4). A static copy (site:build-static, haxcms-browser's
// packer) has no API, so the live page's plugin registry
// (x/api/v1/plugins/elements.json) and asset route answer nothing there.
//
// Invariants:
// - a plugin's front-end files go into a static copy only when it is enabled
//   for the site (active, or on and inactive), staticCapable (spec/02, plugin level; no per-element
//   override) and one of its block elements is used in a published page's
//   content, or draws a saved view shown there; everything else is left out;
// - the files go to files/haxcms-managed/plugins/<id>/ with a registry.json
//   beside them whose entries are relative to it ("./<id>/<file>"), so the
//   copy works on any host; wc-autoload resolves them against the registry's
//   own URL under the same-origin rule;
// - what those blocks track (spec/07 Element roles) goes beside it as
//   xapi.json, from active plugins only, as the live site answers it;
// - only text files under the plugin's frontend/dist are copied (the only
//   place assets are served from), each under a size cap, never a path with
//   ".." or outside the folder; nothing is written here: callers write the
//   entries renderStaticPages returns;
// - a block of an active plugin that is not staticCapable is replaced in the
//   static page by a standard notice that it needs the live site (a link to
//   the live page when the caller knows the live site's address); the copy
//   still publishes, and staticPluginReport names the pages first so the
//   publish step can warn. A build from the site's folder alone, which cannot
//   know that such a plugin is on, does the same for one that is installed;
// - with plugins off, no engine or no active plugin, nothing changes.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pluginSystem = require("./pluginSystem.js");
const { localizedTitle } = require("./pluginLocales.js");
const sitePluginList = require("./sitePluginList.js");
const NOTICE = require("../shared/live-only-notice.json");

const MANAGED_DIR = "files/haxcms-managed/plugins";
const REGISTRY_FILE = MANAGED_DIR + "/registry.json";
// what the blocks the copy carries track, for learner progress
const XAPI_FILE = MANAGED_DIR + "/xapi.json";
// a page's content as the plugins and the notices leave it, {id} the page's id
const PAGE_CONTENT_FILE = "files/haxcms-managed/page-content/{id}.html";
const TEXT_EXT = /\.(m?js|css|json|map|svg|html|txt|md)$/i;
// a block's settings labels in other languages: only the editor asks for them
const EDITOR_LABELS = /\.haxProperties\.[A-Za-z-]+\.json$/;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 200;
const TAG = /^[a-z][a-z0-9]*-[a-z0-9-]*$/;

const EMPTY = Object.freeze({ carried: [], liveOnly: [] });

function escapeHtml(value = "") {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Does this markup use the element (an opening tag of it)? */
function uses(markup, tag) {
  return new RegExp("<" + tag + "(?=[\\s/>])", "i").test(String(markup));
}

/**
 * The tag of the element that draws each saved view this markup shows, when a
 * plugin's own does (haxtheweb/issues#3595). It is inside site-view, so the
 * markup never names it: the file the views plugin wrote for the copy does.
 */
function viewDisplays(site, markup) {
  const text = String(markup);
  const out = [];
  if (!uses(text, "site-view")) {
    return out;
  }
  for (const [, id] of text.matchAll(
    /\sview=["']?([0-9a-f]{8}-[0-9a-f-]{27})/gi,
  )) {
    try {
      const { view } = JSON.parse(
        fs.readFileSync(
          path.join(site.siteDirectory, `views-${id.toLowerCase()}.json`),
          "utf8",
        ),
      );
      const tag = view && view.element && view.element.tag;
      if (typeof tag === "string" && TAG.test(tag)) {
        out.push(tag);
      }
    } catch {
      // no file: the view shows nothing in the copy either
    }
  }
  return out;
}

/** Every text file under dir (relative paths, sorted), within the caps. */
function textFiles(dir) {
  const out = [];
  const walk = (rel) => {
    if (out.length >= MAX_FILES) {
      return;
    }
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name.startsWith(".") || out.length >= MAX_FILES) {
        continue;
      }
      const child = rel === "" ? e.name : rel + "/" + e.name;
      if (e.isDirectory()) {
        walk(child);
      } else if (
        e.isFile() &&
        TEXT_EXT.test(e.name) &&
        !EDITOR_LABELS.test(e.name)
      ) {
        const full = path.join(dir, child);
        try {
          if (fs.statSync(full).size <= MAX_FILE_BYTES) {
            out.push(child);
          }
        } catch {
          // gone or unreadable: left out
        }
      }
    }
  };
  walk("");
  return out;
}

/** The published pages' content, read once: [{ item, content }]. */
async function publishedContent(site) {
  // lazy require: siteRouteUtils requires HAXCMS.js
  const { isItemPublished } = require("../../siteRoutes/v1/siteRouteUtils.js");
  const out = [];
  const items =
    site && site.manifest && Array.isArray(site.manifest.items)
      ? site.manifest.items
      : [];
  for (const item of items) {
    if (!item || !isItemPublished(item)) {
      continue;
    }
    let content = "";
    try {
      content = (await site.getPageContent(item)) || "";
    } catch {
      content = "";
    }
    out.push({ item, content });
  }
  return out;
}

/**
 * Which active plugins a static copy carries and which need the live site,
 * with the block tags each placed: { carried: [{ id, version, title, dir,
 * tags: { tag: elementPath }, xapi: { tag: entry } }], liveOnly: [{ id, title, tags: [tag],
 * pages: [slug] }] }. Never throws.
 */
async function staticPluginPlan(site, pages = null) {
  try {
    if (
      process.env.HAXCMS_PLUGINS === "off" ||
      !site ||
      !site.manifest ||
      !(await pluginSystem.engineAvailable())
    ) {
      return EMPTY;
    }
    const h = await pluginSystem.host(site, { user: null });
    if (!h || !Array.isArray(h.plugins)) {
      return EMPTY;
    }
    const entries = {};
    for (const e of h.registry()) {
      entries[e.id] = e;
    }
    const read = pages || (await publishedContent(site));
    const drawn = new Set(
      read.flatMap((page) => viewDisplays(site, page.content)),
    );
    // by tag, for the plugins that are on; the address only fills in URLs this doesn't use
    const tracks = h.frontEnd("https://localhost/").xapi || {};
    const carried = [];
    const liveOnly = [];
    const ownListOnly = sitePluginList.readsSiteLists();
    for (const p of h.plugins) {
      // enabled for the site: running, or on and waiting (inactive), as the
      // live page's registry still names its elements
      const entry = entries[p.id] || {};
      const on = p.status === "active" || p.status === "inactive";
      // a build from the site's folder alone: the site's own list says what is
      // on, and it only ever names staticCapable plugins, so nothing here can
      // tell that the others are. Their blocks get the notice, never a hole
      const unlisted =
        p.status === "available" && entry.staticCapable !== true && ownListOnly;
      if (!on && !unlisted) {
        continue;
      }
      const blocks = h
        .elements(p)
        .filter(
          (e) =>
            e &&
            e.role === "block" &&
            TAG.test(String(e.tag || "")) &&
            typeof e.path === "string",
        );
      // a display whose plugin needs the live site is left out with no notice:
      // the view is a list there, so nothing is missing from the page
      const used = blocks.filter(
        (e) =>
          (entry.staticCapable === true && drawn.has(e.tag)) ||
          read.some((page) => uses(page.content, e.tag)),
      );
      if (!used.length) {
        continue;
      }
      const title = (p.manifest && p.manifest.title) || p.id;
      if (entry.staticCapable === true) {
        const tags = {};
        used.forEach((e) => {
          tags[e.tag] = e.path;
        });
        carried.push({
          id: p.id,
          version: (p.manifest && p.manifest.version) || "",
          title,
          dir: p.dir,
          tags,
          xapi: Object.fromEntries(
            Object.keys(tags)
              .filter((tag) => p.status === "active" && tracks[tag])
              .map((tag) => [tag, tracks[tag]]),
          ),
        });
      } else {
        liveOnly.push({
          id: p.id,
          title,
          manifest: p.manifest,
          dir: p.dir,
          tags: used.map((e) => e.tag),
          pages: read
            .filter((page) => used.some((e) => uses(page.content, e.tag)))
            .map((page) => String(page.item.slug || page.item.id || "")),
        });
      }
    }
    return { carried, liveOnly };
  } catch (e) {
    console.warn(`static plugins: ${e && e.message}`);
    return EMPTY;
  }
}

/**
 * What a static copy writes for the carried plugins: their frontend/dist
 * files and the registry beside them, as renderStaticPages entries
 * ({ path, html }), plus metadata [{ id, version, assetsHash }].
 */
function staticPluginFiles(plan) {
  const files = [];
  const registry = {};
  const xapi = {};
  const metadata = [];
  for (const p of plan.carried) {
    const dist = path.join(p.dir, "frontend", "dist");
    const hash = crypto.createHash("sha256");
    const copied = [];
    for (const rel of textFiles(dist)) {
      if (rel.split("/").includes("..")) {
        continue;
      }
      let text;
      try {
        text = fs.readFileSync(path.join(dist, rel), "utf8");
      } catch {
        continue;
      }
      hash.update(rel + "\0" + text + "\0");
      copied.push(rel);
      files.push({ path: `${MANAGED_DIR}/${p.id}/${rel}`, html: text });
    }
    for (const [tag, elementPath] of Object.entries(p.tags)) {
      const rel = String(elementPath).replace(/^frontend\/dist\//, "");
      if (rel !== elementPath && copied.includes(rel)) {
        registry[tag] = `./${p.id}/${rel}`;
        if (p.xapi && p.xapi[tag]) {
          xapi[tag] = p.xapi[tag];
        }
      }
    }
    metadata.push({
      id: p.id,
      version: p.version,
      assetsHash: hash.digest("hex"),
    });
  }
  const writeMap = (file, map) => {
    if (!Object.keys(map).length) {
      return false;
    }
    const sorted = {};
    Object.keys(map)
      .sort()
      .forEach((tag) => {
        sorted[tag] = map[tag];
      });
    files.push({ path: file, html: JSON.stringify(sorted, null, 2) + "\n" });
    return true;
  };
  const hasRegistry = writeMap(REGISTRY_FILE, registry);
  const hasXapi = writeMap(XAPI_FILE, xapi);
  return { files, hasRegistry, hasXapi, metadata };
}

/**
 * The notice's words in the site's language ("pt-BR", then "pt"), else in
 * English: { lang, needs, view }.
 */
function noticeWords(lang) {
  const asked = String(lang || "en")
    .toLowerCase()
    .replace(/_/g, "-");
  const code = [asked, asked.split("-")[0]].find((one) =>
    Object.hasOwn(NOTICE, one),
  );
  return { lang: code || "en", ...NOTICE[code || "en"] };
}

/** The notice that stands where a live-only block was. */
function liveOnlyNotice(plugin, liveUrl, lang = "en") {
  const words = noticeWords(lang);
  const link =
    typeof liveUrl === "string" && /^https?:\/\//i.test(liveUrl)
      ? ` <a href="${escapeHtml(liveUrl)}">${escapeHtml(words.view)}</a>`
      : "";
  // English on a page in a language with no translation says so (WCAG 3.1.2)
  const spoken =
    words.lang === "en" && !/^en\b/i.test(String(lang || "en"))
      ? ' lang="en"'
      : "";
  return (
    `<div class="haxcms-live-only" role="note" data-plugin="${escapeHtml(plugin.id)}"${spoken}` +
    ' style="border:var(--ddd-border-sm,1px solid) var(--ddd-theme-default-limestoneGray,#a2aaad);' +
    "border-radius:var(--ddd-radius-sm,4px);padding:var(--ddd-spacing-3,12px);" +
    'margin:var(--ddd-spacing-3,12px) 0">' +
    `${escapeHtml(words.needs).replace("{title}", () => escapeHtml(localizedTitle(plugin, lang) || plugin.title))}${link}` +
    "</div>"
  );
}

/**
 * Page content with each block of a live-only plugin replaced by the notice.
 * Custom elements always close, so an element is its open tag through the
 * first matching close tag.
 */
function withLiveOnlyNotices(content, plan, liveUrl = "", lang = "en") {
  let out = String(content || "");
  for (const p of plan.liveOnly) {
    for (const tag of p.tags) {
      out = replaceElements(out, tag, liveOnlyNotice(p, liveUrl, lang));
    }
  }
  return out;
}

/** Each <tag ...>...</tag> in markup replaced by `markup`, scanned once (no backtracking regex). */
function replaceElements(markup, tag, replacement) {
  const lower = markup.toLowerCase();
  const open = "<" + tag;
  const close = "</" + tag;
  let out = "";
  let from = 0;
  while (from < markup.length) {
    let at = lower.indexOf(open, from);
    // only the tag itself, not a longer name that starts with it
    while (at !== -1 && !/[\s/>]/.test(lower.charAt(at + open.length))) {
      at = lower.indexOf(open, at + open.length);
    }
    if (at === -1) {
      break;
    }
    let end = lower.indexOf(close, at + open.length);
    while (end !== -1 && !/[\s>]/.test(lower.charAt(end + close.length))) {
      end = lower.indexOf(close, end + close.length);
    }
    if (end === -1) {
      break;
    }
    const gt = lower.indexOf(">", end + close.length);
    if (gt === -1) {
      break;
    }
    out += markup.slice(from, at) + replacement;
    from = gt + 1;
  }
  return out + markup.slice(from);
}

/** The meta tag a static page names what its plugin blocks track with. */
function xapiMeta(basePath, known) {
  const href = known ? `${basePath}/${XAPI_FILE}` : XAPI_FILE;
  return `<meta name="hax-plugin-xapi" content="${escapeHtml(href)}">`;
}

/** The meta tag a static page names its plugin registry with. */
function registryMeta(basePath, known) {
  const href = known ? `${basePath}/${REGISTRY_FILE}` : REGISTRY_FILE;
  return `<meta name="hax-plugin-registry" content="${escapeHtml(href)}">`;
}

/**
 * The file a static copy writes a page's drawn content to, or "" for an id
 * that is no plain file name (its page is then drawn from its own file).
 */
function pageContentFile(item) {
  const id = item && item.id ? String(item.id) : "";
  return /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(id)
    ? PAGE_CONTENT_FILE.replace("{id}", id)
    : "";
}

/**
 * What a publish should tell the author first (haxtheweb/issues#3513):
 * { carried: [ids], liveOnly: [{ id, title, pages: [slugs] }] }, and
 * metadata, [{ id, version, assetsHash }]: what the copy's own site.json says
 * it carries (metadata.pluginAssets, haxcms-plugins spec/07 8.2 item 4).
 */
async function staticPluginReport(site) {
  const plan = await staticPluginPlan(site);
  return {
    carried: plan.carried.map((p) => p.id),
    metadata: staticPluginFiles(plan).metadata,
    liveOnly: plan.liveOnly.map((p) => ({
      id: p.id,
      title: p.title,
      pages: p.pages,
    })),
  };
}

module.exports = {
  MANAGED_DIR,
  REGISTRY_FILE,
  staticPluginPlan,
  staticPluginFiles,
  staticPluginReport,
  withLiveOnlyNotices,
  liveOnlyNotice,
  registryMeta,
  xapiMeta,
  XAPI_FILE,
  pageContentFile,
  PAGE_CONTENT_FILE,
};
