// The plugin platform (https://github.com/haxtheweb/haxcms-plugins, spec/13). No plugin ships with this backend:
// with none installed, every hook fires into an empty list and core goes on exactly as before.
//
// Finds plugins, keeps one engine (HaxcmsPluginHost) per site, keeps the plugin registry, and gives core code:
//   before(site, type, record, previous) / after(...)  fire the entity hooks (and their page.* / manifest.* aliases)
//                                                       around core's own saves and deletes
//   rebuild(site, reason)                              rebuild.before / rebuild.after after core rewrote managed files
//   host(site, { user })                               the engine as one request sees it, for routes and anything else
//   systemHost({ user })                               the system engine (no site), for system routes
//   registry(site, opts) / enable(...) / disable(...)  what is installed and what is on (spec/03, The plugin registry)
// Core never names a plugin here: everything comes from the plugin folders and the registry files.
//
// Where plugins come from (spec/03 tiers, spec/13 section 1):
//   - optional plugins shipped with HAXcms: the spec package's optional-plugins/ folder (system-optional): installed
//     without anyone copying files, off until enabled; a <HAXCMS_ROOT>/_plugins/<id>/ copy of the same id outranks it
//   - core plugins shipped with HAXcms: the spec package's core-plugins/ folder (system-core; required, none today)
//   - system contrib: <HAXCMS_ROOT>/_plugins/<id>/, plugins an administrator installs
//   - site:           <site>/_plugins/<id>/
//   - development and tests: HAXCMS_PLUGIN_DIRS (path list); these are on without being listed
// What is on: each plugin's record on the plugin entity (pluginRecords.js): <systemConfig>/plugins/<id>.json
// for the system, <systemConfig>/siteData/<site uuid>/plugins/<id>.json for one site, never in a site folder;
// systemConfig is HAXcms's system config folder (configDirOf).
// The deployment's policy (locked, blocked) is <systemConfig>/plugins/plugins.yaml, which core only reads.
// A plugin that is installed and not enabled is "available": the engine reads its manifest and loads none of its code.
//
// One engine serves every request for its site, so nothing about a request lives on it: host() returns a view made
// by forUser(user) that shares the engine's state and has its own user and transaction (spec/13 section 8c).
const path = require("path");
const fs = require("fs");
const YAML = require("yaml");
const {
  localize,
  localizeEntry,
  localizeSettings,
  wordsOf,
} = require("./pluginLocales.js");
const records = require("./pluginRecords.js");
const sitePluginList = require("./sitePluginList.js");
const pluginFiles = require("./pluginFiles.js");
const pluginSites = require("./pluginSites.js");
const coreLog = require("../coreLog.js");
const { AsyncLocalStorage } = require("async_hooks");
// the core operation this async context is inside (operation() below): its site and its engine view
const operations = new AsyncLocalStorage();

const state = {
  configDirectory: null,
  hosts: new Map(),
  engine: null,
  version: null,
  root: null,
  provided: new Map(),
};
const TARGETS = ["server", "desktop", "cli", "browser"];
const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/** What this deployment does not have though its target provides it (spec/14). */
function deploymentLacks() {
  // required lazily: HAXCMS.js requires the modules that require this one
  const { HAXCMS } = require("../HAXCMS.js");
  return require("../reauthentication.js").isAvailable(HAXCMS)
    ? []
    : ["reauthentication"];
}

/** Where this backend runs (spec/14). haxcms-desktop and haxcms-browser set HAXCMS_TARGET; anything else is a server. */
function target() {
  const t = String(process.env.HAXCMS_TARGET || "server");
  return TARGETS.includes(t) ? t : "server";
}

function listPluginDirs(dir) {
  if (!dir || !fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .sort()
    .map((n) => path.join(dir, n))
    .filter((d) => fs.existsSync(path.join(d, "plugin.yaml")));
}

/**
 * The plugin spec this backend carries (spec/, a copy of haxtheweb/haxcms-plugins made by the ubiquity release and
 * checked by CI; haxtheweb/issues#3450): its schemas, reference engine, conformance suite and core plugins.
 */
function specRoot() {
  const dir = path.join(__dirname, "spec");
  return fs.existsSync(path.join(dir, "package.json")) ? dir : null;
}

/** The plugin spec version this backend implements, from the spec package it runs. */
function specVersion() {
  const spec = specRoot();
  return spec
    ? readJson(path.join(spec, "package.json"), {}).version || ""
    : "";
}

function haxRootOf(root) {
  return root || state.root || process.env.HAXCMS_ROOT || process.cwd();
}

/**
 * HAXcms's system config folder, where plugin records, secrets, system stores and the deployment config live: the
 * folder the rest of HAXcms's config uses (HAXCMS.configDirectory: <HAXCMS_ROOT>/_config on a server,
 * ~/.haxcmsconfig for desktop and npx, the private store in haxcms-browser). A root given by the caller or by
 * configure() means <that root>/_config, as tests and embedders set it up.
 */
function configDirOf(root) {
  if (root) {
    return path.join(root, "_config");
  }
  if (state.configDirectory) {
    return state.configDirectory;
  }
  if (state.root) {
    return path.join(state.root, "_config");
  }
  try {
    // required lazily: HAXCMS.js requires the modules that require this one
    const { HAXCMS } = require("../HAXCMS.js");
    if (
      HAXCMS &&
      typeof HAXCMS.configDirectory === "string" &&
      HAXCMS.configDirectory
    ) {
      return HAXCMS.configDirectory;
    }
  } catch {
    // fall through
  }
  return path.join(haxRootOf(), "_config");
}

// ---- the deployment config (spec/03): locked and blocked, for every site ----
function deploymentFile(configDir) {
  return path.join(configDir, "plugins", "plugins.yaml");
}

const idList = (v) =>
  Array.isArray(v) ? v.filter((x) => typeof x === "string" && ID.test(x)) : [];

/** The deployment config, with every list present. A missing or unreadable file locks and blocks nothing. */
function readDeploymentFile(configDir) {
  let doc = null;
  try {
    doc = YAML.parse(fs.readFileSync(deploymentFile(configDir), "utf8"));
  } catch {
    doc = null;
  }
  const d = doc && typeof doc === "object" ? doc : {};
  return { version: 1, locked: idList(d.locked), blocked: idList(d.blocked) };
}

/**
 * The deployment's sitePlugins list (spec/03, Plugins offered to sites): which plugins its site owners are offered,
 * the sitePlugins key of the system config entity, an "enabled list" like enabledThemes. A list is an allow list, a
 * map works like the themes list; null offers everything: no file, a file that does not parse or has the wrong shape,
 * and any single-site deployment, where the site is the system.
 */
function readSitePlugins(configDir) {
  if (sitePluginList.readsSiteLists()) {
    return null;
  }
  const doc = readJson(
    path.join(configDir, "settings", "sitePlugins.json"),
    null,
  );
  const list = doc && typeof doc === "object" ? doc.sitePlugins : null;
  if (Array.isArray(list)) {
    return idList(list);
  }
  if (list && typeof list === "object") {
    const map = {};
    for (const [id, on] of Object.entries(list)) {
      if (ID.test(id) && typeof on === "boolean") {
        map[id] = on;
      }
    }
    return map;
  }
  return null;
}

/** What the deployment decided for every site: its locks and blocks, and what the system enabled. */
function deploymentConfig(root) {
  const config = configDirOf(root);
  return {
    ...readDeploymentFile(config),
    enabled: records.enabledIds(config, null),
  };
}

/**
 * The plugin folders for a site, highest tier last (site copies override system copies, which override core),
 * and the ids that are on without being listed: plugins from HAXCMS_PLUGIN_DIRS.
 */
function pluginDirsFor(site, root) {
  const out = [];
  const dev = [];
  const spec = specRoot();
  if (spec) {
    for (const d of listPluginDirs(path.join(spec, "optional-plugins"))) {
      out.push({ path: d, tier: "system-optional" });
    }
    for (const d of listPluginDirs(path.join(spec, "core-plugins"))) {
      out.push({ path: d, tier: "system-core" });
    }
  }
  for (const d of listPluginDirs(path.join(root, "_plugins"))) {
    out.push({ path: d, tier: "system-contrib" });
  }
  for (const d of String(process.env.HAXCMS_PLUGIN_DIRS || "")
    .split(path.delimiter)
    .filter(Boolean)) {
    const found = fs.existsSync(path.join(d, "plugin.yaml"))
      ? [d]
      : listPluginDirs(d);
    for (const x of found) {
      out.push({ path: x, tier: "system-contrib" });
      dev.push(path.basename(x));
    }
  }
  if (site && site.siteDirectory) {
    for (const d of listPluginDirs(path.join(site.siteDirectory, "_plugins"))) {
      out.push({ path: d, tier: "site" });
    }
  }
  return { dirs: out, dev };
}

/** The ids enabled for a scope: the system's list, that site's own list, locked ones and development folders. */
function enabledFor(site, config, dev) {
  const system = {
    ...readDeploymentFile(config),
    enabled: records.enabledIds(config, null),
  };
  const own = site ? records.enabledIds(config, site) : [];
  const ids = new Set([...system.enabled, ...system.locked, ...own, ...dev]);
  return {
    enabled: [...ids].filter((id) => !system.blocked.includes(id)),
    locked: system.locked,
    blocked: system.blocked,
    system: system.enabled,
    own,
  };
}

async function engine() {
  if (!state.engine) {
    state.engine = await (state.loadEngine
      ? state.loadEngine()
      : import("./HaxcmsPluginHost.mjs"));
  }
  return state.engine;
}

/**
 * Whether the plugin engine can be loaded here at all. Where it cannot (a build of haxcms-nodejs that leaves the
 * engine out, such as a browser bundle that does not carry it yet), the plugin system is off: core's save points
 * go on as if no plugin were installed instead of failing every save. Said once in the log.
 */
async function engineAvailable() {
  if (state.engineMissing === undefined) {
    try {
      await engine();
      state.engineMissing = false;
    } catch (e) {
      state.engineMissing = true;
      console.error(
        "HAXcms plugins: the plugin engine could not be loaded, so plugins are off: " +
          (e && e.message ? e.message : String(e)),
      );
    }
  }
  return !state.engineMissing;
}

function haxcmsVersion() {
  if (!state.version) {
    state.version =
      readJson(path.join(__dirname, "..", "..", "..", "package.json"), {})
        .version || "0.0.0";
  }
  return state.version;
}

/**
 * Saved plugin settings (spec/13 section 7): schema defaults (the engine adds those), then the system record's
 * settings, then the site record's (site wins), then the secret fields from their own files (pluginRecords.secretsFile).
 * Records and secrets are all at the system level: nothing is read from a site folder.
 */
function pluginSettings(dirs, site, config) {
  const out = {};
  for (const d of dirs) {
    const id = path.basename(d.path);
    if (!ID.test(id)) {
      continue;
    }
    const system = records.settingsOf(config, null, id);
    const local = site ? records.settingsOf(config, site, id) : {};
    const secrets = readJson(records.secretsFile(config, null, id), {});
    const siteSecretsFile = site ? records.secretsFile(config, site, id) : null;
    const siteSecrets = siteSecretsFile ? readJson(siteSecretsFile, {}) : {};
    const all = { ...system, ...local, ...secrets, ...siteSecrets };
    if (Object.keys(all).length) {
      out[id] = all;
    }
  }
  return out;
}

// ---- core's activity in the log (spec/13 section 7a) ----
// What core did, at info level, next to the failures it logs: a page, file or site settings saved, created or
// deleted, an outline or bulk change, a site created, duplicated, archived, restored or exported. Written only where a plugin
// is listening (the log plugin keeps it when its level is info), named by titles, ids and site names: never page
// content, user names or absolute paths. haxcms-php writes the same words (HAXCMSPluginSystem::activity).
const ACTIVITY_PAST = { create: "created", update: "saved", delete: "deleted" };
const ACTIVITY_LABEL_MAX = 80;
// settings documents, named by the theme or the setting they are for
const SETTINGS_ACTIVITY = {
  "theme-settings": "Theme settings",
  config: "System setting",
};
const ACTIVITY_EVENTS = {
  "site.after.create": (s) => `Site created: ${activityName(s.name)}`,
  "site.after.duplicate": (s) =>
    `Site duplicated: ${activityName(s.source)} to ${activityName(s.name)}`,
  "site.after.archive": (s) =>
    `Site archived: ${activityName(s.name)}` +
    (s.archivedName && s.archivedName !== s.name
      ? ` (as ${activityName(s.archivedName)})`
      : ""),
  "site.after.restore": (s) => `Site restored: ${activityName(s.name)}`,
  "site.after.export": (s) => `Site exported: ${activityName(s.name)}`,
};
// what a bulk change is called in the log, in plain words (never the
// operation's code name); anything else is a "Bulk change"
const ACTIVITY_ORIGINS = {
  saveOutline: "Outline saved",
  createNode: "Pages added",
  normalizeSlugs: "Page addresses normalized",
};
// what a file operation did, in the log, rather than "File saved"
const FILE_OPERATION_ACTIVITY = {
  "rotate-90": "File rotated",
  duplicate: "File duplicated",
  "convert-jpg": "File converted to JPG",
  scale: "File resized",
  sepia: "File made sepia",
  "black-and-white": "File made black and white",
  compress: "File compressed",
  "replace-content": "File content replaced",
};
// the entry for one record saved, created or deleted. A file whose path
// changed was renamed, and says so with both names. `operation` is the
// page or file operation that made the change, when there was one, so a
// lock reads "Page locked" and a rotate "File rotated", not "... saved".
function recordActivity(type, op, record, previous, site, operation) {
  if (
    type === "file" &&
    op === "update" &&
    record &&
    previous &&
    typeof record === "object" &&
    typeof previous === "object" &&
    (record.path || record.name) &&
    (record.path || record.name) !== (previous.path || previous.name)
  ) {
    return `File renamed: ${activityName(previous.path || previous.name)} → ${activityName(record.path || record.name)}${onSite(site)}`;
  }
  const label = activityLabel(type, record || previous);
  // a site's own settings are about that site: naming it twice ("Site
  // settings saved: blog on site blog") says nothing more
  if (type === "site") {
    return `Site settings ${ACTIVITY_PAST[op]}: ${label}`;
  }
  const did = operationActivity(type, op, record, operation);
  if (did) {
    return `${did}: ${label}${onSite(site)}`;
  }
  // settings have no create: the first save of one is a save like the next
  if (Object.prototype.hasOwnProperty.call(SETTINGS_ACTIVITY, type)) {
    const done = op === "delete" ? "reset" : "saved";
    return `${SETTINGS_ACTIVITY[type]} ${done}: ${label}${onSite(site)}`;
  }
  const noun = type.charAt(0).toUpperCase() + type.slice(1);
  return `${noun} ${ACTIVITY_PAST[op]}: ${label}${onSite(site)}`;
}
// the phrase for a page or file operation, or null for a plain save
function operationActivity(type, op, record, operation) {
  const name =
    operation ||
    (record &&
    typeof record === "object" &&
    typeof record.operation === "string"
      ? record.operation
      : "");
  if (!name || op === "delete") {
    return null;
  }
  if (type === "file") {
    return Object.prototype.hasOwnProperty.call(FILE_OPERATION_ACTIVITY, name)
      ? FILE_OPERATION_ACTIVITY[name]
      : null;
  }
  if (type === "page") {
    // required here, not at the top: nodeDetailOperations loads HAXCMS
    const { nodeOperationPhrase } = require("../nodeDetailOperations.js");
    return nodeOperationPhrase(name, record);
  }
  return null;
}
// the entry for a bulk change: what it was, where, and how many of each
// ("Outline saved on site blog: 2 pages saved, 1 deleted")
function bulkActivity(type, origin, counts, site) {
  const label = Object.prototype.hasOwnProperty.call(ACTIVITY_ORIGINS, origin)
    ? ACTIVITY_ORIGINS[origin]
    : "Bulk change";
  const parts = counts.map(([op, n], i) =>
    i === 0
      ? `${n} ${type}${n === 1 ? "" : "s"} ${ACTIVITY_PAST[op]}`
      : `${n} ${ACTIVITY_PAST[op]}`,
  );
  return `${label}${onSite(site)}: ${parts.length ? parts.join(", ") : `no ${type}s changed`}`;
}
function activityName(value) {
  const text = String(value === undefined || value === null ? "" : value)
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .trim();
  if (text === "") {
    return "(unnamed)";
  }
  return text.length <= ACTIVITY_LABEL_MAX
    ? text
    : text.substring(0, ACTIVITY_LABEL_MAX) + "…";
}
// a record as a person knows it: its title and id, or its name
function activityLabel(type, record) {
  const r = record && typeof record === "object" ? record : {};
  if (type === "site") {
    const meta = r.metadata && r.metadata.site ? r.metadata.site : {};
    return activityName(meta.name || r.title || r.id);
  }
  const title = r.title || r.name || "";
  const id = r.id !== undefined && r.id !== null ? String(r.id) : "";
  if (title && id && title !== id) {
    return `${activityName(title)} (${activityName(id)})`;
  }
  return activityName(title || id);
}
function onSite(site) {
  const m = site && site.manifest ? site.manifest : null;
  const name =
    (m && m.metadata && m.metadata.site && m.metadata.site.name) ||
    (site && site.name) ||
    "";
  return name ? ` on site ${activityName(name)}` : "";
}
function activity(h, text) {
  // a log entry, not an API message: it is never sent to a client
  const line = coreLog.cleanMessage(text);
  h.log.push({ level: "info", plugin: "core", message: line });
}

/**
 * A site that lists a plugin missing or not running here (a site moved between a server and the browser, or a
 * plugin removed since): one warning per plugin in the log (spec/13 section 7a, spec/14), once per engine load.
 * Haxcms-php writes the same words (HAXCMSPluginSystem::siteListWarnings). A command has no server, so a plugin that
 * needs one is never active there, and each static build would say so of a site that is fine.
 */
function siteListWarnings(h, site, own) {
  const command = target() === "cli";
  const name =
    (site.manifest &&
      site.manifest.metadata &&
      site.manifest.metadata.site &&
      site.manifest.metadata.site.name) ||
    site.name ||
    path.basename(String(site.siteDirectory || ""));
  for (const id of [...new Set(own || [])].sort()) {
    const p = h.get(id);
    let state = null;
    if (!p) {
      state = "not installed";
    } else if (p.status !== "active") {
      state = p.status || "not active";
    } else if (Array.isArray(p.limited) && p.limited.length) {
      state = "limited";
    }
    if (state && !(command && ["inactive", "limited"].includes(state))) {
      // a log entry, not an API message: it is never sent to a client
      const text = `site ${name} lists the plugin ${id}, which is ${state} here`;
      h.log.push({ level: "warn", plugin: "core", message: text });
    }
  }
}

/** What ctx.sites reads in the system engine (spec/13 section 4a): this HAXcms's sites, as the user can open them. */
function systemSites() {
  return {
    openableSites(user, name) {
      // required lazily: HAXCMS.js requires the modules that require this one
      const { HAXCMS } = require("../HAXCMS.js");
      return pluginSites.openableSites(HAXCMS, user, name);
    },
    siteContent: pluginSites.siteContent,
  };
}

/**
 * What ctx.mail sends through (spec/13 section 4b): the install's mail settings and this site's address on the
 * install (mail.js). It is read when a plugin asks, so mail set up later works at once.
 */
function mailService() {
  // required lazily: HAXCMS.js requires the modules that require this one
  const haxcms = () => require("../HAXCMS.js").HAXCMS;
  const mail = () => require("../mail.js");
  return {
    isReady: () => mail().isAvailable(haxcms()),
    base: (name) => mail().siteAddress(haxcms(), name),
    send: (message) => mail().sendLater(haxcms(), message),
  };
}

/** The engine itself for a site or (site null) the system, cached. Requests never work on this directly. */
async function rootHost(site, root) {
  const haxRoot = haxRootOf(root);
  const config = configDirOf(root);
  const key = site ? site.siteDirectory : `\0system:${haxRoot}`;
  let h = state.hosts.get(key);
  if (!h) {
    const { HaxcmsPluginHost } = await engine();
    h = new HaxcmsPluginHost({
      site: site || null,
      root: haxRoot,
      configDir: config,
      version: haxcmsVersion(),
      liveNetwork: true,
      liveExec: true,
      target: target(),
      sites: site ? null : systemSites(),
      mail: mailService(),
      hydrate: false,
    });
    h.providedModules = state.provided;
    const { dirs, dev } = pluginDirsFor(site, haxRoot);
    const on = enabledFor(site, config, dev);
    // a single-site deployment also runs what the site's own list names
    // (spec/03, "A site's own plugin list"); a shared one never reads it
    const carried = site
      ? sitePluginList.carried(site, dirs, on.blocked)
      : { enabled: [], warnings: [] };
    await h.load(dirs, {
      enabled: [...new Set([...on.enabled, ...carried.enabled])],
      blocked: on.blocked,
      required: on.locked,
      settings: pluginSettings(dirs, site, config),
      // which plugins site owners are offered; the engine refuses a site enable of one it leaves out (spec/03)
      sitePlugins: readSitePlugins(config),
      // what this deployment does not have though its target does (spec/14): no fresh sign-in check on HAXiam or
      // where the server runs without sign-in, so a plugin that needs one cannot be turned on here
      lacks: deploymentLacks(),
    });
    if (site) {
      siteListWarnings(h, site, on.own);
      for (const text of carried.warnings) {
        // a log entry, not an API message: it is never sent to a client
        h.log.push({ level: "warn", plugin: "core", message: text });
      }
    }
    state.hosts.set(key, h);
  }
  return h;
}

/**
 * The plugin engine for a site as one request sees it. `user` is the caller (null for a visitor). The site's records
 * are read only when a plugin is active: with none, nothing listens and nothing is read.
 */
async function host(site, { root, user = null } = {}) {
  if (!site || !site.manifest) {
    return null;
  }
  // inside a core operation, every hook it fires goes through the operation's view, so they join its transaction
  const inside = operations.getStore();
  if (inside && inside.site === site) {
    return inside.view;
  }
  const h = await rootHost(site, root);
  // core reloads the site per request; keep the engine's view of site.json and pages current
  h.haxSite = site;
  if (h.hasActive()) {
    h.hydrate();
  }
  return h.forUser(user);
}

/**
 * The system engine as one request sees it: HAXcms-wide plugins with no site, for system-scope operations, the
 * registry and dashboard contributions (spec/13 section 8b). Site-tier plugins are not part of it.
 */
async function systemHost({ root, user = null } = {}) {
  const h = await rootHost(null, root);
  return h.forUser(user);
}

/**
 * Reads which scheduled jobs are on (spec/06, Scheduled jobs), for the scheduler (scheduler.js), without building an
 * engine for each site: the enabled ids and those plugins' manifests. What it returns is called with a site
 * ({ siteDirectory, id }) for its site-scope jobs, or null for the system-scope ones. A manifest is read once.
 */
function scheduleReader(root) {
  if (process.env.HAXCMS_PLUGINS === "off") {
    return () => [];
  }
  const haxRoot = haxRootOf(root);
  const config = configDirOf(root);
  const manifests = new Map();
  const manifestAt = (dir) => {
    if (!manifests.has(dir)) {
      let m = null;
      try {
        m = YAML.parse(fs.readFileSync(path.join(dir, "plugin.yaml"), "utf8"));
      } catch {
        m = null;
      }
      manifests.set(dir, m && typeof m === "object" ? m : {});
    }
    return manifests.get(dir);
  };
  const system = pluginDirsFor(null, haxRoot);
  return (site) => {
    const { dirs, dev } = site ? pluginDirsFor(site, haxRoot) : system;
    const on = enabledFor(site, config, dev);
    const ids = new Set(on.enabled);
    if (site) {
      for (const id of sitePluginList.carried(site, dirs, on.blocked).enabled) {
        ids.add(id);
      }
    }
    const out = [];
    for (const id of ids) {
      // the last folder is the one that runs: a site's copy wins over the system's
      const found = dirs.filter((d) => path.basename(d.path) === id).pop();
      const schedules = found ? manifestAt(found.path).schedules : null;
      for (const s of Array.isArray(schedules) ? schedules : []) {
        if ((s.scope === "system") === !site) {
          out.push({
            plugin: id,
            id: s.id,
            cron: s.cron,
            timeout: s.timeout,
            dir: found.path,
          });
        }
      }
    }
    return out;
  };
}

/**
 * The plugins on for the whole HAXcms that implement a core contract, from
 * their manifests: no engine is built. For a contract an administrator picks
 * one for (mail.transport, spec/13 section 4c).
 * @returns {{id: string, title: string}[]}
 */
function systemImplementers(contract, root) {
  if (process.env.HAXCMS_PLUGINS === "off") {
    return [];
  }
  const { dirs, dev } = pluginDirsFor(null, haxRootOf(root));
  const out = [];
  for (const id of enabledFor(null, configDirOf(root), dev).enabled) {
    const found = dirs.filter((d) => path.basename(d.path) === id).pop();
    let m = null;
    try {
      m = YAML.parse(
        fs.readFileSync(path.join(found.path, "plugin.yaml"), "utf8"),
      );
    } catch {
      continue;
    }
    const named = (Array.isArray(m?.implements) ? m.implements : []).some(
      (e) => (typeof e === "string" ? e : e?.name) === contract,
    );
    if (named) {
      out.push({ id: id, title: String(m.title || id) });
    }
  }
  return out;
}

/**
 * Send one message through the plugin an administrator picked. Answers what
 * the plugin did, or null when it is not active or failed.
 */
async function sendMailThrough(id, message, root) {
  if (process.env.HAXCMS_PLUGINS === "off" || !(await engineAvailable())) {
    return null;
  }
  const h = await systemHost({ root });
  try {
    const answers = await h.callContract("mail.transport", "send", message, {
      only: id,
    });
    return answers.length ? answers[0].result : null;
  } finally {
    await settle(h);
  }
}

/**
 * Let plugins hear about a plugin's message (spec/13 section 4c). Answers the
 * subject they leave, or null when one vetoed it.
 * @param {string} name mail.before.send | mail.after.send
 */
async function fireMail(name, subject, root) {
  const h = await hookHost(null, { root });
  if (!h) {
    return subject;
  }
  const r = await h.fire(name, subject);
  await settle(h);
  return r.veto ? null : r.subject || subject;
}

/**
 * What a plugin and its scheduled jobs are called, in a language. A job goes
 * by its title, else by its id.
 * @param {string} dir the plugin's folder
 * @param {string} lang
 * @returns {{title: string, jobs: Object<string, string>}}
 */
function scheduleTitles(dir, lang) {
  let manifest = null;
  try {
    manifest = YAML.parse(
      fs.readFileSync(path.join(dir, "plugin.yaml"), "utf8"),
    );
  } catch {
    // gone since the jobs were read
  }
  if (!manifest || typeof manifest !== "object") {
    return { title: "", jobs: {} };
  }
  const said = localize(manifest, "plugin", wordsOf(dir, lang));
  const text = (value) => (typeof value === "string" ? value : "");
  return {
    title: text(said.title),
    jobs: Object.fromEntries(
      (Array.isArray(said.schedules) ? said.schedules : []).map((s) => [
        s.id,
        text(s.title),
      ]),
    ),
  };
}

/**
 * Run one scheduled job now, in a site or (site null) the system, with no user (spec/13). `lastRun` is what the hooks
 * are told about the time before. Answers what the engine does: { status, body }.
 */
async function runSchedule(
  site,
  pluginId,
  jobId,
  lastRun = null,
  { root } = {},
) {
  const h = site ? await host(site, { root }) : await systemHost({ root });
  h.lastRuns = { [`${pluginId}:${jobId}`]: lastRun ?? null };
  try {
    return await h.runSchedule(pluginId, jobId);
  } finally {
    await settle(h);
  }
}

/** A plugin was turned on or off: the scheduler reads again which jobs there are. */
function schedulesChanged(root) {
  require("../scheduler.js").changed(configDirOf(root));
}

/** Forget cached engines (after plugins are installed, enabled or disabled). */
function reset() {
  state.hosts.clear();
}

/** Whether any plugin is active for the site, without reading a page. */
async function listening(site, opts = {}) {
  if (!site || !site.manifest || !(await engineAvailable())) {
    return false;
  }
  return (await rootHost(site, opts.root)).hasActive();
}

/**
 * The engine whose plugins hear about a record: the site's, or with site null the system's (HAXcms-wide plugins, for
 * a system setting). null when no plugin is active there, so nothing is built or read for a save nobody listens to.
 */
async function hookHost(site, opts = {}) {
  if (site !== null) {
    return (await listening(site, opts)) ? host(site, opts) : null;
  }
  if (process.env.HAXCMS_PLUGINS === "off" || !(await engineAvailable())) {
    return null;
  }
  return (await rootHost(null, opts.root)).hasActive()
    ? systemHost(opts)
    : null;
}

/**
 * One core operation that changes many records (the outline save, a bulk site edit, creating pages) as one plugin
 * transaction for the whole request (spec/06): its before hooks, core's writes, then its after hooks, so
 * transaction.after.end fires once, after the files are written. beforeMany, afterMany, before and after called
 * inside `fn` join it. `lockWaitedMs` is how long the request waited for the site write lock (the request layer
 * holds it), and `res` the response the route sends, whose status the trace records. `caller` is the client the
 * request declared in X-HAX-Client and `actor` who it said drove it (X-HAX-Actor), each read from `res.req` when not
 * given; they only ever reach a trace (spec/06, Traces). With no plugin active, or plugins off, `fn` runs as it always did and nothing else happens.
 */
async function operation(site, opts, fn) {
  if (
    process.env.HAXCMS_PLUGINS === "off" ||
    operations.getStore() ||
    !(await listening(site, opts))
  ) {
    return fn();
  }
  const view = await host(site, opts);
  const waited = Number(opts.lockWaitedMs);
  const res = opts.res;
  const headers = res && res.req && res.req.headers ? res.req.headers : null;
  const caller =
    opts.caller !== undefined
      ? opts.caller
      : headers
        ? headers["x-hax-client"] || null
        : null;
  // who the request said drove it (X-HAX-Actor, agent or human); like caller, only ever recorded on a trace
  const actor =
    opts.actor !== undefined
      ? opts.actor
      : headers
        ? headers["x-hax-actor"] || null
        : null;
  try {
    return await operations.run({ site, view }, () =>
      view.transaction(() => fn(), {
        bulk: true,
        origin: opts.origin || "core",
        op: opts.op || null,
        lock: Number.isFinite(waited)
          ? { waitedMs: Math.max(0, waited) }
          : null,
        statusOf: res ? () => res.statusCode : null,
        caller,
        actor,
      }),
    );
  } finally {
    await settle(view);
  }
}

// how many log entries an engine keeps in memory; older ones have already gone to the log sinks
const LOG_KEEP = 1000;

/**
 * After core has fired hooks or run an operation: hand what was logged since last time to the plugins that
 * implement log.sink (spec/13), and keep the engine's in-memory log bounded, since an engine lives as long as the
 * process. Never fails the operation.
 */
async function settle(h) {
  if (!h) {
    return;
  }
  try {
    await h.flushLog();
  } catch {
    // a log sink failing never fails what was logged about
  }
  if (h.log.length > LOG_KEEP) {
    const drop = h.log.length - LOG_KEEP;
    h.log.splice(0, drop);
    h.flushed = Math.max(0, (h.flushed || 0) - drop);
  }
}

/**
 * Write an entry to the log from core: a failure path, a sign-in, anything worth keeping. It reaches whichever
 * plugin implements log.sink, when one is on; with none, nothing happens and nothing is kept. `site` null writes
 * to the system log. Returns whether a plugin was there to receive it.
 */
async function log(site, level, message, extra = {}) {
  if (process.env.HAXCMS_PLUGINS === "off" || !(await engineAvailable())) {
    return false;
  }
  try {
    const root = await rootHost(
      site && site.manifest ? site : null,
      extra.root,
    );
    if (!root.hasActive()) {
      return false;
    }
    const entry = {
      level: String(level || "info"),
      plugin: "core",
      message: String(message),
    };
    if (extra.scope) {
      entry.scope = extra.scope;
    }
    root.log.push(entry);
    await settle(root);
    return true;
  } catch {
    return false;
  }
}

/**
 * Fire the before hooks for a save core is about to make. Returns { record, veto, warnings }: when `veto` is set,
 * core must not write; otherwise it writes `record` (plugins may have changed it).
 */
async function before(site, type, record, previous, opts = {}) {
  const h = await hookHost(site, opts);
  if (!h) {
    return { record, veto: null, warnings: [] };
  }
  const op = opts.delete ? "delete" : previous ? "update" : "create";
  const r = await h.fire(`entity.before.${op}`, record, {
    entity: type,
    previous,
  });
  // fields under metadata.plugins.<id> must be declared by that plugin (spec/04); others are dropped with a warning
  const warnings = [
    ...(r.warnings || []),
    ...(!r.veto && !opts.delete ? h.checkPluginMetadata(type, r.subject) : []),
  ];
  await settle(h);
  return {
    record: opts.delete ? record : r.subject,
    veto: r.veto || null,
    warnings,
  };
}

/** Fire the after hooks once core has written (or deleted) the record. */
async function after(site, type, record, previous, opts = {}) {
  const h = await hookHost(site, opts);
  if (!h) {
    return { warnings: [] };
  }
  const op = opts.delete ? "delete" : previous ? "update" : "create";
  const r = await h.fire(`entity.after.${op}`, record, {
    entity: type,
    previous,
  });
  activity(h, recordActivity(type, op, record, previous, site, opts.operation));
  await settle(h);
  return { warnings: r.warnings || [] };
}

/**
 * An event that is not a record save (spec/06): a site about to be created, duplicated, archived, restored or exported, a
 * sign-in or sign-out, a git commit. With `site` the site's engine answers (system plugins and that site's own);
 * with null the system engine does. Returns { veto, warnings }: when `veto` is set on a before hook, core must not
 * go on. What a hook returns is not applied. With no active plugin nothing runs, and a failure in the engine never
 * fails the operation.
 */
async function event(site, hook, subject, opts = {}) {
  const none = { veto: null, warnings: [] };
  if (process.env.HAXCMS_PLUGINS === "off") {
    return none;
  }
  try {
    if (!(await engineAvailable())) {
      return none;
    }
    const root = await rootHost(site && site.manifest ? site : null, opts.root);
    if (!root.hasActive()) {
      return none;
    }
    const h =
      site && site.manifest ? await host(site, opts) : await systemHost(opts);
    const r = await h.fire(hook, subject, opts.extra || {});
    if (ACTIVITY_EVENTS[hook]) {
      activity(h, ACTIVITY_EVENTS[hook](subject || {}));
    }
    await settle(h);
    return { veto: r.veto || null, warnings: r.warnings || [] };
  } catch {
    return none;
  }
}

/**
 * A site hook whose subscribers may change what core hands them, and core uses what they leave (describe.before,
 * spec/06). With plugins off, no engine, or no active plugin the subject comes back as it went in, and a failure in
 * the engine never fails the caller. Core still checks the result before using it.
 * @param {object} site the HAXCMSSite
 * @param {string} hook the hook
 * @param {object} subject what core hands the subscribers
 * @param {{root?: string, extra?: object}} [opts]
 * @returns {Promise<object>} the subject the subscribers leave
 */
async function alter(site, hook, subject, opts = {}) {
  if (process.env.HAXCMS_PLUGINS === "off") {
    return subject;
  }
  try {
    if (!(await listening(site, opts))) {
      return subject;
    }
    const h = await host(site, opts);
    const r = await h.fire(hook, subject, opts.extra || {});
    await settle(h);
    return r && r.subject !== undefined ? r.subject : subject;
  } catch {
    return subject;
  }
}

/** The signed-in user as plugins see it (limited fields; spec/08), or null for a visitor. */
function userRecord(name) {
  return name
    ? { id: name, name, displayName: name, roles: ["admin"], avatar: null }
    : null;
}

/** The site summary the site lifecycle hooks carry: { id, name, title, path, theme, owner }. */
function siteSummary(site, extra = {}) {
  const m = (site && site.manifest) || {};
  const meta = m.metadata || {};
  return {
    id: m.id || null,
    name: (meta.site && meta.site.name) || (site && site.name) || null,
    title: m.title || null,
    path: (site && site.siteDirectory) || null,
    theme: (meta.theme && meta.theme.element) || null,
    owner: (meta.author && meta.author.name) || m.author || null,
    ...extra,
  };
}

/**
 * For a core operation other than the page save that is about to write one page (a block edit, a restored
 * revision, a change to a page's details): the page before hooks. Returns { veto, after }: on a veto core must not
 * write; otherwise it writes and then awaits after(stored). What the hooks return is not applied.
 */
async function pageSave(site, record, previous, opts = {}) {
  const { veto, after: done } = await recordSave(
    site,
    "page",
    record,
    previous,
    opts,
  );
  return { veto, after: done };
}

/**
 * The before hooks for one record a route is about to write or delete (opts.delete), with `site` null for a record
 * of the system. Returns { veto, record, after }: on a veto core must not write; otherwise it writes, taking from
 * `record` (what the hooks left) only what spec/06 says core takes for that type, and then awaits after(stored).
 *
 * Only a route a person's save goes through calls this. What core writes on its own (detected themes added to the
 * list, the move of page-based regions, a new site's records from a Kit or an import) fires nothing.
 */
async function recordSave(site, type, record, previous, opts = {}) {
  if (!(await hookHost(site, opts))) {
    return { veto: null, record, after: async () => {} };
  }
  const plain = (v) => (v ? JSON.parse(JSON.stringify(v)) : v);
  const was = plain(previous);
  const pre = await before(site, type, plain(record), was, opts);
  if (pre.veto) {
    return { veto: pre.veto, record, after: async () => {} };
  }
  return {
    veto: null,
    record: pre.record,
    after: async (stored) => {
      try {
        await after(site, type, plain(stored || record), was, opts);
      } catch {
        // the record is written; a plugin failing afterwards never undoes it
      }
    },
  };
}

/** Thrown inside a settings write a plugin refused, so nothing is written; a route answers it with refuse(). */
class PluginRefusal extends Error {
  constructor(veto) {
    super(veto.message);
    this.name = "PluginRefusal";
    this.veto = veto;
  }
}

/**
 * The entity hooks around one settings document: a theme's settings on a site (theme-settings), or with `site` null
 * a system setting (config). A settings writer calls ask(next, previous) inside its write lock with the document it
 * is about to store (null when it is about to remove it) and the stored one (null when there is none), then
 * saved(stored) once it is written. The hooks see { id, values }; what they return is not applied, so a plugin can
 * refuse a setting but never change one. ask throws PluginRefusal on a veto. Never used for a document that holds
 * secrets (secret-config).
 */
function settingsSave(site, type, id, opts = {}) {
  const doc = (values) => (values ? { id, values } : null);
  let save = null;
  return {
    ask: async (next, previous) => {
      const gone = next === null;
      if (gone && !previous) {
        return;
      }
      save = await recordSave(
        site,
        type,
        doc(gone ? previous : next),
        gone ? null : doc(previous),
        gone ? { ...opts, delete: true } : opts,
      );
      if (save.veto) {
        throw new PluginRefusal(save.veto);
      }
    },
    saved: async (stored) => {
      if (save) {
        await save.after(doc(stored));
      }
    },
  };
}

/** Answer a request that a plugin refused. */
function refuse(res, veto) {
  const status = veto.status || 409;
  return res
    .status(status)
    .json({ status, data: { message: veto.message, plugin: veto.plugin } });
}

/** The site record the manifest hooks carry: what site.json says about the site itself, without its pages. */
function siteRecord(site) {
  const m = (site && site.manifest) || {};
  return {
    id: m.id,
    title: m.title,
    description: m.description,
    metadata: JSON.parse(JSON.stringify(m.metadata || {})),
  };
}

/**
 * For a core operation that has changed site.manifest in memory and is about to write site.json (a settings
 * screen, a slug clean-up): the manifest before hooks, with the stored site as ctx.previous, so a theme change
 * made anywhere fires theme.before.change. `opts.stored` is a function that loads the site as it is on disk; it is
 * called only when a plugin is listening. Returns { veto, after }: on a veto core must not write; otherwise it
 * writes and then awaits after(). As in saveManifest, the only thing taken from what the hooks return is the
 * plugins' own metadata.plugins fields.
 */
async function siteSave(site, opts = {}) {
  const idle = { veto: null, after: async () => {} };
  if (process.env.HAXCMS_PLUGINS === "off" || !(await listening(site, opts))) {
    return idle;
  }
  const stored = typeof opts.stored === "function" ? await opts.stored() : null;
  const previous = stored && stored.manifest ? siteRecord(stored) : null;
  const pre = await before(site, "site", siteRecord(site), previous, opts);
  if (pre.veto) {
    return { veto: pre.veto, after: idle.after };
  }
  if (pre.record && pre.record.metadata && pre.record.metadata.plugins) {
    site.manifest.metadata.plugins = pre.record.metadata.plugins;
  }
  return {
    veto: null,
    after: async () => {
      try {
        await after(site, "site", pre.record, previous, opts);
      } catch {
        // site.json is written; a plugin failing afterwards never undoes it
      }
    },
  };
}

/**
 * Several records changed by one core operation (the outline save, a bulk page create): the before hooks for all of
 * them, in one bulk transaction whose origin names the operation, so a plugin sees one transaction and can tell
 * which operation it is (transaction.before.start, ctx.transaction.origin). `changes` is a list of
 * { op: "create" | "update" | "delete", record, previous }. Returns { veto, warnings }: the first veto stops the
 * rest, and core must then write nothing. What the hooks return is not applied: these operations change structure,
 * and a plugin that changes a page does it on that page's own save.
 */
async function beforeMany(site, type, changes, opts = {}) {
  if (!changes.length || !(await listening(site, opts))) {
    return { veto: null, warnings: [] };
  }
  const h = await host(site, opts);
  let veto = null;
  const warnings = [];
  await h.transaction(
    async () => {
      for (const c of changes) {
        const r = await h.fire(`entity.before.${c.op}`, c.record, {
          entity: type,
          previous: c.previous || undefined,
        });
        warnings.push(...(r.warnings || []));
        if (r.veto) {
          veto = r.veto;
          return;
        }
      }
    },
    { bulk: true, origin: opts.origin || "core" },
  );
  await settle(h);
  return { veto, warnings };
}

/**
 * The after hooks for the same changes, once core has written all of them. Inside operation() they join the
 * operation's transaction (one for the whole request); called alone, they open a bulk transaction of their own.
 */
async function afterMany(site, type, changes, opts = {}) {
  if (!changes.length || !(await listening(site, opts))) {
    return { warnings: [] };
  }
  const h = await host(site, opts);
  const warnings = [];
  await h.transaction(
    async () => {
      for (const c of changes) {
        const r = await h.fire(`entity.after.${c.op}`, c.record, {
          entity: type,
          previous: c.previous || undefined,
        });
        warnings.push(...(r.warnings || []));
      }
    },
    { bulk: true, origin: opts.origin || "core" },
  );
  // an outline save sends every page; only those whose outline fields
  // changed count as saved, so the log matches the save's own "N pages will
  // be updated" (haxtheweb/issues#3508). The hooks above still see them all.
  const counted = changes.filter(
    (c) => c.op !== "update" || outlineFieldsChanged(c.previous, c.record),
  );
  const counts = ["create", "update", "delete"]
    .map((op) => [op, counted.filter((c) => c.op === op).length])
    .filter(([, n]) => n > 0);
  activity(h, bulkActivity(type, opts.origin, counts, site));
  await settle(h);
  return { warnings };
}

// the outline fields a person changes in the outline designer; a page whose
// values are the same before and after was sent but not changed
const OUTLINE_FIELDS = ["title", "slug", "parent", "order"];
const OUTLINE_METADATA_FIELDS = ["published", "hideInMenu", "locked"];
function outlineValue(value) {
  return value === undefined || value === null ? "" : String(value);
}
function outlineFieldsChanged(previous, record) {
  if (!previous || typeof previous !== "object") {
    return true;
  }
  const r = record && typeof record === "object" ? record : {};
  for (const f of OUTLINE_FIELDS) {
    if (outlineValue(previous[f]) !== outlineValue(r[f])) {
      return true;
    }
  }
  const pm =
    previous.metadata && typeof previous.metadata === "object"
      ? previous.metadata
      : {};
  const rm = r.metadata && typeof r.metadata === "object" ? r.metadata : {};
  // no published flag is published (structureHistory.js reads it the same)
  const flag = (m, f) =>
    f === "published"
      ? m[f] === false || m[f] === "false"
        ? "false"
        : "true"
      : m[f] === true || m[f] === "true"
        ? "true"
        : "false";
  for (const f of OUTLINE_METADATA_FIELDS) {
    if (flag(pm, f) !== flag(rm, f)) {
      return true;
    }
  }
  return false;
}

/**
 * What an outline save is about to do to each page, from the stored items and the submitted ones: a submitted item
 * marked delete whose page exists is a delete, one whose id is stored is an update, any other is a create.
 */
function outlineChanges(stored, submitted) {
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const byId = new Map();
  for (const it of stored || []) {
    if (it && it.id !== undefined && it.id !== null) {
      byId.set(String(it.id), it);
    }
  }
  const out = [];
  for (const raw of submitted || []) {
    if (!raw || typeof raw !== "object") {
      continue;
    }
    const before = byId.get(String(raw.id));
    const gone = raw.delete === true || raw.delete === "true";
    if (gone) {
      if (before) {
        out.push({ op: "delete", record: plain(before), previous: null });
      }
      continue;
    }
    const record = plain(raw);
    delete record.delete;
    delete record.content;
    delete record.contents;
    out.push(
      before
        ? {
            op: "update",
            record: { ...plain(before), ...record },
            previous: plain(before),
          }
        : { op: "create", record, previous: null },
    );
  }
  return out;
}

/**
 * The file an address under a site asks for, when an active plugin of that site wrote it (pluginFiles.js); null
 * otherwise. `requestPath` is decoded and below the site: /events.ics
 */
async function managedFile(site, requestPath, opts = {}) {
  if (
    process.env.HAXCMS_PLUGINS === "off" ||
    !pluginFiles.pluginMayOwn(String(requestPath || "").replace(/^\//, "")) ||
    !(await listening(site, opts))
  ) {
    return null;
  }
  return pluginFiles.fileFor(
    site.siteDirectory,
    (await rootHost(site, opts.root)).plugins,
    requestPath,
  );
}

/** rebuild.before / rebuild.after around core's managed-file rewrite (updateAlternateFormats). */
async function rebuild(site, reason = "save", opts = {}) {
  if (!(await listening(site, opts))) {
    return null;
  }
  const h = await host(site, opts);
  const result = await h.rebuild(reason);
  await settle(h);
  return result;
}

// ---- the registry (spec/03) ----
/** Sites that enabled a plugin themselves: { pluginId: [site folder names] }, from each site's plugin records. */
function sitesUsing(root, config, sitesDirectory) {
  const out = {};
  const base = path.join(root, sitesDirectory || "_sites");
  if (!fs.existsSync(base)) {
    return out;
  }
  for (const name of fs.readdirSync(base).sort()) {
    const dir = path.join(base, name);
    const manifest = readJson(path.join(dir, "site.json"), null);
    if (!manifest || manifest.id == null) {
      continue;
    }
    for (const id of records.enabledIds(config, {
      siteDirectory: dir,
      id: manifest.id,
    })) {
      out[id] = out[id] || [];
      out[id].push(name);
    }
  }
  return out;
}

/**
 * Whether this site is the whole HAXcms (spec/03, Single-site settings): one site served on its own, with no system
 * screen to keep system settings in, so Site Settings saves them. What the running server serves wins over the
 * config's profile, which may describe the multi-site HAXcms the same config folder is also used for. Never on
 * HAXiam, where a site owner is not the administrator.
 *
 * Security (haxtheweb/issues#3447): never when the system config folder is inside the site's own folder. That folder
 * is committed and published, and system settings include API keys.
 */
function siteIsSystem(site, root) {
  let haxcms = null;
  try {
    // required lazily: HAXCMS.js requires the modules that require this one
    haxcms = require("../HAXCMS.js").HAXCMS;
  } catch {
    return false;
  }
  if (!haxcms || !site || !site.siteDirectory) {
    return false;
  }
  const profile =
    typeof haxcms.getDeploymentProfile === "function"
      ? haxcms.getDeploymentProfile()
      : "";
  if ((haxcms.config && haxcms.config.iam) || profile === "haxiam-managed") {
    return false;
  }
  const mode = haxcms.runtimeServerMode;
  if (mode ? mode !== "single-site" : profile !== "single-site") {
    return false;
  }
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const inside = path.relative(
    real(site.siteDirectory),
    real(configDirOf(root)),
  );
  return (
    inside !== "" &&
    (inside.split(path.sep)[0] === ".." || path.isAbsolute(inside))
  );
}

/**
 * Whether a scope saves a plugin's settings: the system saves system settings, a site its own (settingsScope site or
 * both), and a site that is the whole HAXcms saves both kinds.
 */
function savesSettingsIn(site, manifest, root) {
  const scope = (manifest && manifest.settingsScope) || "system";
  if (!site) {
    return scope !== "site";
  }
  return scope !== "system" || siteIsSystem(site, root);
}

/**
 * The registry for the system (site null) or for one site: one entry per installed plugin with its status, what it
 * needs from a backend, how it fits each target and what is limited here (spec/03, spec/14). opts.lang puts what each
 * says about itself in that language, where the plugin has it (pluginLocales.js).
 */
async function registry(site, opts = {}) {
  const root = haxRootOf(opts.root);
  const h = site ? await host(site, opts) : await systemHost(opts);
  if (!h) {
    return [];
  }
  const system = deploymentConfig(opts.root);
  const own = site ? records.enabledIds(configDirOf(opts.root), site) : [];
  const using = site
    ? {}
    : sitesUsing(root, configDirOf(opts.root), opts.sitesDirectory);
  return h.registry().map((e) => {
    const entry = {
      ...e,
      locked: system.locked.includes(e.id),
      blocked: system.blocked.includes(e.id),
      scope: system.enabled.includes(e.id)
        ? "system"
        : own.includes(e.id)
          ? "site"
          : null,
      // whether this scope saves its settings form, so a screen only offers one it can save (spec/03)
      settingsEditable:
        e.settingsForm === true &&
        savesSettingsIn(site, (h.get(e.id) || {}).manifest, opts.root),
    };
    if (!site) {
      entry.sites = using[e.id] || [];
    }
    return localizeEntry(entry, (h.get(e.id) || {}).dir, opts.lang);
  });
}

async function entryOf(site, id, opts) {
  return (await registry(site, opts)).find((e) => e.id === id) || null;
}

// a set of enable choices from a request: a plain object, or nothing
const choicesFrom = (v) =>
  v && typeof v === "object" && !Array.isArray(v) ? v : undefined;

/**
 * Turn a plugin with everySite on for every site, site by site (spec/03, Every site), the same as
 * `hax plugin enable <id> --all-sites`: each site runs its own lifecycle hooks with its own choices and can turn it
 * off again. Answers with the system registry entry (its sites: where it is on) and siteResults, each site's result.
 */
async function enableEverySite(id, p, opts) {
  const refusals = (await engine()).REGISTRY_REFUSALS;
  if (!p.manifest || p.manifest.everySite !== true) {
    return { status: 409, body: { error: refusals.notEverySite } };
  }
  // required lazily: HAXCMS.js requires the modules that require this one
  const { HAXCMS } = require("../HAXCMS.js");
  const base = path.join(haxRootOf(opts.root), opts.sitesDirectory || "_sites");
  const names = fs.existsSync(base) ? fs.readdirSync(base).sort() : [];
  const siteResults = [];
  for (const name of names) {
    if (!readJson(path.join(base, name, "site.json"), null)) {
      continue;
    }
    const site = await HAXCMS.loadSite(name);
    if (!site || !site.manifest) {
      continue;
    }
    const r = await enable(site, id, {
      ...opts,
      everySite: false,
    });
    siteResults.push({
      site: name,
      status: r.status,
      ...(r.status !== 200 && r.body && r.body.error
        ? { error: r.body.error }
        : {}),
    });
  }
  return {
    status: 200,
    // the entry's sites lists where it is on now; siteResults says how each site's enable went
    body: { ...(await entryOf(null, id, opts)), siteResults },
  };
}

/**
 * Enable a plugin for the system (site null) or for one site. Runs the engine's enable (install hooks on a first
 * enable, plugin.before.enable, requirements) and writes the registry file only when that succeeded.
 * opts.options are its enable choices (spec/03): checked by the engine (400 when refused), kept on its record and
 * answered back. opts.everySite on a system enable turns it on site by site instead (enableEverySite).
 * Returns { status, body }.
 */
async function enable(site, id, opts = {}) {
  const refusals = (await engine()).REGISTRY_REFUSALS;
  if (!ID.test(String(id))) {
    return { status: 404, body: { error: refusals.notInstalled } };
  }
  const system = deploymentConfig(opts.root);
  if (system.blocked.includes(id)) {
    return { status: 409, body: { error: refusals.blocked } };
  }
  const h = site ? await host(site, opts) : await systemHost(opts);
  const p = h && h.get(id);
  if (!p) {
    return { status: 404, body: { error: refusals.notInstalled } };
  }
  if (!site && opts.everySite === true) {
    return enableEverySite(id, p, opts);
  }
  if (site) {
    // install and enable hooks may read the site's records, which are not read while nothing is active
    h.hydrate();
  }
  if (site && p.tier !== "site" && system.enabled.includes(id)) {
    // already on for every site: nothing to record for this one
    return { status: 200, body: await entryOf(site, id, opts) };
  }
  // already on: nothing runs again, and the choices it was turned on with stay (choosing again is off and on)
  const already = p.status === "active" || p.status === "inactive";
  const r = already
    ? { status: 200 }
    : await h.enable(id, {
        options: choicesFrom(opts.options),
        // the fresh sign-in check the caller proved, when the plugin asks for one (spec/03)
        reauth: typeof opts.reauth === "string" ? opts.reauth : null,
      });
  if (r.status !== 200) {
    return r;
  }
  const options = already
    ? records.optionsOf(configDirOf(opts.root), site, id)
    : (r.body && r.body.options) || null;
  await records.markEnabled(configDirOf(opts.root), site, id, {
    version: p.manifest.version,
    by: opts.user && opts.user.name ? opts.user.name : "",
    options,
  });
  if (site) {
    // a static-capable plugin goes on the site's own list, so the site runs
    // it when it is built from its folder alone (spec/03)
    await sitePluginList.record(site, p.manifest, true);
    if (!already) {
      await writeManagedAgain(site, p, opts);
    }
  }
  if (!site) {
    // every site's engine has to see the new system list
    reset();
  }
  schedulesChanged(opts.root);
  const entry = await entryOf(site, id, opts);
  return {
    status: 200,
    body: options && entry ? { ...entry, options } : entry,
  };
}

/**
 * The scope of the fresh sign-in check that turning this plugin on asks for (spec/03, haxtheweb/issues#3505):
 * `<id>.enable` when its manifest says `reauthentication.enable`, otherwise null. The route checks the caller's nonce
 * for it and passes it to enable() as opts.reauth; a caller with none (a Kit, an import) leaves the plugin off.
 */
async function enableReauthScope(site, id, opts = {}) {
  if (!ID.test(String(id))) {
    return null;
  }
  const h = site ? await host(site, opts) : await systemHost(opts);
  const p = h && h.get(id);
  const declared = p && p.manifest ? p.manifest.reauthentication : null;
  return declared && typeof declared === "object" && declared.enable
    ? `${id}.enable`
    : null;
}

/** Disable a plugin for the system or for one site. Refusals come from the engine (required, dependents). */
async function disable(site, id, opts = {}) {
  const refusals = (await engine()).REGISTRY_REFUSALS;
  if (!ID.test(String(id))) {
    return { status: 404, body: { error: refusals.notInstalled } };
  }
  const system = deploymentConfig(opts.root);
  const h = site ? await host(site, opts) : await systemHost(opts);
  const p = h && h.get(id);
  if (!p) {
    return { status: 404, body: { error: refusals.notInstalled } };
  }
  if (system.locked.includes(id)) {
    return { status: 409, body: { error: refusals.locked } };
  }
  if (site && system.enabled.includes(id)) {
    return { status: 409, body: { error: refusals.systemEnabled } };
  }
  // its disable hooks get back the choices it was turned on with, so they can undo what those set up
  const r = await h.disable(id, {
    options: records.optionsOf(configDirOf(opts.root), site, id),
  });
  if (r.status !== 200) {
    return r;
  }
  await records.markDisabled(configDirOf(opts.root), site, id);
  if (site) {
    await sitePluginList.record(site, p.manifest, false);
    // what it generated goes with it; its settings and records stay (spec/03)
    try {
      pluginFiles.removePluginFiles(
        site.siteDirectory,
        p,
        (await rootHost(site, opts.root)).plugins,
      );
    } catch (e) {
      console.warn(
        `HAXcms plugins: ${id}: its files could not be removed: ${e && e.message}`,
      );
    }
  }
  reset();
  schedulesChanged(opts.root);
  const entry = await entryOf(site, id, opts);
  return {
    status: 200,
    body: r.body && r.body.inUse ? { ...entry, inUse: r.body.inUse } : entry,
  };
}

// ---- settings (spec/13 section 7) ----
/** A plugin's settings form and values for the system (site null) or one site; secrets come back as set or not. */
async function settings(site, id, opts = {}) {
  const refusals = (await engine()).REGISTRY_REFUSALS;
  const h = site ? await host(site, opts) : await systemHost(opts);
  const view = h && ID.test(String(id)) ? h.settingsView(id) : null;
  return view
    ? {
        status: 200,
        body: localizeSettings(view, h.get(id).dir, opts.lang),
      }
    : { status: 404, body: { error: refusals.notInstalled } };
}

/**
 * Save a plugin's settings. The system saves system-scope settings; a site saves its own only for a plugin whose
 * settingsScope is site or both, unless the site is the whole HAXcms (siteIsSystem). System settings go to the system
 * config folder either way. Validation and the config hooks run in the engine; a secret left out or sent
 * empty keeps its stored value.
 */
async function saveSettings(site, id, values, opts = {}) {
  const refusals = (await engine()).REGISTRY_REFUSALS;
  const h = site ? await host(site, opts) : await systemHost(opts);
  const p = h && ID.test(String(id)) ? h.get(id) : null;
  if (!p || p.status === "available" || p.status === "refused") {
    return { status: 404, body: { error: refusals.notInstalled } };
  }
  if (!savesSettingsIn(site, p.manifest, opts.root)) {
    return { status: 409, body: { error: refusals.settingsScope } };
  }
  if (site) {
    h.hydrate();
  }
  const secret = h.secretFields(p);
  const clean = {};
  const input =
    values && typeof values === "object" && !Array.isArray(values)
      ? values
      : {};
  for (const [k, v] of Object.entries(input)) {
    if (secret.has(k) && (v === "" || v === null || v === undefined)) {
      continue;
    }
    clean[k] = v;
  }
  const r = await h.saveConfig(id, clean);
  if (r.status !== 200) {
    return r;
  }
  const body = localizeSettings(h.settingsView(id), p.dir, opts.lang);
  // every loaded site's engine holds a copy of the system settings: load them again, so a key set for everyone works
  // on each site at once
  if (!site || (p.manifest.settingsScope || "system") === "system") {
    reset();
  }
  await writeManagedAgain(site, p, opts);
  return { status: 200, body };
}

/**
 * A site plugin that writes managed files (the feeds plugin's rss.xml) writes them again when its settings change
 * and when it is turned on, not at the next page save. That is stored by then, so a failed rebuild never fails it.
 */
async function writeManagedAgain(site, p, opts) {
  const can = (p.manifest && p.manifest.capabilities) || [];
  if (!site || !can.includes("output:managedFiles")) {
    return;
  }
  try {
    await rebuild(site, "save", opts);
  } catch (e) {
    console.warn(`HAXcms plugins: rebuild failed: ${e && e.message}`);
  }
}

/**
 * Where this backend's HAXcms lives, for an embedding runtime or a test that sets it up before any request. The
 * cached engines are dropped so the next call reads the new place.
 * @param {{root: string, configDirectory?: string}} opts configDirectory: the system config folder, when it is not
 *   <root>/_config
 */
function configure(opts = {}) {
  state.root = opts && opts.root ? String(opts.root) : null;
  state.configDirectory =
    opts && opts.configDirectory ? String(opts.configDirectory) : null;
  reset();
}

/** Read plugin folders and registry files again (after an embedding runtime put its plugins in place). */
function rescan() {
  reset();
}

/**
 * Hand over a plugin's entry module already loaded (spec/13 section 3): haxcms-browser's Worker cannot import a file.
 * @param {string} id the plugin id
 * @param {object} mod its entry module
 */
function provideModule(id, mod) {
  if (!ID.test(String(id || "")) || !mod) {
    throw new Error("provideModule needs a plugin id and its module");
  }
  state.provided.set(id, mod);
  reset();
}

/**
 * Fire a system-scope hook core defines (the bell, What's New) and answer the subject the subscribers leave. With
 * plugins off, no engine, or no plugin active, the subject comes back as it went in. `opts.check(value, pluginId,
 * subjectSoFar)` is core's own check of each subscriber's return (spec/13 section 6).
 * @param {string} name the hook
 * @param {object} subject what core hands the subscribers
 * @param {{HAXCMS?: object, root?: string, user?: object|null, check?: Function}} [opts]
 */
async function fire(name, subject, opts = {}) {
  if (process.env.HAXCMS_PLUGINS === "off" || !(await engineAvailable())) {
    return subject;
  }
  const root =
    opts.root ||
    (opts.HAXCMS && opts.HAXCMS.HAXCMS_ROOT
      ? String(opts.HAXCMS.HAXCMS_ROOT)
      : undefined);
  let h;
  try {
    h = await systemHost({ root, user: opts.user || null });
  } catch (e) {
    console.error(
      `HAXcms plugins: ${name} skipped, the plugin engine did not start: ${e && e.message}`,
    );
    return subject;
  }
  if (!h || !h.hasActive()) {
    return subject;
  }
  const r = await h.fire(name, subject, {
    check: typeof opts.check === "function" ? opts.check : undefined,
  });
  await settle(h);
  return r && r.subject !== undefined ? r.subject : subject;
}

module.exports = {
  // where the deployment config (locked, blocked) lives for a HAXcms root; an embedding runtime writes its locks there
  deploymentFile: (root) => deploymentFile(configDirOf(root)),
  configDirOf,
  configure,
  rescan,
  provideModule,
  fire,
  alter,
  SPEC_VERSION: specVersion(),
  pageSave,
  recordSave,
  settingsSave,
  PluginRefusal,
  refuse,
  siteRecord,
  siteSave,
  log,
  settle,
  siteListWarnings,
  activityLabel,
  recordActivity,
  bulkActivity,
  engineAvailable,
  // for tests: `loadEngine` replaces how the engine is loaded, `engine` and `engineMissing` are what was found
  _state: state,
  event,
  userRecord,
  siteSummary,
  beforeMany,
  afterMany,
  operation,
  outlineChanges,
  listening,
  mailService,
  systemImplementers,
  sendMailThrough,
  fireMail,
  settings,
  saveSettings,
  host,
  systemHost,
  scheduleReader,
  scheduleTitles,
  runSchedule,
  reset,
  before,
  after,
  rebuild,
  managedFile,
  registry,
  enable,
  enableReauthScope,
  disable,
  target,
  pluginDirsFor,
  deploymentConfig,
  readDeploymentFile,
  // the plugin records (plugin entity): what each scope enabled and its settings
  records,
};
