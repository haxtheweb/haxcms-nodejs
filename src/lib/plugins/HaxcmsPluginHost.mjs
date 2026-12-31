// DRAFT (plugin platform, contingent on https://github.com/haxtheweb/haxcms-plugins/pull/15).
//
// The plugin engine for one HAXcms site. It reuses the reference engine from the spec package (loading, manifest
// validation, hook dispatch with aliases, priorities, stages and no re-entry, vetoes, transactions, ctx, contracts,
// schedules, requirements) and replaces its in-memory storage with this site's real storage:
//   - page and site records come from site.json and the page files, and saves write them back;
//   - plugin stores live where spec/04 puts them (site: <site>/_config/data/<plugin>/, siteData:
//     <systemConfig>/siteData/<site uuid>/<plugin>/ as the storage resolver gives it, system:
//     <systemConfig>/systemData/<plugin>/), systemConfig being HAXcms's system config folder;
//   - saved settings go to the plugin's record on the plugin entity (pluginRecords.js), never a site folder;
//   - managed files are written into the site folder; ctx.fetch goes through core's safeFetch (SSRF guard) one hop
//     at a time, with the plugin's egress list checked again on every hop;
//   - ctx.now() is the real clock unless a test freezes it.
// Whether HAXcms keeps this shared engine or grows its own is an open question for review (spec/13 section 9).
import {
  MemoryBackend,
  REGISTRY_REFUSALS,
} from "./spec/harness/memory-backend.mjs";

// the registry's refusals, from the engine, so both backends and the reference answer alike
export { REGISTRY_REFUSALS };
import { join, dirname, resolve, sep } from "node:path";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  renameSync,
  readFileSync,
  realpathSync,
  existsSync,
  rmSync,
  statSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import process from "node:process";
import { Buffer } from "node:buffer";
import { setTimeout, clearTimeout } from "node:timers";

// static imports (no createRequire(import.meta.url)): haxcms-browser bundles this module into its Worker, where
// import.meta.url is empty
import JSONOutlineSchemaItem from "../JSONOutlineSchemaItem.js";
import JSONOutlineSchema from "../JSONOutlineSchema.js";
import safeFetchModule from "../safeFetch.js";
import markdownImport from "../markdownImport.js";
import sanitizeContent from "../sanitizeContent.js";
import pathConfinement from "../pathConfinement.js";
import siteTrash from "../siteTrash.js";
import EntityRegistry from "../EntityRegistry.js";
import JosIndexStorage from "../JosIndexStorage.js";
import pluginRecords from "./pluginRecords.js";
import pluginLocales from "./pluginLocales.js";
import traceRecorder from "./traceRecorder.js";
import CORE_CONTRACTS_FILE from "./spec/schema/core-contracts.json" with { type: "json" };
const { safeFetch } = safeFetchModule;
const { sanitizeHTMLForStorage } = sanitizeContent;
const { resolveContainedPath } = pathConfinement;

// what a plugin is told about a file (spec/13, entities.list)
const FILE_FIELDS = [
  "uuid",
  "path",
  "name",
  "mimetype",
  "size",
  "dateCreated",
  "width",
  "height",
];
// how long one hop of ctx.fetch may take (spec/13): core's own limit (15 s) unless the plugin asks, 2 minutes at most
const MAX_FETCH_MS = 120000;
export const fetchTimeout = (ms) =>
  Number.isInteger(ms) && ms > 0 ? Math.min(ms, MAX_FETCH_MS) : undefined;

/**
 * What ctx.fetch sends: the plugin's headers, and HAXcms as the User-Agent when it names none. Some sites, GitHub's
 * API among them, refuse a request without one. Same as haxcms-php's HAXCMSPluginHost::fetchHeaders.
 */
export const fetchHeaders = (headers) => {
  const sent = Object.assign({}, headers);
  if (!Object.keys(sent).some((name) => name.toLowerCase() === "user-agent"))
    sent["user-agent"] = "HAXcms/1.0 (+https://haxtheweb.org)";
  return sent;
};

const clone = (v) =>
  v === undefined ? undefined : JSON.parse(JSON.stringify(v));
// drops "<...>" tag spans (as /<[^>]+>/g does) without a regex sanitizer; the result is a path segment of
// [a-z0-9-] only, never HTML. Same output as haxcms-php's HAXCMSPluginHost::slug.
const withoutTags = (text) => {
  let out = "";
  let i = 0;
  while (i < text.length) {
    // a tag needs at least one character that is not ">" before its closing ">"
    const close =
      text[i] === "<" && i + 1 < text.length && text[i + 1] !== ">"
        ? text.indexOf(">", i + 1)
        : -1;
    if (close !== -1) {
      i = close + 1;
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
};
const slugify = (t) =>
  withoutTags(String(t || "").toLowerCase())
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "page";

// the core contracts a caller picks one implementer for (dispatch: chosen), read once from the spec's contract list
let chosenNames = null;
const chosenContracts = () => {
  if (!chosenNames) {
    const all = CORE_CONTRACTS_FILE.contracts || {};
    chosenNames = Object.keys(all).filter((n) => all[n].dispatch === "chosen");
  }
  return chosenNames;
};
const implementsEntry = (m, name) =>
  (m.implements || [])
    .map((e) => (typeof e === "string" ? { name: e } : e))
    .find((e) => e.name === name) || null;

export class HaxcmsPluginHost extends MemoryBackend {
  /**
   * An embedding runtime (haxcms-browser's Worker) cannot import a file, so it hands a plugin's entry module over
   * already loaded (spec/13 section 3). `providedModules` is shared with lib/plugins/pluginSystem.js.
   * @param {object} p the plugin
   */
  async loadEntry(p) {
    const provided = this.providedModules && this.providedModules.get(p.id);
    if (provided && !p.entry) {
      p.entry =
        provided.default && typeof provided.default === "object"
          ? provided.default
          : provided;
      return;
    }
    return super.loadEntry(p);
  }
  /**
   * @param {object} o
   * @param {object|null} o.site a loaded HAXCMSSite, or null for the system engine: HAXcms-wide work with no site
   *                             (spec/13 section 8b)
   * @param {string} o.root      HAXCMS_ROOT
   * @param {string} [o.configDir] HAXcms's system config folder, for plugin records, secrets, siteData and system
   *                             stores (default <root>/_config)
   * @param {string} o.version   the running HAXcms version
   * @param {boolean} [o.liveNetwork]  real fetches through safeFetch (HAXcms); off for test adapters
   * @param {boolean} [o.liveExec]  ctx.exec runs the command (HAXcms); off for test adapters, which answer from fakes
   * @param {object} [o.user]    the signed-in user record, or null for a visitor (omitted: the engine's default admin)
   * @param {string} [o.target]  server (default), desktop or browser (spec/14)
   * @param {{openableSites: Function, siteContent: Function}} [o.sites] what ctx.sites reads (pluginSites.js), for the
   *                             system engine; without it the engine's own (test adapters: the case's sites)
   * @param {boolean} [o.hydrate] read the site's records now (default); false leaves it to the caller
   */
  constructor({
    site,
    root,
    configDir,
    version,
    user,
    hookTimeout,
    liveNetwork = false,
    liveExec = false,
    target = "server",
    sites = null,
    mail = null,
    hydrate = true,
  }) {
    const name =
      site &&
      ((site.manifest &&
        site.manifest.metadata &&
        site.manifest.metadata.site &&
        site.manifest.metadata.site.name) ||
        site.name ||
        "site");
    super({
      haxcmsVersion: version,
      runtime: "nodejs",
      // where this backend runs (spec/14): server, desktop (haxcms-desktop) or browser (haxcms-browser)
      target,
      site: site
        ? { id: site.manifest.id, name, path: site.siteDirectory }
        : null,
      ...(user !== undefined ? { user } : {}),
      ...(hookTimeout ? { hookTimeout } : {}),
    });
    // what this engine was built with, so restart() can build the next request's engine the same way
    this.constructedWith = {
      root,
      configDir,
      version,
      hookTimeout,
      liveNetwork,
      liveExec,
      target,
      sites,
      mail,
    };
    this.sitesSource = sites;
    // what ctx.mail sends through; without it messages are only recorded (tests)
    this.mailService = mail;
    this.haxSite = site;
    this.root = root;
    this.configDir = configDir || join(root, "_config");
    // live network only when HAXcms runs it; adapters for the spec's runners stay offline (fakes or nothing)
    this.liveNetwork = liveNetwork;
    this.liveExec = liveExec;
    this.tmpCount = 0;
    // traces (spec/06): this host records the files it and core really write, not the reference's in-memory names
    this.tracesFiles = true;
    let frozen = null;
    // the real clock; tests may freeze it (backend.now = ms)
    Object.defineProperty(this, "now", {
      get: () => (frozen === null ? Date.now() : frozen),
      set: (v) => {
        frozen = v;
      },
      configurable: true,
    });
    // HAXcms hydrates only once a plugin is active (pluginSystem.host); test adapters hydrate up front
    if (hydrate) {
      this.hydrate();
    }
  }

  /**
   * Choices (spec/07): what a contract the caller picks one implementer for (import.platform) offers on one surface
   * (admin, cli, mcp), with what each implementer asks for. The engine supplies both methods from spec 0.1.0 drafts
   * that define them; until this backend's spec pin carries them, the same rules run here (haxcms-php's engine has
   * its own copy, HAXCMSPluginEngine::contractImplementers / contractChoices).
   */
  // import.file for the extensions the spec lists as core (Markdown) is answered by core's own Markdown import, the
  // same steps as the importMd route (src/lib/markdownImport.js), for an upload and a plugin's contracts.call alike.
  // Empty and binary files answer importMd's coded messages. Core sanitizes page HTML when it saves.
  async coreImportFile(input) {
    const bytes = Buffer.from(String((input && input.data) || ""), "base64");
    if (!bytes.length) return { error: "Uploaded file is empty" };
    if (bytes.indexOf(0) !== -1)
      return { error: "Uploaded file is not a valid text file." };
    const { title, body } = markdownImport.splitFrontMatter(
      markdownImport.decodeTextBuffer(bytes),
    );
    return {
      html: markdownImport.renderMarkdown(body),
      ...(title ? { title } : {}),
    };
  }
  contractImplementers(name, opts = {}) {
    if (super.contractChoices) {
      return super.contractImplementers(name, opts);
    }
    const chosen = chosenContracts().includes(name);
    const surface = opts && opts.surface;
    const out = [];
    for (const x of this.plugins) {
      const e =
        x.status === "active" ? implementsEntry(x.manifest, name) : null;
      if (!e || (chosen && x.manifest.hidden === true)) {
        continue;
      }
      if (
        surface &&
        !(e.surfaces || ["admin", "cli", "mcp"]).includes(surface)
      ) {
        continue;
      }
      const row = {
        id: x.id,
        title: x.manifest.title,
        description: x.manifest.description,
      };
      for (const k of ["accepts", "provides", "input", "uploads", "surfaces"]) {
        if (e[k]) {
          row[k] = e[k];
        }
      }
      out.push(row);
    }
    return out;
  }

  contractChoices(surface) {
    if (super.contractChoices) {
      return super.contractChoices(surface);
    }
    const out = {};
    for (const name of chosenContracts()) {
      const impl = this.contractImplementers(name, { surface }).map((row) => {
        const { surfaces, ...rest } = row;
        void surfaces;
        return rest;
      });
      if (impl.length) {
        out[name] = impl;
      }
    }
    return out;
  }

  /** Whether any plugin is active: when none is, nothing listens and core's saves need no engine work at all. */
  hasActive() {
    return this.plugins.some((p) => p.status === "active");
  }

  // ---- records: site.json and the page files ----
  hydrate() {
    if (!this.haxSite) return;
    const m = this.haxSite.manifest;
    this.records.site = {
      [this.site.id]: {
        id: m.id,
        title: m.title,
        description: m.description,
        license: m.license,
        metadata: clone(m.metadata) || {},
        items: [],
      },
    };
    this.records.page = {};
    for (const it of m.items || [])
      this.records.page[it.id] = { ...clone(it), content: this.readPage(it) };
    // region records (spec/13, region records): the site's own, from core's region storage
    this.records.region = {};
    const regions = this.regionStorage();
    if (regions) {
      for (const item of regions.readIndex("site")) {
        const r = regions.get(item.id);
        if (r) this.records.region[r.id] = clone(r);
      }
    }
    this.hydratePluginRecords();
  }
  /**
   * File records (haxcms-plugins spec/13, entities.list): the site's file index as it is, by uuid. Only read: the
   * folder is not looked through and a missing or broken index is an empty one, so listing files never writes.
   * Security (file fields): only what the spec names is handed over, not the addresses and server paths the index may
   * also hold. Mirrors haxcms-php HAXCMSPluginHost::fileRecords.
   */
  fileRecords() {
    if (!this.haxSite) return {};
    const index = join(this.site.path, "files", "files.json");
    let stamp = "";
    try {
      const s = statSync(index);
      stamp = `${s.mtimeMs}-${s.size}-${s.ino}`;
    } catch {
      return {};
    }
    if (this.fileIndex && this.fileIndex.stamp === stamp)
      return this.fileIndex.records;
    const records = {};
    try {
      const { data } = JSON.parse(readFileSync(index, "utf8"));
      for (const f of data && Array.isArray(data.files) ? data.files : []) {
        if (!f || typeof f.uuid !== "string" || !f.uuid) continue;
        records[f.uuid] = Object.fromEntries(
          FILE_FIELDS.filter((k) => f[k] !== undefined && f[k] !== null).map(
            (k) => [k, f[k]],
          ),
        );
      }
    } catch {
      /* the index is written again by core's own file list */
    }
    this.fileIndex = { stamp, records };
    return records;
  }
  /**
   * Template records (haxcms-plugins spec/13, entities.list): the index of the templates saved with this site, never a
   * person's own. Read only, and without their content. Mirrors haxcms-php HAXCMSPluginHost::templateRecords.
   */
  templateRecords() {
    if (!this.haxSite) return {};
    const site = { siteDirectory: this.site.path, id: this.site.id };
    const definition = new EntityRegistry(site).getDefinition("template");
    if (!definition) return {};
    const items = new JosIndexStorage(definition, { site }).readIndex("site");
    return Object.fromEntries(
      items.map(({ id, title, metadata }) => [
        id,
        { id, title, metadata: clone(metadata) },
      ]),
    );
  }
  // core never seeds file or template records; a test case may, and the site's own win
  recordsOf(type) {
    if (type === "template")
      return { ...this.records.template, ...this.templateRecords() };
    return type === "file"
      ? { ...this.records.file, ...this.fileRecords() }
      : super.recordsOf(type);
  }
  recordOf(type, id) {
    return type === "file" || type === "template"
      ? this.recordsOf(type)[id] || null
      : super.recordOf(type, id);
  }
  /**
   * Plugin entity records (spec/04, Plugin entity storage) are what their declared store holds, not what an earlier
   * request left in memory: a cached engine reads them again with the site's other records. A store that cannot be
   * read is logged and leaves that plugin's records empty; it never fails the page view.
   * Mirrors haxcms-php HAXCMSPluginHost::hydratePluginRecords.
   */
  hydratePluginRecords() {
    if (!this.plugins || !this.plugins.length) return;
    try {
      this.hydratePluginEntities({ replace: true });
    } catch (e) {
      // a log entry, not an API message: it is never sent to a client
      this.log.push({
        level: "warn",
        plugin: "core",
        message: `plugin entity records could not be read: ${e && e.message}`,
      });
    }
  }
  /**
   * Core's region storage for this site (entities.yaml `region`, a jos.index kept in the site's _config), so a
   * plugin's region record is checked, sanitized and stored exactly like one saved by the region editor.
   * Mirrors haxcms-php HAXCMSPluginHost::regionStorage.
   */
  regionStorage() {
    if (this._regionStore === undefined) {
      this._regionStore = null;
      if (this.haxSite) {
        const site = { siteDirectory: this.site.path, id: this.site.id };
        const definition = new EntityRegistry(site).getDefinition("region");
        if (definition)
          this._regionStore = new JosIndexStorage(definition, { site });
      }
    }
    return this._regionStore;
  }
  /** The files a region record lives in (the index and its content), for transaction snapshots and traces. */
  regionFiles(id) {
    const config = join(this.site.path, "_config");
    return [
      join(config, "entities", "regions.json"),
      join(config, "regions", `${id}.html`),
    ];
  }
  // re-read site.json and the page files: records are what is on disk, not what was last held in memory
  // (conformance `reload` step, spec/13 section 9)
  async reload() {
    if (!this.haxSite) {
      // the system engine has no site records, but its plugins' entities live in system stores
      this.hydratePluginRecords();
      return;
    }
    const fresh = new JSONOutlineSchema();
    fresh.reportMovesLike(this.haxSite.manifest);
    if (await fresh.load(this.haxSite.manifest.file))
      this.haxSite.manifest = fresh;
    this.hydrate();
  }
  /**
   * The next request's engine for the same site (conformance `restart` step, spec/13 section 9): a new host over the
   * same site folder and store root, loaded with the same plugins and settings, holding nothing this one kept in
   * memory except the in-memory stores a real server would also keep. Its records are read from disk, so a plugin
   * entity comes back only if it was written to its store (spec/04, Plugin entity storage).
   * Mirrors haxcms-php HAXCMSPluginHost::restart.
   */
  async restart() {
    if (!this.loadedWith) {
      await this.reload();
      return this;
    }
    let site = this.haxSite;
    if (site) {
      const fresh = new JSONOutlineSchema();
      fresh.reportMovesLike(site.manifest);
      if (await fresh.load(site.manifest.file)) site.manifest = fresh;
    }
    const next = new HaxcmsPluginHost({
      ...this.constructedWith,
      site,
      user: this.user,
    });
    next.now = this.now;
    next.mailReady = this.mailReady;
    next.memory = this.memory;
    next.execFakes = this.execFakes;
    next.fetchFakes = this.fetchFakes;
    next.urlAliases = this.urlAliases;
    next.providedModules = this.providedModules;
    await next.load(this.loadedWith.dirs, this.loadedWith.options);
    return next;
  }
  // an atomic transaction that fails puts back what it wrote to disk too (the engine restores the files it was told
  // about through rememberFile); site.json is then read again so the next save does not write the rolled-back pages
  async transaction(fn, opts = {}) {
    try {
      // while a trace is recorded, core's write chokepoints report to this engine (traceRecorder)
      if (!this.currentTx && this.traceWanted())
        return await traceRecorder.run(this, () => super.transaction(fn, opts));
      return await super.transaction(fn, opts);
    } catch (e) {
      if (e && e.rolledBack) await this.reload();
      throw e;
    }
  }
  // written whole to a temp file beside it and renamed, so a reader never sees half a file (spec/04)
  writeFile(full, content, mode) {
    this.rememberFile(full);
    mkdirSync(dirname(full), { recursive: true });
    const tmp = `${full}.${process.pid}.${++this.tmpCount}.tmp`;
    writeFileSync(tmp, content, mode ? { mode } : undefined);
    renameSync(tmp, full);
    if (this.currentTx && this.currentTx.__trace) this.traceFile("write", full);
  }
  // a file written or removed, as a trace event: its scope and its path relative to that scope's root (spec/06).
  // Only the site folder, the site's siteData folder and the system config folder are named; anything else (and so
  // any absolute path) is left out.
  traceFile(kind, full) {
    if (!this.currentTx || !this.currentTx.__trace) return;
    const abs = resolve(String(full));
    const roots = [];
    if (this.haxSite) {
      const data = pluginRecords.siteDataDirectory(
        this.configDir,
        this.haxSite,
      );
      if (data) roots.push(["siteData", data]);
      if (this.site && this.site.path) roots.push(["site", this.site.path]);
    }
    if (this.configDir) roots.push(["system", this.configDir]);
    for (const [scope, root] of roots) {
      const base = resolve(root);
      if (abs.startsWith(base + sep)) {
        this.trace(kind, {
          scope,
          path: abs
            .slice(base.length + 1)
            .split(sep)
            .join("/"),
        });
        return;
      }
    }
  }
  async saveManifest() {
    if (!this.haxSite) return;
    if (this.haxSite.manifest.file)
      this.rememberFile(this.haxSite.manifest.file);
    await this.haxSite.manifest.save(false);
  }
  // Security (SEC-PATH): the file a page location names, proven inside this site's pages/ folder (no NUL, no ..
  // segment, no link that leaves it), or null. Every page write and delete this host makes goes through it.
  pageFile(location) {
    if (!this.site || !this.site.path || typeof location !== "string")
      return null;
    let site;
    try {
      // the real site folder first, so a page that does not exist yet is compared under the same root
      site = realpathSync(this.site.path);
    } catch {
      return null;
    }
    const pages = resolveContainedPath(site, "pages");
    const full = resolveContainedPath(site, location);
    if (!pages || !full || !full.startsWith(pages + sep)) return null;
    return /\.html$/.test(full) ? full : null;
  }
  readPage(item) {
    try {
      const full = this.haxSite.resolvePageLocationRealPath(item.location);
      return full ? readFileSync(full, "utf8") : "";
    } catch {
      return "";
    }
  }
  // seeding (tests and conformance cases) goes through the same write path as saves
  seed(records = {}) {
    super.seed(records);
    if (records.site) this.writeToDisk("site", this.records.site[this.site.id]);
    for (const r of Object.values(this.records.page || {}))
      this.writeToDisk("page", r);
  }
  // called by the engine after the before hooks accepted a save
  writeToDisk(type, record) {
    if (!this.haxSite) return;
    const m = this.haxSite.manifest;
    if (type === "page") {
      let item = (m.items || []).find((x) => x.id === record.id);
      if (!item) {
        item = new JSONOutlineSchemaItem();
        item.id = record.id;
        item.location = `pages/${slugify(record.slug || record.title || record.id)}-${String(record.id).slice(-6)}/index.html`;
        m.items.push(item);
      }
      for (const k of [
        "title",
        "slug",
        "parent",
        "order",
        "indent",
        "description",
      ])
        if (record[k] !== undefined) item[k] = record[k];
      if (!item.slug) item.slug = slugify(record.title || record.id);
      item.metadata = { ...(clone(record.metadata) || {}) };
      // Security (SEC-PATH, SEC-SANITIZE): a plugin's page save keeps the rules of core's own page saves. The file
      // is the page's location proven inside this site's pages/ folder, and the content is sanitized like any other
      // page content. A location that is not is refused, and the engine's records go back to what is on disk.
      const full = this.pageFile(item.location);
      if (!full) {
        this.hydrate();
        throw new Error(
          `page ${record.id}: its location is not a page file inside this site`,
        );
      }
      const content = sanitizeHTMLForStorage(String(record.content ?? ""));
      this.writeFile(full, content);
      this.records.page[record.id] = { ...clone(item), content };
      return this.saveManifest();
    } else if (type === "site") {
      if (record.title !== undefined) m.title = record.title;
      if (record.description !== undefined) m.description = record.description;
      if (record.metadata) m.metadata = clone(record.metadata);
      return this.saveManifest();
    } else if (type === "region") {
      return this.writeRegion(record);
    }
  }
  // Security (SEC-SANITIZE): core's region storage checks the record and sanitizes its content like page content;
  // the engine's copy becomes what was stored
  async writeRegion(record) {
    const regions = this.regionStorage();
    if (!regions) throw new Error("this site has no region storage");
    const files = this.regionFiles(record.id);
    for (const full of files) this.rememberFile(full);
    this.records.region[record.id] = clone(await regions.put(record));
    for (const full of files) this.traceFile("write", full);
  }
  async deleteEntity(type, id) {
    const r = await super.deleteEntity(type, id);
    if (r.deleted && type === "region" && this.haxSite) {
      const regions = this.regionStorage();
      if (regions) {
        const files = this.regionFiles(id);
        for (const full of files) this.rememberFile(full);
        await regions.remove(id);
        this.traceFile("write", files[0]);
        this.traceFile("delete", files[1]);
      }
    }
    if (r.deleted && type === "page" && this.haxSite) {
      const m = this.haxSite.manifest;
      const items = m.items || [];
      const item = items.find((x) => x.id === id);
      m.items = items.filter((x) => x.id !== id);
      // Security (SEC-PATH): only this page's own files are removed. Its folder goes only when it is a folder of
      // its own inside pages/ that no other page shares (the rule core's page delete keeps, siteTrash.pageFolder);
      // otherwise the page file alone goes, and a location outside this site's pages/ removes nothing.
      const full = item ? this.pageFile(item.location) : null;
      if (full) {
        this.rememberFile(full);
        try {
          const folder = siteTrash.pageFolder(
            { siteDirectory: this.site.path },
            item,
            items,
          );
          if (folder) rmSync(folder, { recursive: true, force: true });
          else rmSync(full, { force: true });
          this.traceFile("delete", full);
        } catch {
          /* already gone */
        }
      }
      await this.saveManifest();
    }
    return r;
  }

  // ---- other sites, read-only (ctx.sites, spec/13 section 4a) ----
  async openableSites(name = null) {
    return this.sitesSource
      ? this.sitesSource.openableSites(this.user, name)
      : super.openableSites(name);
  }
  async siteContent(site, item) {
    return this.sitesSource
      ? this.sitesSource.siteContent(site, item)
      : super.siteContent(site, item);
  }

  // ---- ctx.mail (spec/13 section 4b): the install's mail service, when this engine was given one ----
  mailIsReady() {
    return this.mailService ? this.mailService.isReady() : super.mailIsReady();
  }
  mailBase() {
    return this.mailService
      ? this.mailService.base(this.site ? this.site.name : null)
      : super.mailBase();
  }
  localeCode(lang) {
    return pluginLocales.localeCode(lang);
  }
  deliverMail(message) {
    if (this.mailService) {
      this.mailService.send(message);
    } else {
      super.deliverMail(message);
    }
  }

  // ---- the site's public URL: its domain, else HAXCMS_PUBLIC_URL + the sites path ----
  // With neither set the address is the reference engine's stand-in, which leads nowhere: hasUrl says so, and a
  // plugin then publishes no address (haxtheweb/issues#3596).
  siteInfo() {
    const info = super.siteInfo();
    if (!info) return null;
    const m = this.haxSite.manifest;
    const domain = m && m.metadata && m.metadata.site && m.metadata.site.domain;
    const base = process.env.HAXCMS_PUBLIC_URL;
    if (!domain && base) {
      const sites = process.env.HAXCMS_SITES_PATH || "sites";
      info.url = `${base.replace(/\/+$/, "")}/${sites}/${this.site.name}/`;
    }
    if (typeof this.hasUrl !== "boolean") info.hasUrl = !!(domain || base);
    return info;
  }

  // ---- settings (spec/13 sections 1 and 7): hooks and validation run in the engine; what was saved goes to the
  // plugin's record on the plugin entity (pluginRecords.js), at system scope or, for a plugin whose settingsScope is
  // site or both, the site's siteData scope; secret fields (x-secret) never go in a record: they are kept in their
  // own file (pluginRecords.secretsFile), outside every site folder and its git history, readable by the server's
  // user only.
  settingsScopeSite(p) {
    return (
      !!this.haxSite &&
      ["site", "both"].includes(p.manifest.settingsScope || "system")
    );
  }
  secretFields(p) {
    return new Set(
      p.form.filter((f) => f && f["x-secret"]).map((f) => f.property),
    );
  }
  // the engine calls this between config.before.save and config.after.save, so the settings are on disk before
  // an after hook runs (spec/06: config.after.save fires once configuration was written)
  async persistConfig(p) {
    const secret = this.secretFields(p);
    const site = this.settingsScopeSite(p) ? this.haxSite : null;
    const plain = {};
    const hidden = {};
    for (const k of p.explicit) {
      (secret.has(k) ? hidden : plain)[k] = p.settings[k];
    }
    await pluginRecords.saveSettings(this.configDir, site, p.id, plain);
    if (secret.size) {
      const file = pluginRecords.secretsFile(this.configDir, site, p.id);
      if (!file) {
        throw new Error(
          `${p.id}: this site's private folder is not available for its secret settings`,
        );
      }
      this.writeFile(file, JSON.stringify(hidden, null, 2) + "\n", 0o600);
    }
  }
  /** A plugin's settings for a screen: the form, and the values with every secret replaced by whether it is set. */
  settingsView(id) {
    const p = this.get(id);
    if (!p) return null;
    const secret = this.secretFields(p);
    const eff = this.effectiveSettings(p);
    const values = {};
    for (const [k, v] of Object.entries(eff)) {
      values[k] = secret.has(k)
        ? { secret: true, set: v !== undefined && v !== null && v !== "" }
        : v;
    }
    for (const k of secret) {
      if (!(k in values)) values[k] = { secret: true, set: false };
    }
    return {
      id: p.id,
      scope: p.manifest.settingsScope || "system",
      fields: p.form,
      values,
      status: p.status,
      unmet: p.unmet || [],
    };
  }

  // ---- plugin stores at the spec/04 locations ----
  storeFile(p, s) {
    if (["site", "siteData", "manifest"].includes(s.scope))
      this.requireSite(`${p.id}: store "${s.id}" (${s.scope} scope)`);
    if (s.scope === "site")
      return join(
        this.site.path,
        "_config",
        "data",
        p.id,
        s.file || `${s.id}.json`,
      );
    if (s.scope === "siteData") {
      // through the storage resolver, so a site id claimed by another site folder reaches nothing
      const dir = pluginRecords.siteDataDirectory(this.configDir, this.haxSite);
      if (!dir)
        throw new Error(
          `${p.id}: store "${s.id}": this site's private folder is not available`,
        );
      return join(dir, p.id, s.file || `${s.id}.json`);
    }
    if (s.scope === "system")
      return join(this.configDir, "systemData", p.id, s.file || `${s.id}.json`);
    return null;
  }
  readStore(p, id) {
    const s = p.stores[id];
    const file =
      s && !(p.storeOverrides && id in p.storeOverrides)
        ? this.storeFile(p, s)
        : null;
    if (!file) return super.readStore(p, id);
    try {
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
    } catch {
      return null;
    }
  }
  writeStore(p, id, value) {
    const s = p.stores[id];
    const file = s ? this.storeFile(p, s) : null;
    if (!file) return super.writeStore(p, id, value);
    if (p.storeOverrides) delete p.storeOverrides[id];
    this.traceResolve(p, id);
    this.writeFile(file, JSON.stringify(value, null, 2) + "\n");
  }

  // ---- managed files land in the site folder ----
  writeManaged(p, path, content) {
    this.requireSite(`${p.id}: managed files`);
    const r = super.writeManaged(p, path, content);
    this.writeFile(join(this.site.path, path), String(content));
    return r;
  }

  // ---- network: the engine checks the plugin's egress list on every hop (fetchFor); each hop goes through core's
  // SSRF-guarded fetch, resolved, validated and pinned, with no redirect followed inside it ----
  async fetchOnce(p, url, init, host) {
    // test harness fakes still win when a case provides them
    if (!this.liveNetwork) return super.fetchOnce(p, url, init, host);
    // init comes from the plugin: never let it ask safeFetch to follow redirects itself
    const opts = Object.assign({}, init, {
      maxRedirects: 0,
      redirect: "manual",
      headers: fetchHeaders(init && init.headers),
      timeoutMs: fetchTimeout(init && init.timeoutMs),
    });
    return safeFetch(url, opts);
  }

  // ---- ctx.exec: the engine has checked the exec list and argument list; this runs the command (spec/13) ----
  // No shell, an argument list only. `files` go into a private temp folder, named {tmp} in arguments, removed
  // afterwards. The command runs in the site folder (or a `cwd` inside it) with a minimal environment (PATH,
  // HOME={tmp}, LANG), a timeout (60 s by default, 300 s at most) and a 10 MB cap on each of stdout and stderr; a
  // time-out or an output over the cap kills it and throws. Same rules as haxcms-php's HAXCMSPluginHost::execOnce.
  async execOnce(p, cmd, args, opts = {}) {
    if (!this.liveExec) return super.execOnce(p, cmd, args, opts);
    const files = opts.files || {};
    for (const name of Object.keys(files)) {
      if (!/^[A-Za-z0-9._-]+$/.test(name) || name === "." || name === "..")
        throw new Error(`exec file name "${name}" is not a plain file name`);
    }
    // a site engine runs in the site folder (or under it); the system engine has none, so it runs in its temp folder
    let cwd = null;
    if (this.site) {
      const site = realpathSync(this.site.path);
      cwd = resolve(site, String(opts.cwd || "."));
      if (cwd !== site && !cwd.startsWith(site + sep))
        throw new Error("exec cwd must be inside the site folder");
    } else if (opts.cwd && opts.cwd !== ".") this.requireSite("exec cwd");
    const timeout = Math.min(
      Number.isInteger(opts.timeout) && opts.timeout > 0 ? opts.timeout : 60000,
      300000,
    );
    const cap = 10 * 1024 * 1024;
    const tmp = mkdtempSync(join(tmpdir(), "hax-exec-"));
    if (cwd === null) cwd = tmp;
    try {
      for (const [name, f] of Object.entries(files)) {
        writeFileSync(join(tmp, name), String((f && f.content) ?? ""), {
          mode: f && Number.isInteger(f.mode) ? f.mode : 0o600,
        });
      }
      const argv = args.map((a) => a.split("{tmp}").join(tmp));
      return await new Promise((done, fail) => {
        const child = spawn(cmd, argv, {
          cwd,
          shell: false,
          env: {
            PATH: process.env.PATH || "/usr/bin:/bin",
            HOME: tmp,
            LANG: "C.UTF-8",
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        const out = { stdout: [], stderr: [], bytes: { stdout: 0, stderr: 0 } };
        let failure = null;
        const stop = (message) => {
          if (!failure) failure = new Error(message);
          child.kill("SIGKILL");
        };
        const timer = setTimeout(
          () => stop(`exec "${cmd}" timed out after ${timeout} ms`),
          timeout,
        );
        for (const stream of ["stdout", "stderr"]) {
          child[stream].on("data", (chunk) => {
            out.bytes[stream] += chunk.length;
            if (out.bytes[stream] > cap)
              return stop(`exec "${cmd}" ${stream} exceeded 10 MB`);
            out[stream].push(chunk);
          });
        }
        child.on("error", (e) => {
          clearTimeout(timer);
          fail(new Error(`exec "${cmd}" could not start: ${e.message}`));
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (failure) return fail(failure);
          done({
            code: code === null ? 1 : code,
            stdout: Buffer.concat(out.stdout).toString("utf8"),
            stderr: Buffer.concat(out.stderr).toString("utf8"),
          });
        });
        child.stdin.on("error", () => {});
        child.stdin.end(opts.input === undefined ? "" : String(opts.input));
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
}

export default HaxcmsPluginHost;
