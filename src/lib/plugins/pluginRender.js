// The render pipeline (https://github.com/haxtheweb/haxcms-plugins spec/06) over the page output core already builds.
// Core keeps building its own shell (the live page route, static publish); this runs the plugins' render hooks around
// it, in the spec's order, and puts what they return into that shell:
//   render.before                (may answer with a finished document: ctx.respond)
//   render.before.head, render.after.head            head tags go in before </head>
//   render.before.content, render.after.content      the page content core places in the shell
//   render.before.body, render.after.body            body.start right after <body>, body.end before </body>
//   render.after                 the finished document (stages transform, seal, store)
// Mirrored in haxcms-php (lib/plugins/HAXCMSPluginRender.php).
//
// Invariants:
// - with plugins off, no engine, or no active plugin for the site, nothing runs and core's output is used unchanged;
// - a failure in the engine or a plugin never breaks the page: the page is answered as core built it;
// - core uses a stage's result only while it still has the context's shape (head and body lists of strings, content a
//   string); otherwise it keeps what it had before that stage;
// - plugins only add to the shell through these lists; core places them, so a plugin never rewrites core's markup
//   except through render.after, which sees the whole document.
const pluginSystem = require("./pluginSystem.js");

const STAGES = [
  "render.before.head",
  "render.after.head",
  "render.before.content",
  "render.after.content",
  "render.before.body",
  "render.after.body",
];

const isStrings = (v) =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

/** A render context core can use: the shape spec/06 gives it. */
function wellFormed(c) {
  return (
    !!c &&
    typeof c === "object" &&
    isStrings(c.head) &&
    typeof c.content === "string" &&
    !!c.body &&
    isStrings(c.body.start) &&
    isStrings(c.body.end)
  );
}

/** The page as the render context carries it. */
function pageRecord(item) {
  if (!item) {
    return null;
  }
  return {
    id: item.id || null,
    title: item.title || "",
    slug: item.slug || "",
    location: item.location || "",
  };
}

/**
 * Who is looking at a page: the user record plugins get as ctx.user, or null for a visitor. A page view carries no
 * bearer token, so this is the session cookie core checks for itself (signature, expiry, the session store).
 * Security: it only lets a plugin show a signed-in person something else (maintenance-mode lets them through). It is
 * never handed to a plugin as a credential, and a page view with a session is never kept in a cache (responseCache).
 * Mirrored in haxcms-php (HAXCMSPluginRender::pageViewUser).
 */
function pageViewUser(HAXCMS, req) {
  let name;
  try {
    name =
      HAXCMS.isCLI() || HAXCMS.HAXCMS_DISABLE_JWT_CHECKS
        ? "admin"
        : HAXCMS.getRequestAuthenticatedUserName(req);
  } catch {
    name = "";
  }
  return typeof name === "string" && name !== ""
    ? { id: name, name, displayName: name, roles: ["admin"], avatar: null }
    : null;
}

/** The site's theme element name, as the render context carries it. */
function themeOf(site) {
  const m = (site && site.manifest) || {};
  const t = m.metadata && m.metadata.theme;
  return (t && t.element) || "";
}

// A tag's attributes may hold > inside quotes, so the opening <body> tag is matched by skipping quoted strings
const BODY_OPEN = /<body\b(?:[^>"']|"[^"]*"|'[^']*')*>/i;

/** Puts what the plugins added into a finished shell: head tags before </head>, body.start and body.end. */
function splice(html, c) {
  let out = String(html);
  if (c.head.length) {
    const at = out.search(/<\/head\s*>/i);
    const tags = c.head.join("\n");
    out =
      at === -1 ? tags + out : out.slice(0, at) + tags + "\n" + out.slice(at);
  }
  if (c.body.start.length) {
    const m = BODY_OPEN.exec(out);
    const markup = c.body.start.join("\n");
    out = m
      ? out.slice(0, m.index + m[0].length) +
        "\n" +
        markup +
        out.slice(m.index + m[0].length)
      : markup + out;
  }
  if (c.body.end.length) {
    const at = out.toLowerCase().lastIndexOf("</body");
    const markup = c.body.end.join("\n");
    out =
      at === -1
        ? out + markup
        : out.slice(0, at) + markup + "\n" + out.slice(at);
  }
  return out;
}

/** The render context a page's stages start with (spec/06). */
function contextFor(site, item, content, mode) {
  const m = site.manifest;
  const meta = m.metadata || {};
  return {
    site: {
      id: m.id || null,
      name: (meta.site && meta.site.name) || site.name || null,
    },
    page: pageRecord(item),
    theme: themeOf(site),
    mode,
    cacheable: true,
    head: [],
    content: typeof content === "string" ? content : "",
    body: { start: [], end: [] },
    html: null,
  };
}

// the stages that may change a page's content
const CONTENT_STAGES = ["render.before.content", "render.after.content"];

/**
 * Whether a plugin that is on may change page content on this site. Only then does a page name the address of its
 * drawn content (PAGE_CONTENT_META), so any other site keeps reading its page files directly.
 */
async function changesContent(site) {
  if (process.env.HAXCMS_PLUGINS === "off" || !site || !site.manifest) {
    return false;
  }
  try {
    if (!(await pluginSystem.listening(site))) {
      return false;
    }
    const h = await pluginSystem.host(site, { user: null });
    return (
      !!h && CONTENT_STAGES.some((stage) => h.subscribers(stage).length > 0)
    );
  } catch (e) {
    console.warn(`plugin render: ${e && e.message}`);
    return false;
  }
}

/**
 * One page's content as the plugins leave it for a visitor (haxtheweb/issues#3518): the content stages alone, for the
 * front end, which draws a page's content itself on every page change. The page's own content when no plugin runs
 * or one fails.
 */
async function renderContent(site, { item, content, mode }) {
  const own = typeof content === "string" ? content : "";
  if (!item || !(await changesContent(site))) {
    return own;
  }
  try {
    const h = await pluginSystem.host(site, { user: null });
    let c = contextFor(site, item, own, mode);
    for (const stage of CONTENT_STAGES) {
      const r = await h.fire(stage, c);
      if (r && wellFormed(r.subject)) {
        c = r.subject;
      }
    }
    await pluginSystem.settle(h);
    return c.content;
  } catch (e) {
    console.warn(`plugin render: ${e && e.message}`);
    return own;
  }
}

// the meta tag that names where a page's drawn content is, {id} standing for the page's id (spec/07 8.3)
const PAGE_CONTENT_META = "hax-plugin-content";
const PAGE_CONTENT_ADDRESS = "x/api/v1/plugins/content.html?page={id}";

/**
 * Runs render.before and the head, content and body stages for one page.
 * @param {object} site the HAXCMSSite
 * @param {{ item: object, content: string, mode: "dynamic"|"preview"|"publish", user?: object|null }} page
 * @returns {Promise<null | { respond: string, status: number } | { content: string, finish: (html: string) => Promise<string> }>}
 *   null when no plugin runs (use core's output as it is); { respond } when a plugin answered with a finished
 *   document; otherwise the content to place in the shell and finish(html), which puts the head and body additions
 *   into the finished shell and runs render.after.
 */
async function start(
  site,
  { item, content, mode, user = null, noPage = false },
) {
  if (
    process.env.HAXCMS_PLUGINS === "off" ||
    !site ||
    !site.manifest ||
    (!item && !noPage)
  ) {
    return null;
  }
  try {
    if (!(await pluginSystem.listening(site))) {
      return null;
    }
    const h = await pluginSystem.host(site, { user });
    if (!h) {
      return null;
    }
    let c = contextFor(site, item, content, mode);
    const before = await h.fire("render.before", c);
    if (before && typeof before.respond === "string") {
      await pluginSystem.settle(h);
      return { respond: before.respond, status: before.status || 200 };
    }
    if (before && wellFormed(before.subject)) {
      c = before.subject;
    }
    for (const stage of STAGES) {
      const r = await h.fire(stage, c);
      if (r && wellFormed(r.subject)) {
        c = r.subject;
      }
    }
    return {
      content: c.content,
      async finish(html) {
        try {
          const done = { ...c, html: splice(html, c) };
          const r = await h.fire("render.after", done);
          await pluginSystem.settle(h);
          return r && r.subject && typeof r.subject.html === "string"
            ? r.subject.html
            : done.html;
        } catch (e) {
          console.warn(`plugin render.after: ${e && e.message}`);
          return splice(html, c);
        }
      },
    };
  } catch (e) {
    console.warn(`plugin render: ${e && e.message}`);
    return null;
  }
}

module.exports = {
  start,
  splice,
  pageViewUser,
  changesContent,
  renderContent,
  PAGE_CONTENT_META,
  PAGE_CONTENT_ADDRESS,
  STAGES,
};
