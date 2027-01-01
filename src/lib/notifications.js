/**
 * Notifications for the workbench bell (haxtheweb/issues#3172).
 *
 * One list, many sources. Core has its own sources (your long-running
 * jobs, page check status of your sites, the release welcome, today's tip);
 * plugins add to the same
 * list through the plugin platform's hooks (lib/plugins/pluginSystem.js):
 * notifications.before.read may drop a core source and
 * notifications.after.read may add or remove items (the logging plugin's
 * "100 errors in the last 24 hours").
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
 * - What's New and tips merge from layers of plain JSON, later layers
 *   replacing earlier ones by uuid: core (app-hax's lib/whats-new in the
 *   local build), this backend's own (coreConfig/entities/notifications),
 *   this install's (_config/entities/notifications), then plugins through
 *   announcements.before.read (which layers) and announcements.after.read
 *   (drop or add entries where a runtime differs, as haxcms-browser's
 *   plugin does). Entries from every layer, and from every plugin, get the
 *   same checks. None of these carry a version; the release welcome adds
 *   the running version only in this authenticated response.
 *
 * Mirrors haxcms-php lib/Notifications.php.
 */
const fs = require("fs");
const path = require("path");
const pageCheckStatus = require("./pageCheckStatus.js");
const { singleSiteFolder } = require("./singleSite.js");
const insightsStore = require("./insightsStore.js");
const linkRecord = require("./linkRecord.js");
const pluginSystem = require("./plugins/pluginSystem.js");

const KINDS = ["status", "announcement", "tip", "job"];
const SEVERITIES = ["error", "warning", "info"];
const DISMISS = ["snooze", "forever", "never"];
const JOB_STATES = ["working", "done", "failed"];
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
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
  const core = coreSources();
  // a plugin may leave out a core source (notifications.before.read)
  const asked = await pluginSystem.fire(
    "notifications.before.read",
    { sources: [...core.keys()] },
    {
      HAXCMS: ctx.HAXCMS,
      user: ctx.user ? { name: ctx.user } : null,
      now: ctx.now,
      check: (next, pluginId, previous) =>
        next && Array.isArray(next.sources)
          ? {
              sources: previous.sources.filter((id) =>
                next.sources.includes(id),
              ),
            }
          : previous,
    },
  );
  const out = [];
  const seen = new Set();
  for (const source of asked.sources) {
    const fn = core.get(source);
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
  // plugins add or remove items (notifications.after.read); what they add
  // is checked like any source's and namespaced by the plugin's id
  const after = await pluginSystem.fire(
    "notifications.after.read",
    { items: out },
    {
      HAXCMS: ctx.HAXCMS,
      user: ctx.user ? { name: ctx.user } : null,
      now: ctx.now,
      check: checkPluginItems,
    },
  );
  return after.items
    .map((item, i) => ({ item, i }))
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.item.severity] - SEVERITY_RANK[b.item.severity] ||
        a.i - b.i,
    )
    .map(({ item }) => item);
}

/**
 * What a notifications.after.read subscriber returned, made safe: items
 * core already had stay exactly as they were (matched by id), anything new
 * is normalized as the plugin's own (id "<plugin>/<id>"), at most
 * MAX_ITEMS_PER_SOURCE of them; anything else keeps the previous list
 */
function checkPluginItems(next, pluginId, previous) {
  if (!next || !Array.isArray(next.items)) {
    return previous;
  }
  const had = new Map(previous.items.map((i) => [i.id, i]));
  const items = [];
  const seen = new Set();
  let added = 0;
  for (const raw of next.items) {
    let item = raw && had.has(raw.id) ? had.get(raw.id) : null;
    if (!item) {
      if (added >= MAX_ITEMS_PER_SOURCE) {
        continue;
      }
      item = normalizeItem(pluginId, raw);
      added++;
    }
    if (item && !seen.has(item.id)) {
      seen.add(item.id);
      items.push(item);
    }
  }
  return { items };
}

/** a JSON file from the local build, or null */
function readBuildJson(HAXCMS, rel) {
  const file = buildFile(HAXCMS, rel);
  return file ? readJson(file) : null;
}

/**
 * A file in the local build: the HAXcms root's build, its src/public build,
 * then this package's own public build (the places HAXCMSSite.localBuildFile
 * looks, without a site). The system HAXCMS has no localBuildFile of its
 * own; one that does (a test) is asked instead. Mirrors haxcms-php
 * Notifications::buildFile.
 */
function buildFile(HAXCMS, rel) {
  if (HAXCMS && typeof HAXCMS.localBuildFile === "function") {
    return HAXCMS.localBuildFile(rel);
  }
  const buildRel = path.join("build/es6/node_modules", rel);
  const root = HAXCMS && HAXCMS.HAXCMS_ROOT ? String(HAXCMS.HAXCMS_ROOT) : "";
  const candidates = root
    ? [path.join(root, buildRel), path.join(root, "src/public", buildRel)]
    : [];
  candidates.push(path.join(__dirname, "..", "public", buildRel));
  return candidates.find((file) => fs.existsSync(file)) || null;
}

function readJson(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

/** every *.json in a folder, by file name; [] when there is none */
function readLayerDir(dir) {
  if (!dir || !fs.existsSync(dir)) {
    return [];
  }
  let names = [];
  try {
    names = fs
      .readdirSync(dir)
      .filter((n) => /^[A-Za-z0-9._-]+\.json$/.test(n));
  } catch {
    return [];
  }
  return names
    .sort()
    .map((n) => readJson(path.join(dir, n)))
    .filter(Boolean);
}

/** a What's New or tip entry another layer may add: checked, never trusted */
function normalizeEntry(e, core) {
  if (
    !e ||
    typeof e !== "object" ||
    typeof e.uuid !== "string" ||
    !ID.test(e.uuid) ||
    typeof e.type !== "string" ||
    !text(e.label, MAX_TITLE)
  ) {
    return null;
  }
  const out = {
    uuid: e.uuid,
    slug: typeof e.slug === "string" ? text(e.slug, 100) : e.uuid,
    kind: e.kind === "tip" ? "tip" : "update",
    type: e.type,
    label: text(e.label, MAX_TITLE),
    description: text(e.description, MAX_DESCRIPTION),
  };
  const v = e.visual;
  if (v && typeof v === "object" && v.mode === "screenshot") {
    const visual = { mode: "screenshot", alt: text(v.alt, 300) };
    // a file in app-hax's lib/whats-new/visuals, or (outside core) a URL
    if (
      typeof v.file === "string" &&
      /^[a-z0-9][a-z0-9-]*\.(webp|png|jpg|svg)$/.test(v.file)
    ) {
      visual.file = v.file;
    }
    const src = core ? null : safeHref(v.src);
    if (src) {
      visual.src = src;
    }
    if (visual.file || visual.src) {
      out.visual = visual;
    }
  } else if (v && typeof v === "object" && v.mode === "element") {
    if (
      typeof v.tag === "string" &&
      /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(v.tag)
    ) {
      out.visual = { mode: "element", tag: v.tag };
    }
  }
  if (Array.isArray(e.links)) {
    const links = e.links
      .map((l) =>
        l && typeof l === "object" && /^https:\/\/\S+$/.test(String(l.url))
          ? { title: text(l.title, MAX_TITLE), url: String(l.url) }
          : null,
      )
      .filter((l) => l && l.title);
    if (links.length) {
      out.links = links;
    }
  }
  return out;
}

/** merge one layer into the content: later layers replace by uuid */
function mergeLayer(content, layer, core) {
  const byUuid = (list, item) => {
    const at = list.findIndex((x) => x.uuid === item.uuid);
    if (at === -1) {
      list.push(item);
    } else {
      list[at] = item;
    }
  };
  if (Array.isArray(layer.types)) {
    for (const t of layer.types) {
      if (
        t &&
        typeof t === "object" &&
        typeof t.uuid === "string" &&
        ID.test(t.uuid)
      ) {
        byUuid(content.types, {
          uuid: t.uuid,
          key: text(t.key, 64),
          label: text(t.label, 64),
          description: text(t.description, MAX_DESCRIPTION),
          icon: typeof t.icon === "string" && ICON.test(t.icon) ? t.icon : "",
          color: /^--ddd-primary-\d+$/.test(String(t.color))
            ? t.color
            : "--ddd-primary-8",
          ink: t.ink === "white" ? "white" : "black",
        });
      }
    }
  }
  if (Array.isArray(layer.releases)) {
    for (const r of layer.releases) {
      if (!r || typeof r.uuid !== "string" || !ID.test(r.uuid)) {
        continue;
      }
      let release = content.releases.find((x) => x.uuid === r.uuid);
      if (!release) {
        release = { uuid: r.uuid, items: [] };
        content.releases.push(release);
      }
      for (const e of Array.isArray(r.items) ? r.items : []) {
        const entry = normalizeEntry(e, core);
        if (entry && entry.kind === "update") {
          byUuid(release.items, entry);
        }
      }
    }
  }
  // core's tips.json names them items; other layers say tips
  const tips = Array.isArray(layer.tips)
    ? layer.tips
    : core && Array.isArray(layer.items)
      ? layer.items
      : [];
  for (const e of tips) {
    const entry = normalizeEntry(e, core);
    if (entry && entry.kind === "tip") {
      byUuid(content.tips, entry);
    }
  }
}

/** where this backend's own entries live (in the repo, next to coreConfig) */
const PLATFORM_DIR = path.join(
  __dirname,
  "..",
  "coreConfig",
  "entities",
  "notifications",
);

/**
 * What's New and tips from every layer, in order: core (app-hax's
 * lib/whats-new in the local build), this backend's own
 * (coreConfig/entities/notifications/*.json), this install's
 * (_config/entities/notifications/*.json), then plugins
 * (announcements.before.read picks the layers, announcements.after.read
 * changes the result).
 * @param {{HAXCMS: object, now?: Date}} ctx
 */
async function loadContent(ctx) {
  const HAXCMS = ctx.HAXCMS;
  const hookOpts = { HAXCMS, now: ctx.now };
  const LAYERS = ["core", "platform", "install"];
  const { layers } = await pluginSystem.fire(
    "announcements.before.read",
    { layers: LAYERS },
    {
      ...hookOpts,
      check: (next, pluginId, previous) =>
        next && Array.isArray(next.layers)
          ? { layers: previous.layers.filter((l) => next.layers.includes(l)) }
          : previous,
    },
  );
  const content = { types: [], releases: [], tips: [] };
  if (layers.includes("core")) {
    for (const rel of [WHATS_NEW_FILE, TIPS_FILE]) {
      const layer = readBuildJson(HAXCMS, rel);
      if (layer) {
        mergeLayer(content, layer, true);
      }
    }
  }
  if (layers.includes("platform")) {
    // ctx.platformDir lets tests point at their own folder
    for (const layer of readLayerDir(ctx.platformDir || PLATFORM_DIR)) {
      mergeLayer(content, layer, false);
    }
  }
  const installDir =
    HAXCMS && HAXCMS.configDirectory
      ? path.join(HAXCMS.configDirectory, "entities", "notifications")
      : null;
  if (layers.includes("install")) {
    for (const layer of readLayerDir(installDir)) {
      mergeLayer(content, layer, false);
    }
  }
  const out = await pluginSystem.fire("announcements.after.read", content, {
    ...hookOpts,
    check: (next, pluginId, previous) =>
      next && typeof next === "object" && !Array.isArray(next)
        ? next
        : previous,
  });
  // a plugin's additions get the same checks as any layer's
  const checked = { types: [], releases: [], tips: [] };
  mergeLayer(
    checked,
    {
      types: Array.isArray(out.types) ? out.types : [],
      releases: Array.isArray(out.releases) ? out.releases : [],
      tips: Array.isArray(out.tips) ? out.tips : [],
    },
    false,
  );
  // core screenshots by file stay files; only non-core may carry src
  const known = new Set(checked.types.map((t) => t.uuid));
  const keep = (e) => known.has(e.type);
  checked.releases = checked.releases
    .map((r) => ({ uuid: r.uuid, items: r.items.filter(keep) }))
    .filter((r) => r.items.length);
  checked.tips = checked.tips.filter(keep);
  return checked;
}

/** the newest release's What's New entries, or null */
async function latestRelease(ctx) {
  const content = await loadContent(ctx);
  const release = content.releases[0];
  if (!release) {
    return null;
  }
  return { types: content.types, release };
}

/** the tip pool, or null */
async function tipPool(ctx) {
  const content = await loadContent(ctx);
  if (!content.tips.length) {
    return null;
  }
  return { types: content.types, items: content.tips };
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

/**
 * your sites, by folder name: [{ name, site, address }], site being its
 * site.json and address where it is on this server
 */
function readSites(HAXCMS) {
  const oneSite = singleSiteFolder(HAXCMS);
  if (oneSite !== "") {
    try {
      const site = JSON.parse(fs.readFileSync(path.join(oneSite, "site.json")));
      return site && typeof site === "object" && site.id
        ? [{ name: path.basename(oneSite), site, address: HAXCMS.basePath }]
        : [];
    } catch {
      return [];
    }
  }
  const dir = path.join(HAXCMS.HAXCMS_ROOT, HAXCMS.sitesDirectory);
  if (!fs.existsSync(dir)) {
    return [];
  }
  const sites = [];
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
    if (site && typeof site === "object" && site.id) {
      sites.push({
        name,
        site,
        address: `${HAXCMS.basePath}${HAXCMS.sitesDirectory}/${name}/`,
      });
    }
  }
  return sites;
}

/** core: page check findings on your sites (the same roll-up as listSites) */
function pageCheckSource(ctx) {
  const HAXCMS = ctx.HAXCMS;
  const items = [];
  for (const { name, site, address } of readSites(HAXCMS)) {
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
        href: address,
      },
    });
  }
  return items;
}

/**
 * core: pages nobody has saved in a while, on sites where someone asked to be
 * reminded (Reports > Freshness, haxtheweb/issues#3574). Worked out from the
 * dates in site.json when the bell is read, so it needs no scheduled job.
 */
function stalePagesSource(ctx) {
  const HAXCMS = ctx.HAXCMS;
  const when = ctx.now instanceof Date ? ctx.now.getTime() : Date.now();
  const items = [];
  for (const { name, site, address } of readSites(HAXCMS)) {
    const { settings } = insightsStore.readRecord(
      HAXCMS.configDirectory,
      site.id,
    );
    const days = settings.reminderDays;
    const count = days
      ? insightsStore.stalePages(site.items, days, Math.floor(when / 1000))
      : 0;
    if (count === 0) {
      continue;
    }
    items.push({
      id: `site.${site.id}`,
      kind: "status",
      severity: "info",
      icon: "icons:update",
      title: site.title || name,
      description:
        count === 1
          ? `1 page not saved in ${days} days`
          : `${count} pages not saved in ${days} days`,
      i18n: {
        description: count === 1 ? "stalePagesOne" : "stalePages",
        params: { count, days },
      },
      // a new interval is a new question; another page aging in is not
      fingerprint: `days-${days}`,
      dismiss: "snooze",
      action: {
        type: "link",
        href: `${address}?admin=reports-freshness`,
      },
    });
  }
  return items;
}

/**
 * core: outside links that worked and stopped, on sites where someone asked
 * for them to be checked again (Reports > Links, haxtheweb/issues#3574). Goes
 * by the answers already stored: reading the bell checks nothing.
 */
function brokenLinksSource(ctx) {
  const HAXCMS = ctx.HAXCMS;
  const items = [];
  for (const { name, site, address } of readSites(HAXCMS)) {
    const { settings } = insightsStore.readRecord(
      HAXCMS.configDirectory,
      site.id,
    );
    if (!settings.linkRecheckDays) {
      continue;
    }
    const { count, newest } = linkRecord.stoppedWorking(
      linkRecord.readLinks(HAXCMS.configDirectory, site.id),
    );
    if (count === 0) {
      continue;
    }
    items.push({
      id: `site.${site.id}`,
      kind: "status",
      severity: "warning",
      icon: "icons:warning",
      title: site.title || name,
      description:
        count === 1
          ? "1 outside link stopped working"
          : `${count} outside links stopped working`,
      i18n: {
        description: count === 1 ? "brokenLinksOne" : "brokenLinks",
        params: { count },
      },
      // comes back when another link stops, not when one is fixed
      fingerprint: `broke-${newest}`,
      dismiss: "snooze",
      action: {
        type: "link",
        href: `${address}?admin=reports-links`,
      },
    });
  }
  return items;
}

/** core: "Welcome to HAX <version>", until you dismiss it */
async function releaseSource(ctx) {
  const latest = await latestRelease(ctx);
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
async function tipSource(ctx) {
  const pool = await tipPool(ctx);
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

// what the bell says for each kind of job (haxtheweb/issues#3460); a kind
// that is not listed here is not shown
const JOB_TEXT = {
  "site-download": {
    icon: "icons:file-download",
    working: { title: "Downloading a site", key: "jobSiteDownload" },
    steps: {
      collect: { text: "Getting the site ready", key: "jobStepCollect" },
      zip: { text: "Zipping the site", key: "jobStepZip" },
    },
    done: { title: "{name} is ready", key: "jobSiteDownloadReady" },
    doneDescription: { text: "Download it", key: "jobDownloadIt" },
    failed: {
      title: "The site download stopped",
      key: "jobSiteDownloadFailed",
    },
  },
};

/** one job as a bell item, or null when the bell has nothing to say */
function jobItem(job) {
  const words = JOB_TEXT[job.kind];
  if (!words || job.state === "cancelled") {
    return null;
  }
  const base = {
    id: job.id,
    kind: "job",
    icon: words.icon,
    // comes back (as ready or stopped) once a running job finishes
    fingerprint: job.state === "queued" ? "working" : job.state,
  };
  if (job.state === "queued" || job.state === "working") {
    const step =
      job.step && words.steps[job.step] ? words.steps[job.step] : null;
    const progress =
      job.progress && job.progress.total
        ? job.progress.done / job.progress.total
        : undefined;
    return Object.assign(base, {
      severity: "info",
      title: words.working.title,
      description: step ? step.text : "",
      i18n: Object.assign(
        { title: words.working.key },
        step ? { description: step.key } : {},
      ),
      dismiss: "never",
      counts: false,
      job: { state: "working", step: step ? step.text : "", progress },
    });
  }
  if (job.state === "done") {
    // the site by its title, as every other message names it (an older job
    // has only the file's name)
    const result = job.result || {};
    const name = String(result.title || result.name || "");
    const href = job.result && job.result.link ? String(job.result.link) : "";
    return Object.assign(base, {
      severity: "info",
      title: words.done.title.replace("{name}", name),
      description: words.doneDescription.text,
      i18n: {
        title: words.done.key,
        description: words.doneDescription.key,
        params: { name },
      },
      dismiss: "forever",
      toast: true,
      job: { state: "done" },
      action: href ? { type: "link", href } : null,
    });
  }
  return Object.assign(base, {
    severity: "error",
    icon: "icons:error",
    title: words.failed.title,
    description: job.error ? String(job.error) : "",
    i18n: { title: words.failed.key },
    dismiss: "forever",
    toast: true,
    job: { state: "failed" },
  });
}

/**
 * core: the person's own long-running jobs (haxtheweb/issues#3460). Reading
 * them settles them the way GET /jobs does (a stalled job is failed), and
 * starts any queued job that has a free slot.
 */
async function jobsSource(ctx) {
  if (!ctx.user) {
    return [];
  }
  const jobsModule = require("./jobs.js");
  require("./jobKinds.js");
  const jobs = jobsModule.jobsFor(ctx.HAXCMS);
  const { jobs: list, next } = await jobs.list(ctx.user);
  jobsModule.runLater(jobs, next);
  return list.map(jobItem).filter(Boolean);
}

/**
 * core: what is left to do before the person can get a sign-in link by email
 * (haxtheweb/issues#3335). Silent where mail is not set up and nobody gave an
 * address, and everywhere their organization signs them in (HAXiam).
 */
function accountEmailSource(ctx) {
  const accountEmail = require("./accountEmail.js");
  const magicLinks = require("./magicLinks.js");
  const mail = require("./mail.js");
  const reauthentication = require("./reauthentication.js");
  const HAXCMS = ctx.HAXCMS;
  if (
    !ctx.user ||
    !reauthentication.isAvailable(HAXCMS) ||
    !magicLinks.isMagicLinkEnabled(HAXCMS)
  ) {
    return [];
  }
  const account = accountEmail.describe(HAXCMS, ctx.user);
  const asked = account.suggested !== "" || account.pending !== "";
  const ready = mail.isAvailable(HAXCMS);
  if (account.email !== "" || (!ready && !asked)) {
    return [];
  }
  const item = {
    id: "address",
    kind: "status",
    severity: "info",
    icon: "communication:email",
    // set up, confirm and add are three different questions
    fingerprint: !ready ? "set-up" : asked ? "confirm" : "add",
    dismiss: asked ? "snooze" : "forever",
  };
  if (!ready) {
    return [
      {
        ...item,
        title: "Set up email",
        description:
          "HAX can then send you a sign-in link if you forget your password.",
        i18n: { title: "setUpEmail", description: "yourEmailDescription" },
        action: {
          type: "program",
          program: "systemSettings",
          args: { panel: "mail" },
        },
      },
    ];
  }
  return [
    {
      ...item,
      title: asked ? "Confirm your email address" : "Add your email address",
      description:
        "HAX can then send you a sign-in link if you forget your password.",
      i18n: {
        title: asked ? "confirmYourEmail" : "addYourEmail",
        description: "yourEmailDescription",
      },
      action: {
        type: "program",
        program: "mySettings",
        args: { view: "signin" },
      },
    },
  ];
}

/** core's own sources, in the order the bell lists them */
function coreSources() {
  return new Map([
    ["core.jobs", jobsSource],
    ["core.account-email", accountEmailSource],
    ["core.page-check", pageCheckSource],
    ["core.stale-pages", stalePagesSource],
    ["core.broken-links", brokenLinksSource],
    ["core.release", releaseSource],
    ["core.tips", tipSource],
  ]);
}

module.exports = {
  loadContent,
  PLATFORM_DIR,
  collectNotifications,
  normalizeItem,
  latestRelease,
  tipPool,
  tipOfTheDay,
  jobItem,
  WHATS_NEW_FILE,
  TIPS_FILE,
};
