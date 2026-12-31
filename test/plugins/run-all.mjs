// DRAFT (plugin platform, contingent on https://github.com/haxtheweb/haxcms-plugins/pull/15).
//
// Runs the spec's conformance cases, then every core and contrib plugin's own tests, against real HAXcms storage
// through test/plugins/haxcms-adapter.mjs (Node runtime only; PHP plugins are haxcms-php's job).
//   npm run test:plugins            all of it
//   npm run test:plugins -- example   one plugin (folder name under optional-plugins/, core-plugins/ or conformance/reference/)
import { spawnSync } from "node:child_process";
import { readdirSync, existsSync, mkdtempSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
// the plugin spec this backend carries (src/lib/plugins/spec, haxtheweb/issues#3450)
const spec = join(here, "..", "..", "src", "lib", "plugins", "spec");
const adapter = join(here, "haxcms-adapter.mjs");
const only = process.argv[2];
const env = {
  ...process.env,
  HAXCMS_ROOT:
    process.env.HAXCMS_ROOT ||
    mkdtempSync(join(tmpdir(), "haxcms-plugin-cases-")) + "/",
};
const run = (args) =>
  spawnSync(process.execPath, args, { stdio: "inherit", env }).status === 0;

// A case this backend's adapter can't set up is a failure here, not a skip: the spec gained something haxcms-php or the
// reference engine has and this backend doesn't (PRAW rule "Plugins Work on Both Backends").
const runCases = (args) => {
  const r = spawnSync(process.execPath, args, {
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
    env,
    maxBuffer: 256 * 1024 * 1024,
  });
  process.stdout.write(r.stdout || "");
  const behind = (r.stdout || "").match(
    /^skip .*this backend's adapter cannot.*$/gm,
  );
  for (const line of behind || []) {
    console.log(`FAIL not built in this backend yet: ${line.slice(5)}`);
  }
  return r.status === 0 && !behind;
};

let failed = [];
if (!only && !run([join(spec, "conformance", "run.mjs"), "--backend", adapter]))
  failed.push("conformance");
// every plugin folder the spec checkout has (its base branch has conformance/reference/ only)
for (const tier of [
  "core-plugins",
  "optional-plugins",
  "conformance/reference",
]) {
  if (!existsSync(join(spec, tier))) continue;
  for (const name of readdirSync(join(spec, tier)).sort()) {
    const dir = join(spec, tier, name);
    if (only && name !== only) continue;
    if (!existsSync(join(dir, "tests"))) continue;
    if (
      !runCases([
        join(spec, "harness", "run-cases.mjs"),
        dir,
        "--runtime",
        "nodejs",
        "--backend",
        adapter,
      ])
    )
      failed.push(name);
  }
}
console.log(
  failed.length
    ? `\nfailed: ${failed.join(", ")}`
    : "\nall plugin cases pass against HAXcms storage",
);
process.exit(failed.length ? 1 : 0);
