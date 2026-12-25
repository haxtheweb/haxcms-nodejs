"use strict";

// The media sources that need an API key (YouTube, Vimeo, Giphy, Unsplash,
// Flickr) are optional plugins (haxtheweb/issues#3567). Core used to offer
// each one whenever its key was saved under System settings > API Keys. This
// moves a key saved there to its plugin and turns the plugin on for every
// site, so nobody loses a search they had.
// Kept in step with haxcms-php (lib/HAXCMSMediaSourcePlugins.php).
//
// Invariants:
// - a source is offered by core or by its plugin, never both: core offers one
//   only where its plugin cannot (HAXiam, plugins switched off, a target the
//   plugin cannot run on) or while moving its key failed;
// - what an administrator decided stands: a plugin turned off or blocked is
//   not turned on because an old key is there, and a key the plugin already
//   has is not replaced by an old one;
// - a key leaves apiKeys.json only once its plugin has one. config.json is
//   never rewritten: a key there is read once, then the plugin's own is used;
// - a key is never written to a log or sent back once a plugin holds it.

const fs = require("fs");
const {
  readEffectiveApiKeys,
  readApiKeys,
  removeApiKeys,
  writeApiKeys,
  normalizeApiKeys,
} = require("./apiKeys.js");

// the plugin ids are the names the keys are saved under
const MEDIA_SOURCE_PLUGINS = [
  "youtube",
  "vimeo",
  "giphy",
  "unsplash",
  "flickr",
];

// the moves under way, so requests that arrive together do the work once
let moving = null;

function system() {
  // required lazily: pluginSystem.js requires modules that require HAXCMS.js
  return require("./plugins/pluginSystem.js");
}

/**
 * Whether plugins offer the media sources on this deployment. Not on HAXiam,
 * where plugins wait on haxtheweb/issues#3561, or with plugins switched off.
 */
async function pluginsOfferSources(haxcms) {
  if (process.env.HAXCMS_PLUGINS === "off") {
    return false;
  }
  const profile =
    haxcms && typeof haxcms.getDeploymentProfile === "function"
      ? haxcms.getDeploymentProfile()
      : "";
  if (
    (haxcms && haxcms.config && haxcms.config.iam) ||
    profile === "haxiam-managed"
  ) {
    return false;
  }
  return system().engineAvailable();
}

/** Whether a source's plugin is installed and can run on this target. */
async function pluginFits(id) {
  const host = await system().systemHost();
  const plugin = host ? host.get(id) : null;
  return (
    !!plugin &&
    plugin.status !== "refused" &&
    !(plugin.targetUnmet && plugin.targetUnmet.length)
  );
}

function blocked(id) {
  return system().deploymentConfig().blocked.includes(id);
}

/** Whether the plugin has a key of its own. Only that, never the key. */
function pluginHasKey(id) {
  const plugins = system();
  try {
    const file = plugins.records.secretsFile(plugins.configDirOf(), null, id);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof saved.apiKey === "string" && saved.apiKey !== "";
  } catch {
    return false;
  }
}

/** Turn a source's plugin on for every site and give it a key. */
async function giveKey(id, key) {
  const plugins = system();
  const on = await plugins.enable(null, id);
  if (on.status !== 200) {
    throw new Error(`the ${id} plugin could not be turned on`);
  }
  const saved = await plugins.saveSettings(null, id, { apiKey: key });
  if (saved.status !== 200) {
    throw new Error(`the ${id} plugin did not take its key`);
  }
}

/** Move one saved key. Returns whether core still has to offer the source. */
async function moveKey(haxcms, id, key) {
  if (blocked(id)) {
    return false;
  }
  const plugins = system();
  const record = plugins.records.read(plugins.configDirOf(), null, id);
  if (record && record.enabled === false) {
    // turned off: the key waits here for when the plugin is turned on again
    return false;
  }
  const enabled = !!record && record.enabled === true;
  const hasKey = pluginHasKey(id);
  if (!(enabled && hasKey)) {
    if (!(await pluginFits(id))) {
      return true;
    }
    if (hasKey) {
      const on = await plugins.enable(null, id);
      if (on.status !== 200) {
        throw new Error(`the ${id} plugin could not be turned on`);
      }
    } else {
      await giveKey(id, key);
    }
  }
  await removeApiKeys(haxcms, [id]);
  return false;
}

async function moveAll(haxcms) {
  const keys = await readEffectiveApiKeys(haxcms);
  const core = [];
  for (const id of MEDIA_SOURCE_PLUGINS) {
    if (!keys[id]) {
      continue;
    }
    try {
      if (await moveKey(haxcms, id, keys[id])) {
        core.push(id);
      }
    } catch (e) {
      // the source goes on working from core, and the next request tries again
      console.warn(
        `HAXcms media sources: the ${id} key stays in core for now: ${e && e.message}`,
      );
      core.push(id);
    }
  }
  return core;
}

/**
 * Move every media source key saved in core to its plugin. Does nothing once
 * they have moved. Returns the sources core still has to offer.
 */
async function moveSavedKeys(haxcms) {
  if (!(await pluginsOfferSources(haxcms))) {
    return MEDIA_SOURCE_PLUGINS.slice();
  }
  if (!moving) {
    moving = moveAll(haxcms).finally(() => {
      moving = null;
    });
  }
  return moving;
}

/** The sources whose key is still kept in core here, saved or not. */
async function keptInCore(haxcms) {
  const kept = await moveSavedKeys(haxcms);
  if (!(await pluginsOfferSources(haxcms))) {
    return kept;
  }
  const out = [];
  for (const id of MEDIA_SOURCE_PLUGINS) {
    if (kept.includes(id) || (!blocked(id) && !(await pluginFits(id)))) {
      out.push(id);
    }
  }
  return out;
}

/** `keys` without the sources whose key is a plugin's setting here. */
function visibleKeys(keys, kept) {
  const out = {};
  for (const id of Object.keys(keys)) {
    if (!MEDIA_SOURCE_PLUGINS.includes(id) || kept.includes(id)) {
      out[id] = keys[id];
    }
  }
  return out;
}

/** The saved keys System settings > API Keys shows. */
async function readSettingsKeys(haxcms) {
  const kept = await keptInCore(haxcms);
  return visibleKeys(await readApiKeys(haxcms), kept);
}

/**
 * Save what System settings > API Keys sends. A key for a source that is a
 * plugin here goes to the plugin, which is turned on; an empty one leaves the
 * plugin as it is. Every other key is saved as before.
 */
async function saveSettingsKeys(haxcms, payload) {
  const kept = await keptInCore(haxcms);
  const next = normalizeApiKeys(payload);
  const stored = await readApiKeys(haxcms);
  for (const id of MEDIA_SOURCE_PLUGINS) {
    if (kept.includes(id)) {
      continue;
    }
    if (next[id] !== "" && !blocked(id)) {
      await giveKey(id, next[id]);
      next[id] = "";
    } else {
      // a key waiting for a plugin that is off or blocked stays
      next[id] = next[id] || stored[id];
    }
  }
  return visibleKeys(await writeApiKeys(haxcms, next), kept);
}

module.exports = {
  MEDIA_SOURCE_PLUGINS,
  pluginsOfferSources,
  moveSavedKeys,
  readSettingsKeys,
  saveSettingsKeys,
};
