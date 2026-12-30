"use strict";

// Which blocks the editor offers across the whole install (haxtheweb/issues#2818).
// Kept identical in haxcms-php (HAXCMSBlockSettings.php).
//
// Invariants:
// - the choice is a config entity document (CMI, the `config` entity, key
//   enabledBlocks): <systemConfig>/settings/enabledBlocks.json holding
//   { "enabled": [tag, ...] }, written atomically through ConfigStorage. An
//   older file that is a bare array of tags is still read;
// - with no document nothing changes: the editor gets config.json's
//   appStore.autoloader exactly as before;
// - the blocks that can be chosen are config.json's autoloader plus the
//   autoloader HAXcms ships (boilerplate/systemsetup/config.json), so a block
//   someone took out of config.json by hand can be turned back on here;
// - a saved choice names only those blocks, by tag, and holds at least one;
//   it is never a path or an import address, which come from the autoloaders.

const path = require("path");
const fs = require("fs");
const EntityRegistry = require("./EntityRegistry.js");
const ConfigStorage = require("./ConfigStorage.js");

const KEY = "enabledBlocks";
const TAG = /^[a-z][a-z0-9]*(-[a-z0-9]+)+$/;
const MAX_BLOCKS = 2000;

class BlockSettingsError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "BlockSettingsError";
    this.code = code;
    this.status = 400;
  }
}

function storageFor(haxcms) {
  const definition = new EntityRegistry().getDefinition("config");
  return new ConfigStorage(definition, {
    systemDirectory: haxcms.configDirectory,
  });
}

// tag -> import (or the tag itself when an autoloader lists bare tags)
function autoloaderEntries(autoloader) {
  const entries = {};
  if (Array.isArray(autoloader)) {
    autoloader.forEach((tag) => {
      const name = String(tag || "")
        .trim()
        .toLowerCase();
      if (TAG.test(name)) {
        entries[name] = name;
      }
    });
  } else if (autoloader && typeof autoloader === "object") {
    Object.keys(autoloader).forEach((tag) => {
      const name = String(tag || "")
        .trim()
        .toLowerCase();
      if (TAG.test(name)) {
        entries[name] = autoloader[tag];
      }
    });
  }
  return entries;
}

let shipped = null;
// the autoloader HAXcms ships, read once
function shippedAutoloader() {
  if (shipped === null) {
    try {
      const config = JSON.parse(
        fs.readFileSync(
          path.join(
            __dirname,
            "..",
            "boilerplate",
            "systemsetup",
            "config.json",
          ),
          "utf8",
        ),
      );
      shipped = autoloaderEntries(
        config && config.appStore ? config.appStore.autoloader : null,
      );
    } catch {
      shipped = {};
    }
  }
  return shipped;
}

function configAutoloader(haxcms) {
  return haxcms && haxcms.config && haxcms.config.appStore
    ? haxcms.config.appStore.autoloader
    : null;
}

/**
 * Every block that can be turned on or off: config.json's autoloader, then
 * the shipped blocks it leaves out, as { tag: import }.
 */
function availableBlocks(haxcms) {
  const available = autoloaderEntries(configAutoloader(haxcms));
  const fromShipped = shippedAutoloader();
  Object.keys(fromShipped).forEach((tag) => {
    if (!Object.prototype.hasOwnProperty.call(available, tag)) {
      available[tag] = fromShipped[tag];
    }
  });
  return available;
}

function cleanList(list) {
  if (!Array.isArray(list)) {
    return null;
  }
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const tag = String(list[i] || "")
      .trim()
      .toLowerCase();
    if (TAG.test(tag) && out.indexOf(tag) === -1) {
      out.push(tag);
    }
  }
  return out.sort();
}

/**
 * The saved choice as a sorted list of tags, or null when there is none (the
 * editor then gets config.json's autoloader unchanged).
 */
function readEnabledBlocks(haxcms) {
  let doc;
  try {
    doc = storageFor(haxcms).raw(KEY);
  } catch {
    return null;
  }
  if (doc === null) {
    return null;
  }
  const list = Array.isArray(doc) ? doc : doc && doc.enabled;
  const clean = cleanList(list);
  return clean && clean.length > 0 ? clean : null;
}

/**
 * Save the choice. null puts the editor back on config.json's autoloader.
 * hooks: the plugins' hooks around it (pluginSaves.systemSettingSave)
 * @returns the saved list, or null
 * @throws BlockSettingsError invalid-blocks (not a list of tags),
 *   unknown-block (a tag that can't be chosen), no-blocks (an empty list)
 */
async function saveEnabledBlocks(haxcms, list, hooks = null) {
  const storage = storageFor(haxcms);
  if (list === null) {
    if (hooks) {
      await hooks.ask(null, storage.read(KEY));
    }
    await storage.remove(KEY);
    if (hooks) {
      await hooks.saved(null);
    }
    return null;
  }
  if (!Array.isArray(list) || list.length > MAX_BLOCKS) {
    throw new BlockSettingsError(
      "invalid-blocks",
      "Invalid enabledBlocks payload",
    );
  }
  const available = availableBlocks(haxcms);
  const clean = [];
  for (let i = 0; i < list.length; i++) {
    const tag = typeof list[i] === "string" ? list[i].trim().toLowerCase() : "";
    if (!TAG.test(tag)) {
      throw new BlockSettingsError(
        "invalid-blocks",
        "Invalid enabledBlocks payload",
      );
    }
    if (!Object.prototype.hasOwnProperty.call(available, tag)) {
      throw new BlockSettingsError(
        "unknown-block",
        `${tag} is not a block this system has`,
      );
    }
    if (clean.indexOf(tag) === -1) {
      clean.push(tag);
    }
  }
  if (clean.length === 0) {
    throw new BlockSettingsError("no-blocks", "Turn on at least one block");
  }
  clean.sort();
  await storage.update(KEY, async (existing) => {
    const next = { enabled: clean };
    if (hooks) {
      await hooks.ask(next, existing);
    }
    return next;
  });
  if (hooks) {
    await hooks.saved({ enabled: clean });
  }
  return clean;
}

/**
 * The blocks that are on: the saved choice, or config.json's autoloader when
 * nothing was chosen. Sorted tags.
 */
function effectiveEnabledBlocks(haxcms) {
  const saved = readEnabledBlocks(haxcms);
  if (saved !== null) {
    return saved;
  }
  return Object.keys(
    autoloaderEntries(configAutoloader(haxcms) || ["grid-plate"]),
  ).sort();
}

/**
 * The autoloader the editor gets: the chosen blocks out of every available
 * block, in config.json's order then the shipped order, or config.json's
 * autoloader unchanged when nothing was chosen.
 */
function editorAutoloader(haxcms) {
  const chosen = readEnabledBlocks(haxcms);
  const fallback = configAutoloader(haxcms) || ["grid-plate"];
  if (chosen === null) {
    return fallback;
  }
  const available = availableBlocks(haxcms);
  const tags = Object.keys(available).filter(
    (tag) => chosen.indexOf(tag) !== -1,
  );
  // an autoloader of bare tags stays one
  if (Array.isArray(fallback)) {
    return tags;
  }
  const out = {};
  tags.forEach((tag) => {
    out[tag] = available[tag];
  });
  return out;
}

module.exports = {
  KEY,
  BlockSettingsError,
  availableBlocks,
  readEnabledBlocks,
  effectiveEnabledBlocks,
  saveEnabledBlocks,
  editorAutoloader,
  autoloaderEntries,
};
