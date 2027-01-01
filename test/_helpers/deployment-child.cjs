"use strict";

// Child process for test/unit/editing-deployment.test.cjs.
//   serve            starts src/app.js in this folder as a deployment does,
//                    and prints {"port":n} once it answers
//   files            writes the files HAXcms manages (index.html and others)
//                    for the site in this folder
//   static <folder>  writes the static copy of the site in this folder there,
//                    the pages `hax site site:build-static` writes

const fs = require("node:fs");
const path = require("node:path");

const src = path.join(__dirname, "../../src");
const say = (what) =>
  process.stdout.write("\nANSWER " + JSON.stringify(what) + "\n");

async function main() {
  if (process.argv[2] === "serve") {
    const app = require(path.join(src, "app.js"));
    await app.serverReady;
    say({ port: app.server.address().port });
    return;
  }
  const { systemStructureContext } = require(path.join(src, "lib/HAXCMS.js"));
  const { renderStaticPages } = require(path.join(src, "lib/staticPages.js"));
  const site = await systemStructureContext(process.cwd());
  if (process.argv[2] === "files") {
    await site.rebuildManagedFiles();
    say({ done: true });
    process.exit(0);
  }
  for (const page of await renderStaticPages(site)) {
    const file = path.join(process.argv[3], page.path);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, page.html);
  }
  say({ done: true });
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
