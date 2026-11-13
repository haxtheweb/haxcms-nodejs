#!/usr/bin/env node
// Local operator migration only. No HTTP route can assign site ownership.
const path = require("node:path");
const process = require("node:process");
const console = require("node:console");
const fs = require("node:fs/promises");
process.env.haxcms_middleware = "node-cli";
const { HAXCMS } = require("../src/lib/HAXCMS.js");
const { assignSiteOwner } = require("../src/lib/customCodeOwnership.js");
const store = require("../src/lib/customCodeStore.js");

async function main() {
  const args = process.argv.slice(2);
  const siteIndex = args.indexOf("--site");
  const userIndex = args.indexOf("--user");
  const siteName = siteIndex >= 0 ? args[siteIndex + 1] : "";
  const user = userIndex >= 0 ? args[userIndex + 1] : "";
  if (!siteName || !user || !HAXCMS.validateUser(user))
    throw new Error(
      "Usage: node scripts/assign-custom-code-owner.cjs --site SITE --user ACCOUNT [--import-legacy]",
    );
  const site = await HAXCMS.loadSite(siteName);
  if (!site) throw new Error("Site not found");
  await assignSiteOwner(HAXCMS, site, user);
  if (args.includes("--import-legacy")) {
    const legacy = await store.baseDirectory(HAXCMS);
    await fs.access(path.join(legacy, "code.json"));
    const state = await store.readState(HAXCMS, user, legacy);
    await store.withLock(HAXCMS, user, async (root, assertLock) => {
      const destination = path.join(root, "code.json");
      try {
        await fs.access(destination);
        throw new Error(
          "Account already has saved code; legacy import will not overwrite it",
        );
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await store.atomicJson(destination, state, assertLock);
    });
  }
  await site.rebuildManagedFiles();
  console.log(`Assigned ${siteName} to ${user} for user-wide custom code.`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
