/**
 * Notifications for the workbench bell (haxtheweb/issues#3172).
 *
 * One list, many sources. Core registers its own sources here (page check
 * status of your sites, the release welcome, today's tip) and anything
 * else adds to the same list with registerNotificationSource: the logging
 * plugin ("100 errors in the last 24 hours"), long-running jobs
 * (haxtheweb/issues#3460), and plugins in general once the plugin platform
 * maps its notification contract onto this hook.
 *
 * Invariants:
 * - A source only says what to show. Every item is checked and normalized
 *   here: known kinds and severities, bounded text, an id namespaced by the
 *   source that made it, and an action that is either a same-origin path or
 *   an http(s) URL, or a named front-end program. Anything else is dropped,
 *   never passed through.
 * - A source that throws or times out loses only its own items; the rest
 *   of the list still answers.
 * - Dismissals are not stored here: the front end keeps them in
 *   user-scaffold (haxtheweb/issues#3459), keyed by id and fingerprint, so a
 *   source changes `fingerprint` when an item should come back after being
 *   dismissed (a site that needed review now needs a fix).
 * - What's New and tips are read from app-hax's lib/whats-new in the local
 *   build; those files never carry a version. The release welcome adds the
 *   running version only in this authenticated response.
 *
 * Mirrors haxcms-php lib/Notifications.php.
 */
const fs = require("fs");
const path = require("path");
const pageCheckStatus = require("./pageCheckStatus.js");

const KINDS = ["status", "announcement", "tip", "job"];
const SEVERITIES = ["error", "warning", "info"];
const DISMISS = ["snooze", "forever", "never"];
const JOB_STATES = ["working", "done", "failed"];
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SOURCE_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const ICON = /^[a-z0-9-]+:[a-z0-9-]+$/;
const PROGRAM = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const I18N_KEY = /^[A-Za-z][A-Za-z0-9.]{0,63}$/;
const MAX_TITLE = 120;
const MAX_DESCRIPTION = 400;
const MAX_ITEMS_PER_SOURCE = 50;
const SOURCE_TIMEOUT_MS = 2000;

/** whats-new data in the local build, relative to build/es6/node_modules */
const WHATS_NEW_FILE = "@haxtheweb/app-hax/lib/whats-new/whats-new.json";
const TIPS_FILE = "@haxtheweb/app-hax/lib/whats-new/tips.json";

const sources = new Map();

/**
 * Add a source of notifications. `fn(ctx)` returns (or resolves to) an
 * array of items: { id, kind, severity, title, description, icon,
 * fingerprint, dismiss, counts, toast, action, i18n, job }. i18n is
 * { title?, description?, params }: client string keys shown in place of
 * the English title or description, filled with params. ctx is
 * { HAXCMS, user, now }. Registering an id again replaces that source.
 * @param {string} id lowercase, dotted: core.pageCheck, log, waypoint
 * @param {Function} fn
 */
function registerNotificationSource(id, fn) {
  if (!SOURCE_ID.test(String(id || "")) || typeof fn !== "function") {
    throw new Error("registerNotificationSource needs an id and a function");
  }
  if (id === "core" || id.startsWith("core.")) {
    throw new Error("core.* notification sources are reserved");
  }
  sources.set(id, fn);
}

function unregisterNotificationSource(id) {
  sources.delete(id);
}

function text(value, max) {
  if (typeof value !== "string" && typeof value !== "number") {
    return "";
  }
  const s = String(value).trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/** a same-origin path or an http(s) URL; anything else is refused */
function safeHref(href) {
  if (typeof href !== "string") {
    return null;
  }
  const h = href.trim();
  if (h.startsWith("/") && !h.startsWith("//") && !h.startsWith("/\\")) {
    return h;
  }
  if (/^https?:\/\/[^\s]+$/i.test(h)) {
    return h;
  }
  return null;
}

function normalizeAction(action) {
  if (!action || typeof action !== "object") {
    return null;
  }
  if (action.type === "link") {
    const href = safeHref(action.href);
    return href ? { type: "link", href } : null;
  }
  if (
    action.type === "program" &&
    typeof action.program === "string" &&
    PROGRAM.test(action.program)
  ) {
    const args = {};
    if (action.args && typeof action.args === "object") {
      for (const [k, v] of Object.entries(action.args)) {
        if (
          /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(k) &&
          (typeof v === "string" || typeof v === "number" || v === true)
        ) {
          args[k] = typeof v === "string" ? text(v, 200) : v;
        }
      }
    }
    return { type: "program", program: action.program, args };
  }
  return null;
}

/** { title?: key, description?: key, params } naming client strings */
function normalizeI18n(i18n) {
  if (!i18n || typeof i18n !== "object") {
    return null;
  }
  const out = {};
  for (const part of ["title", "description"]) {
    if (typeof i18n[part] === "string" && I18N_KEY.test(i18n[part])) {
      out[part] = i18n[part];
    }
  }
  if (!out.title && !out.description) {
    return null;
  }
  const params = {};
  if (i18n.params && typeof i18n.params === "object") {
    for (const [k, v] of Object.entries(i18n.params)) {
      if (/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(k)) {
        if (typeof v === "number" && Number.isFinite(v)) {
          params[k] = v;
        } else if (typeof v === "string") {
          params[k] = text(v, 200);
        }
      }
    }
  }
  out.params = params;
  return out;
}

/**
 * One item from a source, made safe; null when it can't be shown
 * @param {string} source
 * @param {object} raw
 */
function normalizeItem(source, raw) {
  if (
    !raw ||
    typeof raw !== "object" ||
    typeof raw.id !== "string" ||
    !ID.test(raw.id)
  ) {
    return null;
  }
  const title = text(raw.title, MAX_TITLE);
  if (!title) {
    return null;
  }
  const kind = KINDS.includes(raw.kind) ? raw.kind : "status";
  const item = {
    id: `${source}/${raw.id}`,
    source,
    kind,
    severity: SEVERITIES.includes(raw.severity) ? raw.severity : "info",
    title,
    description: text(raw.description, MAX_DESCRIPTION),
    icon: typeof raw.icon === "string" && ICON.test(raw.icon) ? raw.icon : "",
    fingerprint: text(raw.fingerprint, 200),
    dismiss: DISMISS.includes(raw.dismiss) ? raw.dismiss : "snooze",
    counts: typeof raw.counts === "boolean" ? raw.counts : kind !== "tip",
    toast: raw.toast === true,
    action: normalizeAction(raw.action),
  };
  const i18n = normalizeI18n(raw.i18n);
  if (i18n) {
    item.i18n = i18n;
  }
  if (kind === "job" && raw.job && typeof raw.job === "object") {
    const job = {
      state: JOB_STATES.includes(raw.job.state) ? raw.job.state : "working",
    };
    const step = text(raw.job.step, MAX_TITLE);
    if (step) {
      job.step = step;
    }
    const progress = Number(raw.job.progress);
    if (Number.isFinite(progress)) {
      job.progress = Math.min(1, Math.max(0, progress));
    }
    item.job = job;
  }
  return item;
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const SEVERITY_RANK = { error: 0, warning: 1, info: 2 };

/**
 * Every source's items, normalized; worst first, then in source order
 * @param {{HAXCMS: object, user?: string, now?: Date}} ctx
 */
async function collectNotifications(ctx) {
  registerCoreSources();
  const out = [];
  const seen = new Set();
  for (const [source, fn] of sources) {
    let raw;
    try {
      raw = await withTimeout(Promise.resolve(fn(ctx)), SOURCE_TIMEOUT_MS);
    } catch (e) {
      // a broken source costs only its own items
      console.warn(`notifications: source ${source} failed: ${e.message}`);
      continue;
    }
    if (!Array.isArray(raw)) {
      continue;
    }
    for (const r of raw.slice(0, MAX_ITEMS_PER_SOURCE)) {
      const item = normalizeItem(source, r);
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        out.push(item);
      }
    }
  }
  return out
    .map((item, i) => ({ item, i }))
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.item.severity] - SEVERITY_RANK[b.item.severity] ||
        a.i - b.i,
    )
    .map(({ item }) => item);
}

/** a JSON file from the local build, or null */
function readBuildJson(HAXCMS, rel) {
  const file =
    HAXCMS && typeof HAXCMS.localBuildFile === "function"
      ? HAXCMS.localBuildFile(rel)
      : null;
  if (!file) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** the newest release's What's New entries, or null */
function latestRelease(HAXCMS) {
  const data = readBuildJson(HAXCMS, WHATS_NEW_FILE);
  if (!data || !Array.isArray(data.releases) || !data.releases.length) {
    return null;
  }
  const release = data.releases[0];
  if (!release || !Array.isArray(release.items) || !release.items.length) {
    return null;
  }
  return {
    types: Array.isArray(data.types) ? data.types : [],
    release: { uuid: String(release.uuid || ""), items: release.items },
  };
}

/** the tip pool, or null */
function tipPool(HAXCMS) {
  const data = readBuildJson(HAXCMS, TIPS_FILE);
  if (!data || !Array.isArray(data.items) || !data.items.length) {
    return null;
  }
  return {
    types: Array.isArray(data.types) ? data.types : [],
    items: data.items,
  };
}

/**
 * Today's tip: FNV-1a of "<UTC day>:" over the pool, the same for everyone
 * all day (as the announcements plugin picks it)
 */
function tipOfTheDay(items, now = new Date()) {
  if (!Array.isArray(items) || !items.length) {
    return null;
  }
  const key = `${now.toISOString().slice(0, 10)}:`;
  let h = 0x811c9dc5;
  for (const byte of Buffer.from(key, "utf8")) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return items[h % items.length];
}

/** core: page check findings on your sites (the same roll-up as listSites) */
function pageCheckSource(ctx) {
  const HAXCMS = ctx.HAXCMS;
  const dir = path.join(HAXCMS.HAXCMS_ROOT, HAXCMS.sitesDirectory);
  if (!fs.existsSync(dir)) {
    return [];
  }
  const items = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (name.startsWith(".")) {
      continue;
    }
    let site;
    try {
      site = JSON.parse(fs.readFileSync(path.join(dir, name, "site.json")));
    } catch {
      continue;
    }
    if (!site || typeof site !== "object" || !site.id) {
      continue;
    }
    const summary = pageCheckStatus.summarize(
      pageCheckStatus.readRecord(HAXCMS.configDirectory, site.id),
      site.items,
    );
    if (!summary || (summary.state !== "fix" && summary.state !== "check")) {
      continue;
    }
    const fix = summary.state === "fix";
    const count = fix ? summary.fix : summary.check;
    items.push({
      id: `site.${site.id}`,
      kind: "status",
      severity: fix ? "error" : "warning",
      icon: fix ? "icons:error" : "icons:warning",
      title: site.title || name,
      description: fix
        ? `Page check: ${count} to fix`
        : `Page check: ${count} to review`,
      i18n: {
        description: fix ? "pageCheckFix" : "pageCheckReview",
        params: { count },
      },
      // dismissed reviews come back if they turn into fixes
      fingerprint: summary.state,
      dismiss: "snooze",
      action: {
        type: "link",
        href: `${HAXCMS.basePath}${HAXCMS.sitesDirectory}/${name}/`,
      },
    });
  }
  return items;
}

/** core: "Welcome to HAX <version>", until you dismiss it */
async function releaseSource(ctx) {
  const latest = latestRelease(ctx.HAXCMS);
  if (!latest || !latest.release.uuid) {
    return [];
  }
  let version = null;
  try {
    version = await ctx.HAXCMS.getHAXCMSVersion();
  } catch {
    version = null;
  }
  version = version ? String(version).trim() : "";
  return [
    {
      id: `welcome.${latest.release.uuid}`,
      kind: "announcement",
      severity: "info",
      icon: "icons:stars",
      title: version ? `Welcome to HAX ${version}` : "Welcome to HAX",
      description: "See what's new in this release",
      i18n: {
        title: version ? "releaseWelcome" : "releaseWelcomeNoVersion",
        description: "releaseWelcomeDescription",
        params: version ? { version } : {},
      },
      dismiss: "forever",
      action: { type: "program", program: "whatsNew" },
    },
  ];
}

/** core: today's tip, always there and never counted */
function tipSource(ctx) {
  const pool = tipPool(ctx.HAXCMS);
  const tip = pool ? tipOfTheDay(pool.items, ctx.now || new Date()) : null;
  if (!tip || !tip.label) {
    return [];
  }
  return [
    {
      id: "tip-of-the-day",
      kind: "tip",
      severity: "info",
      icon: "icons:lightbulb-outline",
      title: "Tip of the day",
      description: tip.label,
      i18n: { title: "tipOfTheDay" },
      dismiss: "never",
      counts: false,
      action: {
        type: "program",
        program: "tips",
        args: { uuid: String(tip.uuid || "") },
      },
    },
  ];
}

let coreRegistered = false;
function registerCoreSources() {
  if (coreRegistered) {
    return;
  }
  coreRegistered = true;
  // registered first, so a plugin can't take a core id
  const plugins = [...sources];
  sources.clear();
  sources.set("core.page-check", pageCheckSource);
  sources.set("core.release", releaseSource);
  sources.set("core.tips", tipSource);
  for (const [id, fn] of plugins) {
    if (!sources.has(id)) {
      sources.set(id, fn);
    }
  }
}

module.exports = {
  registerNotificationSource,
  unregisterNotificationSource,
  collectNotifications,
  normalizeItem,
  latestRelease,
  tipPool,
  tipOfTheDay,
  WHATS_NEW_FILE,
  TIPS_FILE,
};
