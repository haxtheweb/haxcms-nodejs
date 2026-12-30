#!/usr/bin/env node
/**
 * Does Make (haxtheweb/haxcms-browser) know every optional plugin this
 * repository carries? Its src/runtime/plugins.cjs names each one, as CORE (it
 * runs in a tab) or LISTED_ONLY (it can't, and the Plugins screen says so),
 * and its tests fail for one that is in neither. This says so here, on the
 * pull request that brings the plugin, not later in Make.
 *
 *   node scripts/make-plugins-check.mjs <path to haxcms-browser's plugins.cjs>
 *
 * The file is read as text, never run.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const LISTS = ["CORE", "LISTED_ONLY"];

/** the plugin ids in one of the lists, or null when the list isn't there */
export function listedIn(source, name) {
  const start = source.indexOf(`const ${name} = [`);
  const end = start < 0 ? -1 : source.indexOf("];", start);
  if (end < 0) {
    return null;
  }
  return source
    .slice(start, end)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => !line.startsWith("//"))
    .flatMap((line) => [...line.matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]));
}

/** the optional plugins Make's file doesn't name */
export function unknownToMake(source, plugins) {
  const known = new Set();
  for (const name of LISTS) {
    const ids = listedIn(source, name);
    if (!ids || ids.length === 0) {
      throw new Error(
        `no ${name} list in haxcms-browser's plugins.cjs; if it moved, change scripts/make-plugins-check.mjs`,
      );
    }
    ids.forEach((id) => known.add(id));
  }
  return plugins.filter((id) => !known.has(id));
}

/** the optional plugins the plugin spec copy carries */
export function optionalPlugins(root) {
  const dir = path.join(root, "src/lib/plugins/spec/optional-plugins");
  return fs
    .readdirSync(dir)
    .filter((id) => fs.existsSync(path.join(dir, id, "plugin.yaml")))
    .sort();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    globalThis.console.error(
      "usage: node scripts/make-plugins-check.mjs <plugins.cjs>",
    );
    process.exit(2);
  }
  const plugins = optionalPlugins(
    path.dirname(path.dirname(fileURLToPath(import.meta.url))),
  );
  const missing = unknownToMake(fs.readFileSync(file, "utf8"), plugins);
  if (missing.length > 0) {
    globalThis.console.error(
      `::error::Make doesn't know ${missing.join(", ")}. Add each to CORE (with its code in src/runtime/core-modules.cjs) or LISTED_ONLY in haxtheweb/haxcms-browser src/runtime/plugins.cjs first (it skips a plugin haxcms-nodejs doesn't have yet), then run this again.`,
    );
    process.exit(1);
  }
  globalThis.console.log(`Make knows all ${plugins.length} optional plugins`);
}
