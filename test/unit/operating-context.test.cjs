"use strict";

// HAXCMS.operatingContext from where the process runs (haxtheweb/issues#3544).
// The multi-site check used to call the async systemStructureContext() without
// awaiting it; its Promise is always truthy, so every server came out
// "single". A server whose working directory is not a site is a multi-site
// server; a site folder, or any CLI run, is a single site.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const assert = require("node:assert/strict");

const HAXCMS_LIB = path.resolve(
  __dirname,
  "..",
  "..",
  "src",
  "lib",
  "HAXCMS.js",
);

// what a fresh process sees, run in cwd with its own home so discoverConfigPath
// makes a throwaway config there
function contextIn(cwd, env = {}, script = "") {
  const home = path.join(cwd, ".home");
  fs.mkdirSync(home, { recursive: true });
  const res = spawnSync(
    process.execPath,
    [
      "-e",
      `const { HAXCMS } = require(${JSON.stringify(HAXCMS_LIB)});${script}
       process.stdout.write(JSON.stringify({
         operatingContext: HAXCMS.operatingContext,
         profile: HAXCMS.getDeploymentProfile(),
         servesMultisite: HAXCMS.servesMultisite(),
       }))`,
    ],
    {
      cwd,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        VERCEL_ENV: "",
        HAXCMS_ROOT: "",
        haxcms_middleware: "",
        ...env,
      },
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(res.status, 0, res.stderr);
  const out = res.stdout.slice(res.stdout.lastIndexOf('{"operatingContext"'));
  return JSON.parse(out);
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("a server whose working directory is not a site runs multi-site and has _sites", () => {
  const cwd = tempDir("haxcms-opctx-server-");
  try {
    const seen = contextIn(cwd);
    assert.equal(seen.operatingContext, "multisite");
    assert.equal(seen.servesMultisite, true);
    assert.ok(
      fs.existsSync(path.join(cwd, "_sites")),
      "_sites is created for a multi-site server",
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("a server started in a site folder is a single site and makes no _sites", () => {
  const cwd = tempDir("haxcms-opctx-site-");
  try {
    fs.writeFileSync(
      path.join(cwd, "site.json"),
      JSON.stringify({ id: "x", items: [], metadata: { site: { name: "x" } } }),
    );
    const seen = contextIn(cwd);
    assert.equal(seen.operatingContext, "single");
    assert.equal(fs.existsSync(path.join(cwd, "_sites")), false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("a CLI run is a single site even outside a site folder", () => {
  const cwd = tempDir("haxcms-opctx-cli-");
  try {
    const seen = contextIn(cwd, { haxcms_middleware: "node-cli" });
    assert.equal(seen.operatingContext, "single");
    assert.equal(seen.servesMultisite, false);
    assert.equal(fs.existsSync(path.join(cwd, "_sites")), false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("what the running server declared wins over the operating context", () => {
  const cwd = tempDir("haxcms-opctx-runtime-");
  try {
    const single = contextIn(
      cwd,
      {},
      'HAXCMS.runtimeServerMode = "single-site";',
    );
    assert.equal(single.operatingContext, "multisite");
    assert.equal(single.servesMultisite, false);
    const multi = contextIn(
      cwd,
      { haxcms_middleware: "node-cli" },
      'HAXCMS.runtimeServerMode = "multisite";',
    );
    assert.equal(multi.servesMultisite, true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
