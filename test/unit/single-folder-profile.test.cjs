"use strict";

// A single site run from its own folder (the HAX CLI, site:build-static) with
// no config.json of its own is a single-site deployment
// (haxtheweb/issues#3535). The in-memory config fallback is the server-setup
// boilerplate, whose self-hosted-multi-site profile used to win, so the site's
// own plugin list (_config/plugins/enabled.json) was never read in the build
// that publishes it. A config.json that names a profile still wins, and a
// server (not the CLI) keeps its profile.
//
// HAXCMS is a singleton set up when it is required, so each case runs in a
// child process with its own working directory.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const LIB = path.resolve(__dirname, "../../src/lib");

function profileIn(dir, env) {
  const script =
    "const { HAXCMS } = require(" +
    JSON.stringify(path.join(LIB, "HAXCMS.js")) +
    ");" +
    "const list = require(" +
    JSON.stringify(path.join(LIB, "plugins/sitePluginList.js")) +
    ");" +
    "process.stdout.write(JSON.stringify({ profile: HAXCMS.getDeploymentProfile(), " +
    "context: HAXCMS.operatingContext, readsLists: list.readsSiteLists() }));";
  const childEnv = Object.assign({}, process.env);
  delete childEnv.haxcms_middleware;
  Object.assign(childEnv, env || {});
  const out = execFileSync(process.execPath, ["-e", script], {
    cwd: dir,
    env: childEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(out);
}

function siteFolder(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-profile-"));
  fs.mkdirSync(path.join(dir, "_config"));
  fs.writeFileSync(path.join(dir, "_config", ".isHAXcmsConfig"), "");
  if (config) {
    fs.writeJsonSync(path.join(dir, "_config", "config.json"), config);
  }
  return dir;
}

describe("deployment profile of a single site run from its own folder", () => {
  test("the CLI with no config.json is single-site and reads the site plugin list", () => {
    const dir = siteFolder(null);
    try {
      const r = profileIn(dir, { haxcms_middleware: "node-cli" });
      assert.equal(r.profile, "single-site");
      assert.equal(r.readsLists, true);
      // nothing was written: the fallback stays in memory
      assert.equal(
        fs.existsSync(path.join(dir, "_config", "config.json")),
        false,
      );
    } finally {
      fs.removeSync(dir);
    }
  });

  test("a config.json that names a profile wins over the single-site default", () => {
    const dir = siteFolder({ deploymentProfile: "self-hosted-multi-site" });
    try {
      const r = profileIn(dir, { haxcms_middleware: "node-cli" });
      assert.equal(r.profile, "self-hosted-multi-site");
      assert.equal(r.readsLists, false);
    } finally {
      fs.removeSync(dir);
    }
  });

  test("a server (not the CLI) with no config.json keeps the setup profile", () => {
    const dir = siteFolder(null);
    try {
      const r = profileIn(dir, {});
      assert.equal(r.profile, "self-hosted-multi-site");
      assert.equal(r.readsLists, false);
    } finally {
      fs.removeSync(dir);
    }
  });
});
