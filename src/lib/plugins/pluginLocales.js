/**
 * What a plugin says about itself, in the reader's language (haxcms-plugins
 * spec/07, Plugin text in other languages): its name and description, its
 * settings form, its admin panel, and its dashboard and Merlin entries.
 *
 * English is in the plugin's own files. registries/locales/<language>.json (or
 * .yaml) holds only what changes, a flat map of key to text:
 *   plugin.title, plugin.enableOptions.region.title   the manifest
 *   settings.maxPerHour.title                         the settings form
 *   admin.panel.title                                 config/admin.yaml
 *   dashboard.quick-poll-insights.label               registries/dashboard, by id
 *   merlin.scorm-add-course.option.title              registries/merlin, by program name
 * A list is addressed by its items' `property` (a form field), else by number.
 *
 * Rules this file keeps:
 * - Only text that is already there is replaced, never a value, an id or a
 *   new field; a key that names nothing is ignored.
 * - The caller's language picks a file by the language registry, so what a
 *   request sends never becomes part of a path.
 * - The plugin's own data is not changed: every answer is a copy.
 *
 * Mirrored in haxcms-php HAXCMSPluginLocales.php (same keys, same answers;
 * test/unit/plugin-locales.test.cjs and tests/Unit/PluginLocalesTest.php).
 */
const fs = require("fs");
const path = require("path");
const { getLanguage } = require("../languageRegistry.js");

const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

/** The suffix of a language's files ("fr-CA" reads fr), or "" for English and anything unknown. */
function localeCode(lang) {
  if (typeof lang !== "string" || lang.length > 35) {
    return "";
  }
  const found = getLanguage(lang) || getLanguage(lang.split(/[-_]/)[0]) || null;
  const code = found ? found.locale || found.code : "";
  return code === "en" ? "" : code;
}

/** One plugin's words in a language: { key: text }, {} when it has none. */
function wordsOf(dir, lang) {
  const code = localeCode(lang);
  if (!code || !dir) {
    return {};
  }
  for (const ext of ["json", "yaml", "yml"]) {
    const file = path.join(dir, "registries", "locales", `${code}.${ext}`);
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    try {
      const words =
        ext === "json" ? JSON.parse(text) : require("yaml").parse(text);
      if (words && typeof words === "object" && !Array.isArray(words)) {
        return words;
      }
    } catch {
      console.warn(`HAXcms plugins: ${file} is not a map of key to text`);
    }
    return {};
  }
  return {};
}

// where a step of a key leads: an own field, or in a list the item with that
// `property`, or the item at that number
function step(node, name) {
  if (Array.isArray(node)) {
    const at = node.findIndex(
      (item) => item && typeof item === "object" && item.property === name,
    );
    if (at !== -1) {
      return at;
    }
    return /^\d{1,4}$/.test(name) && Number(name) < node.length
      ? Number(name)
      : null;
  }
  return node && typeof node === "object" && own(node, name) ? name : null;
}

/** A copy of `value` with every text that `words` has under `prefix`. */
function localize(value, prefix, words) {
  const start = `${prefix}.`;
  const keys = Object.keys(words || {}).filter(
    (key) =>
      key.startsWith(start) &&
      typeof words[key] === "string" &&
      words[key] !== "",
  );
  if (!keys.length || !value || typeof value !== "object") {
    return value;
  }
  const copy = structuredClone(value);
  for (const key of keys) {
    const steps = key.slice(start.length).split(".");
    const last = steps.pop();
    let node = copy;
    for (const name of steps) {
      const at = step(node, name);
      node = at === null ? null : node[at];
    }
    const at = step(node, last);
    if (at !== null && typeof node[at] === "string") {
      node[at] = words[key];
    }
  }
  return copy;
}

/** A plugin registry entry (spec/03) in a language. */
function localizeEntry(entry, dir, lang) {
  const words = wordsOf(dir, lang);
  return {
    ...localize(entry, "plugin", words),
    admin: localize(entry.admin, "admin", words),
  };
}

/** A settings form and its values (spec/13 section 7) in a language. */
function localizeSettings(view, dir, lang) {
  return {
    ...view,
    fields: localize(view.fields, "settings", wordsOf(dir, lang)),
  };
}

/** What a plugin calls itself in a language. */
function localizedTitle(plugin, lang) {
  const manifest = (plugin && plugin.manifest) || {};
  return localize(manifest, "plugin", wordsOf(plugin && plugin.dir, lang))
    .title;
}

/** The contributions answer (spec/07) in a language; `plugins` are the engine's. */
function localizeContributions(data, plugins, lang) {
  if (!localeCode(lang)) {
    return data;
  }
  const dirs = new Map(plugins.map((p) => [p.id, p.dir]));
  const cache = new Map();
  const words = (id) => {
    if (!cache.has(id)) {
      cache.set(id, wordsOf(dirs.get(id), lang));
    }
    return cache.get(id);
  };
  // providers are listed by title alone, so core never sees whose they are
  const titles = new Map(
    plugins
      .filter((p) => p.manifest && p.manifest.title)
      .map((p) => [
        p.manifest.title,
        localize(p.manifest, "plugin", words(p.id)).title,
      ]),
  );
  const mapValues = (map, fn) =>
    Object.fromEntries(Object.entries(map || {}).map(([k, v]) => [k, fn(v)]));
  return {
    ...data,
    contributions: data.contributions.map((c) =>
      localize(c, `dashboard.${c.id}`, words(c.plugin)),
    ),
    choices: mapValues(data.choices, (list) =>
      list.map((c) => localize(c, "plugin", words(c.id))),
    ),
    contracts: mapValues(data.contracts, (c) => ({
      ...c,
      providers: c.providers.map((p) => ({
        ...p,
        title: titles.get(p.title) || p.title,
      })),
    })),
    merlin: data.merlin.map((m) => {
      const id = m.option && m.option.value && m.option.value.machineName;
      return id ? localize(m, `merlin.${id}`, words(m.plugin)) : m;
    }),
  };
}

module.exports = {
  localeCode,
  wordsOf,
  localize,
  localizeEntry,
  localizeSettings,
  localizedTitle,
  localizeContributions,
};
