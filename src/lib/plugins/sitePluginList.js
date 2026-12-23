"use strict";

// A site's own plugin list (haxcms-plugins spec/03, "A site's own plugin
// list"; https://github.com/haxtheweb/issues/issues/3535): the ids of the
// static-capable plugins a site has turned on, in its public
// _config/plugins/enabled.json (the site-plugins config entity), so a site built from
// its folder alone (site:build-static on a static host, where the system
// config is new every build) runs the plugins its owner turned on.
// Kept identical in haxcms-php (HAXCMSSitePluginList.php).
//
// Invariants:
// - only core writes it, through ConfigStorage at site scope (atomic, in the
//   site write lock), and only the ids of plugins whose manifest says
//   staticCapable: true; nothing about who or when, and no settings;
// - only a single-site deployment reads it; a shared deployment
//   (self-hosted-multi-site, haxiam-managed) never does, so importing or
//   cloning a site never turns a plugin on there;
// - a listed id counts only when it is installed, static-capable and not
//   blocked; anything else, and a list that can't be read, is skipped with a
//   warning, so a site always builds.

const fs = require("fs");
const path = require("path");
const YAML = require("yaml");
const EntityRegistry = require("../EntityRegistry.js");
const ConfigStorage = require("../ConfigStorage.js");

const KEY = "enabled";
const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

function storageFor(site) {
  const definition = new EntityRegistry(site).getDefinition("site-plugins");
  const id =
    site && site.manifest && site.manifest.id != null
      ? String(site.manifest.id)
      : site && site.id != null
        ? String(site.id)
        : "";
  return new ConfigStorage(definition, {
    site: { siteDirectory: site.siteDirectory, id },
  });
}

/**
 * The deployment reads site lists: a single-site deployment only.
 *
 * Security (SEC-PLUGIN): a site's own list turns plugins on with no record the system keeps, so it is read only
 * where the site is the whole deployment. A server that is serving many sites never reads it, whatever its profile
 * says (the HAX CLI's on-the-fly config is single-site even when it then serves a folder of sites), and neither does
 * one under IAM.
 */
function readsSiteLists() {
  try {
    // required lazily: HAXCMS.js requires the modules that require this one
    const { HAXCMS } = require("../HAXCMS.js");
    if (
      !HAXCMS ||
      typeof HAXCMS.getDeploymentProfile !== "function" ||
      HAXCMS.getDeploymentProfile() !== "single-site"
    ) {
      return false;
    }
    if (HAXCMS.runtimeServerMode === "multisite") {
      return false;
    }
    return !(HAXCMS.config && HAXCMS.config.iam);
  } catch {
    return false;
  }
}

/**
 * The ids the site's list names. { ids, problem }: problem says why the list
 * couldn't be used (then ids is empty); a site with no list has neither.
 */
function read(site) {
  if (!site || !site.siteDirectory) {
    return { ids: [], problem: null };
  }
  let doc = null;
  try {
    doc = storageFor(site).read(KEY);
  } catch {
    return { ids: [], problem: "it could not be read" };
  }
  if (doc == null) {
    return { ids: [], problem: null };
  }
  const enabled = doc && Array.isArray(doc.enabled) ? doc.enabled : null;
  if (!enabled || !enabled.every((x) => typeof x === "string" && ID.test(x))) {
    return { ids: [], problem: "enabled is not a list of plugin ids" };
  }
  return { ids: [...new Set(enabled)].sort(), problem: null };
}

/** Each installed plugin's manifest by id, the highest tier winning (dirs are lowest tier first). */
function manifestsOf(dirs) {
  const out = new Map();
  for (const d of dirs || []) {
    try {
      const m = YAML.parse(
        fs.readFileSync(path.join(d.path, "plugin.yaml"), "utf8"),
      );
      if (m && typeof m.id === "string") {
        out.set(m.id, m);
      }
    } catch {
      // an unreadable manifest is the engine's to report
    }
  }
  return out;
}

/**
 * What a site's list turns on here: { enabled, warnings }. Nothing unless
 * the deployment is single-site and the site has a list.
 * @param {Object} site
 * @param {Array<{path: string, tier: string}>} dirs the site's plugin folders
 * @param {Array<string>} blocked the deployment's blocked ids
 */
function carried(site, dirs, blocked) {
  if (!site || !readsSiteLists()) {
    return { enabled: [], warnings: [] };
  }
  const { ids, problem } = read(site);
  const warnings = [];
  if (problem) {
    warnings.push(`the site's own plugin list was skipped: ${problem}`);
    return { enabled: [], warnings };
  }
  if (!ids.length) {
    return { enabled: [], warnings };
  }
  const manifests = manifestsOf(dirs);
  const enabled = [];
  for (const id of ids) {
    const m = manifests.get(id);
    let why = null;
    if (!m) {
      why = "not installed";
    } else if (m.staticCapable !== true) {
      why = "not static-capable";
    } else if ((blocked || []).includes(id)) {
      why = "blocked by deployment config";
    }
    if (why) {
      warnings.push(`the site's own plugin list names ${id}, which is ${why}`);
    } else {
      enabled.push(id);
    }
  }
  return { enabled, warnings };
}

/**
 * Keep the site's list in step after a plugin is turned on or off for the
 * site. Only static-capable plugins are ever written; turning one off
 * removes it.
 * @param {Object} site
 * @param {Object} manifest the plugin's manifest
 * @param {boolean} on
 */
async function record(site, manifest, on) {
  if (
    !site ||
    !site.siteDirectory ||
    !manifest ||
    typeof manifest.id !== "string" ||
    !ID.test(manifest.id)
  ) {
    return;
  }
  const id = manifest.id;
  const listed = on && manifest.staticCapable === true;
  const storage = storageFor(site);
  const current = read(site);
  // nothing to change: no list and nothing to add, or already as it should be
  if (!listed && !current.ids.includes(id) && !current.problem) {
    return;
  }
  await storage.update(KEY, (doc) => {
    const was =
      doc && Array.isArray(doc.enabled)
        ? doc.enabled.filter((x) => typeof x === "string" && ID.test(x))
        : [];
    const next = new Set(was.filter((x) => x !== id));
    if (listed) {
      next.add(id);
    }
    return { enabled: [...next].sort() };
  });
}

module.exports = { carried, record, read, readsSiteLists, KEY };
