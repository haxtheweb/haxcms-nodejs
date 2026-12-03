/**
 * The plugin platform's first landing: browser first (haxtheweb/issues#3172,
 * spec: https://github.com/haxtheweb/haxcms-plugins spec/10 "Browser first").
 *
 * What it does:
 * - discovers plugins in system core (src/plugins/<id>/, empty: HAXcms ships
 *   no plugins yet) and system contrib (<HAXCMS_ROOT>/_plugins/<id>/);
 * - reads and checks each plugin.yaml (required keys, unknown keys,
 *   specVersion, runtimes, targets, hook names);
 * - applies the registry (<config>/plugins/plugins.yaml: enabled, locked,
 *   blocked) and the deployment target (HAXCMS_TARGET: server, desktop, cli,
 *   browser; server when unset);
 * - loads an active plugin's Node entry on first use (or takes the module an
 *   embedding runtime provided, spec/13 section 3) and fires the hooks this
 *   landing fires, in priority then cascade order.
 *
 * Invariants:
 * - Nothing loads unless a plugin is installed and enabled. With no plugins
 *   on disk (every server today) every hook fires into an empty list and
 *   the subject comes back unchanged.
 * - One bad plugin never breaks a request: a manifest that fails its checks
 *   is refused, an entry that will not load is failed, a hook that throws
 *   or runs past its timeout is logged and skipped, each with its reason in
 *   the registry.
 * - Core checks what a hook returns (opts.check) before the next
 *   subscriber or core sees it.
 * - A plugin using a manifest key this landing does not load (routes,
 *   stores, contracts, ...) is inactive, never half running.
 *
 * Mirrors haxcms-php lib/plugins/PluginSystem.php.
 */
const fs = require("fs");
const path = require("path");
const YAML = require("yaml");
const SPEC = require("./plugin-spec.json");

const RUNTIME = "nodejs";
const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const HOOK_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*(\.[a-z][a-zA-Z]*)+$/;
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 30000;
/** the hooks core fires in this landing (spec/10) */
const FIRED_HOOKS = [
  "notifications.before.read",
  "notifications.after.read",
  "announcements.before.read",
  "announcements.after.read",
];
/** manifest keys this landing does not load yet: a plugin using one stays inactive */
const NOT_LOADED_YET = [
  "openapi",
  "entities",
  "contracts",
  "datastores",
  "admin",
  "implements",
  "hookDefinitions",
  "registries",
  "assets",
  "schedules",
  "legacy",
  "dependencies",
  "managedFiles",
];
const KNOWN_HOOKS = new Set(SPEC.hooks.map((h) => h.name));
const CORE_DIR = path.join(__dirname, "..", "..", "plugins");

const state = {
  /** set by configure() or worked out from HAXCMS on first use */
  root: null,
  configured: false,
  configDir: null,
  version: "",
  scanned: null,
  modules: new Map(),
  provided: new Map(),
  running: new Set(),
};

/** where this backend runs (spec/14) */
function target() {
  const t = String(process.env.HAXCMS_TARGET || "server");
  return SPEC.targets.includes(t) ? t : "server";
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readYaml(file) {
  const text = readText(file);
  if (text === null) {
    return null;
  }
  try {
    return YAML.parse(text);
  } catch {
    return undefined;
  }
}

function isObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** pre-1.0 a newer minor is refused, after that a newer major (spec/02) */
function specSupported(v) {
  const [maj, min] = String(v).split(".").map(Number);
  const [smaj, smin] = SPEC.specVersion.split(".").map(Number);
  return smaj === 0 ? maj === 0 && min <= smin : maj <= smaj;
}

/**
 * Point the platform at a HAXcms root (and its _config folder). Worked out
 * from HAXCMS on first use; tests and embedding runtimes may set it, and
 * `pinned` keeps it through rescan().
 * @param {{root: string, configDir?: string, version?: string, pinned?: boolean}} opts
 */
function configure(opts) {
  state.configured = Boolean(opts.pinned);
  state.root = opts.root;
  state.configDir = opts.configDir || path.join(opts.root, "_config");
  state.version = opts.version ? String(opts.version) : "";
  state.scanned = null;
}

function ensureConfigured(HAXCMS) {
  if (state.root) {
    return;
  }
  const H = HAXCMS || require("../HAXCMS.js").HAXCMS;
  const root = H && H.HAXCMS_ROOT ? String(H.HAXCMS_ROOT) : process.cwd();
  // the same files HAXCMS.getHAXCMSVersion reads
  let version = "";
  for (const file of [
    path.join(__dirname, "..", "..", ".version"),
    path.join(__dirname, "..", "..", "public", "VERSION.txt"),
  ]) {
    const text = readText(file);
    if (text && text.trim()) {
      version = text.trim();
      break;
    }
  }
  configure({
    root,
    configDir:
      H && H.configDirectory
        ? String(H.configDirectory)
        : path.join(root, "_config"),
    version,
  });
}

/** the deployment's registry: what is enabled, locked and blocked */
function readRegistry() {
  const doc = readYaml(path.join(state.configDir, "plugins", "plugins.yaml"));
  const ids = (v) =>
    Array.isArray(v)
      ? v.filter((x) => typeof x === "string" && ID.test(x))
      : [];
  const d = isObject(doc) ? doc : {};
  return {
    enabled: ids(d.enabled),
    locked: ids(d.locked),
    blocked: ids(d.blocked),
  };
}

function pluginFolders() {
  const out = [];
  const tiers = [
    ["system-core", CORE_DIR],
    ["system-contrib", path.join(state.root, "_plugins")],
  ];
  for (const [tier, dir] of tiers) {
    let names = [];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      if (ID.test(name) && fs.existsSync(path.join(dir, name, "plugin.yaml"))) {
        out.push({ tier, id: name, dir: path.join(dir, name) });
      }
    }
  }
  return out;
}

/** the reasons a manifest is refused; [] when it can load */
function manifestProblems(m, id) {
  if (!isObject(m)) {
    return ["plugin.yaml could not be read"];
  }
  const out = [];
  for (const key of SPEC.requiredKeys) {
    if (m[key] === undefined || m[key] === null || m[key] === "") {
      out.push(`plugin.yaml needs ${key}`);
    }
  }
  for (const key of Object.keys(m)) {
    if (!SPEC.manifestKeys.includes(key)) {
      out.push(`unknown key ${key}`);
    }
  }
  if (m.id !== id) {
    out.push(`id ${m.id} does not match its folder ${id}`);
  }
  if (m.uuid && !UUID.test(String(m.uuid))) {
    out.push("uuid is not a uuid");
  }
  if (m.version && !VERSION.test(String(m.version))) {
    out.push("version is not a version");
  }
  if (m.specVersion && !specSupported(m.specVersion)) {
    out.push(
      `needs plugin spec ${m.specVersion}; this backend supports ${SPEC.specVersion}`,
    );
  }
  const kind = m.kind || "plugin";
  if (!["plugin", "pack"].includes(kind)) {
    out.push("kind must be plugin or pack");
  }
  if (m.targets !== undefined) {
    if (
      !Array.isArray(m.targets) ||
      !m.targets.length ||
      m.targets.some((t) => !SPEC.targets.includes(t))
    ) {
      out.push(`targets must list some of ${SPEC.targets.join(", ")}`);
    }
  }
  if (m.hooks !== undefined) {
    if (!Array.isArray(m.hooks)) {
      out.push("hooks must be a list");
    } else {
      for (const h of m.hooks) {
        if (!isObject(h) || !HOOK_NAME.test(String(h.name || ""))) {
          out.push("a hook subscription needs a well-formed name");
        }
      }
    }
  }
  if (kind === "plugin" && m.entry !== undefined && !isObject(m.entry)) {
    out.push("entry must name a file per runtime");
  }
  return out;
}

/**
 * Every installed plugin with its status, worked out once and kept until
 * rescan(): available, active, inactive, disabled, refused or failed
 */
function scan() {
  if (state.scanned) {
    return state.scanned;
  }
  const registry = readRegistry();
  const t = target();
  const byId = new Map();
  for (const folder of pluginFolders()) {
    // a higher tier wins a name collision (spec/03)
    byId.set(folder.id, folder);
  }
  const plugins = [];
  for (const folder of byId.values()) {
    const manifest = readYaml(path.join(folder.dir, "plugin.yaml"));
    const p = {
      id: folder.id,
      dir: folder.dir,
      tier: folder.tier,
      manifest: isObject(manifest) ? manifest : {},
      status: "available",
      reason: "",
      enabled: false,
      required: false,
      limited: [],
      unmet: [],
    };
    plugins.push(p);
    const problems = manifestProblems(manifest, folder.id);
    if (problems.length) {
      p.status = "refused";
      p.reason = problems.join("; ");
      continue;
    }
    const m = p.manifest;
    const kind = m.kind || "plugin";
    const runtimes = Array.isArray(m.runtimes) ? m.runtimes : [];
    if (kind === "plugin" && m.entry && !runtimes.includes(RUNTIME)) {
      p.status = "refused";
      p.reason = `no ${RUNTIME} implementation: this plugin ships ${runtimes.join(", ") || "no runtime"} only`;
      continue;
    }
    if (registry.blocked.includes(p.id)) {
      p.status = "refused";
      p.reason = "blocked by this deployment";
      continue;
    }
    p.required = Boolean(m.core && m.required && p.tier === "system-core");
    p.enabled =
      p.required ||
      registry.locked.includes(p.id) ||
      registry.enabled.includes(p.id);
    if (!p.enabled) {
      continue;
    }
    if (Array.isArray(m.targets) && !m.targets.includes(t)) {
      p.unmet.push(
        `runs on ${m.targets.join(", ")} only; this backend is ${t}`,
      );
    }
    for (const key of NOT_LOADED_YET) {
      if (m[key] !== undefined) {
        p.unmet.push(`${key} is not loaded by this backend yet`);
      }
    }
    if (kind === "plugin" && m.entry && !m.entry[RUNTIME]) {
      p.unmet.push(`no ${RUNTIME} entry`);
    }
    for (const h of m.hooks || []) {
      if (!FIRED_HOOKS.includes(h.name)) {
        p.limited.push(
          KNOWN_HOOKS.has(h.name)
            ? `hook ${h.name} is not fired by this backend yet`
            : `hook ${h.name} is not a core hook this backend knows`,
        );
      }
    }
    p.status = p.unmet.length ? "inactive" : "active";
    p.reason = p.unmet.join("; ");
  }
  // the loading cascade: tier low to high, then id (spec/06 Ordering)
  const tierRank = { "system-core": 0, "system-contrib": 1 };
  plugins.sort(
    (a, b) => tierRank[a.tier] - tierRank[b.tier] || a.id.localeCompare(b.id),
  );
  state.scanned = plugins;
  return plugins;
}

/**
 * Forget what was found, so the next call looks again (spec/03 rescan);
 * the HAXcms root is worked out again too, unless configure() set it
 */
function rescan() {
  if (!state.configured) {
    state.root = null;
  }
  state.scanned = null;
  state.modules.clear();
}

/**
 * An embedding runtime (haxcms-browser) hands over a plugin's entry module
 * it bundled, used instead of importing entry.nodejs (spec/13 section 3)
 */
function provideModule(id, mod) {
  if (!ID.test(String(id || "")) || !mod) {
    throw new Error("provideModule needs a plugin id and its module");
  }
  state.provided.set(id, mod);
  state.modules.delete(id);
}

async function loadModule(p) {
  if (state.modules.has(p.id)) {
    return state.modules.get(p.id);
  }
  let mod = state.provided.get(p.id) || null;
  if (!mod) {
    const file = path.resolve(p.dir, String(p.manifest.entry[RUNTIME]));
    if (!file.startsWith(p.dir + path.sep)) {
      throw new Error("entry is outside the plugin folder");
    }
    // an ES module entry loads through require (Node 22.12 and later load
    // ES modules this way), which is also what the published build turns
    // a dynamic import into; an entry with top-level await is refused
    mod = require(file);
  }
  const entry =
    mod && mod.default && typeof mod.default === "object" ? mod.default : mod;
  state.modules.set(p.id, entry);
  return entry;
}

/**
 * ctx.package (spec/13 section 4): read a file under the plugin's data/
 * folder, by its path in the plugin ("data/tips.json"), as text (or bytes
 * with { binary: true }); anything outside data/ is refused
 */
function packageReader(p) {
  const base = path.join(p.dir, "data");
  return {
    async read(rel, { binary = false } = {}) {
      const file = path.resolve(p.dir, String(rel || ""));
      if (!file.startsWith(base + path.sep)) {
        throw new Error("package.read is limited to the plugin's data/ folder");
      }
      return binary ? fs.readFileSync(file) : fs.readFileSync(file, "utf8");
    },
  };
}

/**
 * The plugin's settings: config/settings.defaults.json next to its settings
 * form (spec/07), under what this deployment saved in
 * _config/plugins/config/<id>.json
 */
function settingsFor(p) {
  const readJson = (file) => {
    const text = readText(file);
    if (text === null) {
      return null;
    }
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
  const defaults =
    typeof p.manifest.settings === "string"
      ? readJson(
          path.join(
            p.dir,
            path.dirname(p.manifest.settings),
            "settings.defaults.json",
          ),
        )
      : null;
  const saved = readJson(
    path.join(state.configDir, "plugins", "config", `${p.id}.json`),
  );
  return Object.freeze({
    ...(isObject(defaults) ? defaults : {}),
    ...(isObject(saved) ? saved : {}),
  });
}

const clone = (v) =>
  v === undefined ? undefined : JSON.parse(JSON.stringify(v));

function log(level, pluginId, hook, message) {
  const line = `plugins: ${pluginId} ${hook}: ${message}`;
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  }
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out after ${ms} ms`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Fire a core hook. Every active plugin subscribed to it runs in order
 * (priority, higher first, then the loading cascade) with ctx.subject; what
 * it returns goes through opts.check before the next one sees it.
 * @param {string} name a hook from FIRED_HOOKS
 * @param {object} subject
 * @param {{HAXCMS?: object, user?: object, now?: Date,
 *   check?: (returned: *, pluginId: string, previous: object) => object}} [opts]
 * @returns {Promise<object>} the subject after every subscriber
 */
async function fire(name, subject, opts = {}) {
  if (!FIRED_HOOKS.includes(name)) {
    throw new Error(`${name} is not a hook this backend fires`);
  }
  ensureConfigured(opts.HAXCMS);
  const subs = [];
  scan().forEach((p, order) => {
    if (p.status !== "active") {
      return;
    }
    for (const h of p.manifest.hooks || []) {
      if (h.name === name) {
        subs.push({ p, h, order });
      }
    }
  });
  if (!subs.length) {
    return subject;
  }
  subs.sort(
    (a, b) =>
      (Number(b.h.priority) || 0) - (Number(a.h.priority) || 0) ||
      a.order - b.order,
  );
  let current = subject;
  for (const { p, h } of subs) {
    const key = `${p.id} ${name}`;
    // no re-entry (spec/06): a subscriber is not called again for an event its own work caused
    if (state.running.has(key)) {
      continue;
    }
    state.running.add(key);
    try {
      const entry = await loadModule(p);
      const handler = entry && entry.hooks ? entry.hooks[name] : null;
      if (typeof handler !== "function") {
        log("warn", p.id, name, "subscribed with no handler");
        continue;
      }
      const ctx = {
        subject: clone(current),
        previous: null,
        haxcms: { version: state.version, runtime: RUNTIME, target: target() },
        plugin: {
          id: p.id,
          version: String(p.manifest.version),
          scope: "system",
        },
        settings: settingsFor(p),
        package: packageReader(p),
        user: opts.user || null,
        now: () => (opts.now ? new Date(opts.now).getTime() : Date.now()),
        log: {
          info: (m) => log("info", p.id, name, m),
          warn: (m) => log("warn", p.id, name, m),
          error: (m) => log("error", p.id, name, m),
        },
        warn: (m) => log("warn", p.id, name, m),
        pluginEnabled: (id) =>
          scan().some((o) => o.id === id && o.status === "active"),
      };
      const timeout = Math.min(
        MAX_TIMEOUT_MS,
        Math.max(100, Number(h.timeout) || DEFAULT_TIMEOUT_MS),
      );
      const returned = await withTimeout(
        Promise.resolve(handler(ctx)),
        timeout,
      );
      // returning nothing leaves the subject as it was (spec/06 Return contract)
      const next = returned === undefined ? ctx.subject : clone(returned);
      current = opts.check ? opts.check(next, p.id, current) : next;
    } catch (e) {
      if (!state.modules.has(p.id)) {
        // the entry would not load: off, with the error (spec/13 loader step 7)
        p.status = "failed";
        p.reason = `entry did not load: ${e.message}`;
      }
      log("error", p.id, name, e.message);
    } finally {
      state.running.delete(key);
    }
  }
  return current;
}

/** the registry entries GET /system/api/v1/plugins answers (spec/03) */
function registry(HAXCMS) {
  ensureConfigured(HAXCMS);
  return scan().map((p) => ({
    id: p.id,
    title: String(p.manifest.title || p.id),
    description: String(p.manifest.description || ""),
    version: String(p.manifest.version || ""),
    tier: p.tier,
    kind: String(p.manifest.kind || "plugin"),
    status: p.status,
    reason: p.reason,
    enabled: p.enabled,
    required: p.required,
    unmet: p.unmet.slice(),
    limited: p.limited.slice(),
    targets: Array.isArray(p.manifest.targets)
      ? p.manifest.targets.slice()
      : [],
  }));
}

module.exports = {
  FIRED_HOOKS,
  SPEC_VERSION: SPEC.specVersion,
  configure,
  rescan,
  provideModule,
  fire,
  registry,
  target,
};
