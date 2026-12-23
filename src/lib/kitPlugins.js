"use strict";

// The plugins a Kit turns on for a site made from it (haxtheweb/issues#3521).
// A skeleton names them in site.plugins (json-outline-schema
// skeleton.schema.json); the Workbench offers them as checkboxes that start
// checked and sends the ids the person kept in build.plugins. Kept identical
// in haxcms-php (KitPlugins.php).
//
// Invariants:
// - for a Kit, only the one the backend resolved names plugins, never the request:
//   build.plugins can only narrow the Kit's own list, an id the Kit doesn't
//   name is skipped (not-in-kit);
// - with no build.plugins every plugin the Kit names is asked for, as the
//   skeleton spec says (a starting point decided by the skeleton);
// - each one goes through the same enable as POST /x/api/v1/plugins/<id>/enable
//   for that site (install hooks, requirements, blocked, enable choices at
//   their defaults), so nothing here can turn on what the site API couldn't;
// - dependencies the Kit also names are turned on first; one the Kit
//   doesn't name is never turned on for it, the plugin is skipped with the
//   engine's refusal and its missing dependencies;
// - an imported site (haxtheweb/issues#3521) carries the ids it had on in its
//   own _config; the import answers them and the person is asked. Only the ids
//   build.plugins then names are turned on: with none sent, none is, so
//   importing alone never turns a plugin on (haxcms-plugins spec/03);
// - nothing here fails site creation: what can't be turned on is reported
//   and the site is still made.

const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const MAX_PLUGINS = 50;

const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The plugin ids a skeleton names in site.plugins, in order, each once. */
function declaredPlugins(skeleton) {
  const list =
    isObject(skeleton) &&
    isObject(skeleton.site) &&
    Array.isArray(skeleton.site.plugins)
      ? skeleton.site.plugins
      : [];
  const out = [];
  for (const id of list) {
    if (typeof id === "string" && ID.test(id) && !out.includes(id)) {
      out.push(id);
    }
    if (out.length >= MAX_PLUGINS) {
      break;
    }
  }
  return out;
}

/**
 * Whether a createSite request's build.plugins has an acceptable shape:
 * absent, or an array of strings. Anything else is a 400 before anything is
 * made, the same as any other malformed build field.
 */
function validRequest(value) {
  return (
    value === undefined ||
    value === null ||
    (Array.isArray(value) &&
      value.length <= MAX_PLUGINS &&
      value.every((id) => typeof id === "string"))
  );
}

/**
 * Which ids to turn on and which are skipped before any engine call.
 * @param {string[]} declared the Kit's site.plugins
 * @param {string[]|undefined|null} requested build.plugins
 * @returns {{ wanted: string[], skipped: {id: string, reason: string}[] }}
 */
function plan(declared, requested) {
  const skipped = [];
  if (requested === undefined || requested === null) {
    return { wanted: declared.slice(), skipped };
  }
  const wanted = [];
  for (const id of requested) {
    if (!ID.test(id)) {
      skipped.push({ id: String(id).slice(0, 64), reason: "invalid-id" });
    } else if (!declared.includes(id)) {
      skipped.push({ id, reason: "not-in-kit" });
    } else if (!wanted.includes(id)) {
      wanted.push(id);
    }
  }
  return { wanted, skipped };
}

/**
 * Order ids so each comes after the wanted ids it depends on; anything left
 * in a cycle keeps its place at the end (the engine refuses it on its own).
 * @param {string[]} ids
 * @param {Object<string, string[]>} dependenciesOf id -> dependency ids
 */
function dependencyOrder(ids, dependenciesOf) {
  const out = [];
  const pending = ids.slice();
  let moved = true;
  while (pending.length > 0 && moved) {
    moved = false;
    for (let i = 0; i < pending.length; i++) {
      const id = pending[i];
      const deps = (dependenciesOf[id] || []).filter(
        (d) => ids.includes(d) && d !== id,
      );
      if (deps.every((d) => out.includes(d))) {
        out.push(id);
        pending.splice(i, 1);
        moved = true;
        break;
      }
    }
  }
  return out.concat(pending);
}

/**
 * Turn on the plugins a Kit asks for on the site just made from it.
 * @param {object} site the new site
 * @param {object} skeleton the Kit's skeleton, as createSite resolved it
 * @param {string[]|undefined|null} requested build.plugins
 * @param {object} opts { user, sitesDirectory } passed to pluginSystem.enable
 * @returns {Promise<{enabled: string[], skipped: object[]}|null>} null when the
 *   Kit names no plugins and none were asked for
 */
async function enableKitPlugins(site, skeleton, requested, opts = {}) {
  const declared = declaredPlugins(skeleton);
  if (
    declared.length === 0 &&
    (!Array.isArray(requested) || requested.length === 0)
  ) {
    return null;
  }
  const { wanted, skipped } = plan(declared, requested);
  const enabled = [];
  if (wanted.length === 0) {
    return { enabled, skipped };
  }
  // required lazily: pluginSystem requires modules that require HAXCMS.js
  const pluginSystem = require("./plugins/pluginSystem.js");
  if (
    process.env.HAXCMS_PLUGINS === "off" ||
    !(await pluginSystem.engineAvailable())
  ) {
    return {
      enabled,
      skipped: skipped.concat(
        wanted.map((id) => ({ id, reason: "plugins-unavailable" })),
      ),
    };
  }
  let entries = [];
  try {
    entries = await pluginSystem.registry(site, opts);
  } catch {
    entries = [];
  }
  const byId = {};
  for (const e of entries) {
    if (e && typeof e.id === "string") {
      byId[e.id] = e;
    }
  }
  const dependenciesOf = {};
  for (const id of wanted) {
    dependenciesOf[id] =
      byId[id] && Array.isArray(byId[id].dependencies)
        ? byId[id].dependencies
        : [];
  }
  for (const id of dependencyOrder(wanted, dependenciesOf)) {
    const entry = byId[id];
    if (!entry) {
      skipped.push({ id, reason: "not-installed" });
      continue;
    }
    if (entry.blocked === true) {
      skipped.push({ id, reason: "blocked" });
      continue;
    }
    let r;
    try {
      r = await pluginSystem.enable(site, id, opts);
    } catch {
      r = { status: 500, body: { error: "server error" } };
    }
    if (r && r.status === 200) {
      enabled.push(id);
      continue;
    }
    const body = (r && r.body) || {};
    const skip = { id, reason: "refused" };
    if (typeof body.error === "string" && body.error !== "") {
      skip.message = body.error.slice(0, 300);
    }
    if (Array.isArray(body.dependencies)) {
      skip.dependencies = body.dependencies.filter(
        (d) => typeof d === "string",
      );
    }
    skipped.push(skip);
  }
  return { enabled, skipped };
}

/**
 * The plugins an imported site had on, from its own _config/plugins/enabled.json,
 * to offer to the person importing it.
 * @param {object} site { siteDirectory, manifest } the import's copy of _config
 * @returns {string[]|null} null when it names none
 */
function importedPlugins(site) {
  // required lazily: it requires modules that require HAXCMS.js
  const { ids } = require("./plugins/sitePluginList.js").read(site);
  return ids.length > 0 ? ids.slice(0, MAX_PLUGINS) : null;
}

/**
 * Turn on, for a site just made from an import, the plugins the person kept.
 * The same enable, order and answer as a Kit's; the request names them,
 * because the site is the person's own and they could turn each on through
 * its API.
 * @param {object} site the new site
 * @param {string[]|undefined|null} requested build.plugins
 * @param {object} opts as enableKitPlugins
 * @returns {Promise<{enabled: string[], skipped: object[]}|null>} null when none were asked for
 */
async function enableImportPlugins(site, requested, opts = {}) {
  if (!Array.isArray(requested) || requested.length === 0) {
    return null;
  }
  return enableKitPlugins(
    site,
    { site: { plugins: requested } },
    requested,
    opts,
  );
}

module.exports = {
  declaredPlugins,
  importedPlugins,
  enableImportPlugins,
  validRequest,
  plan,
  dependencyOrder,
  enableKitPlugins,
};
