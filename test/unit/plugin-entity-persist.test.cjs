"use strict";

// A plugin entity with a store outlives the request that saved it (haxcms-plugins spec/04, Plugin entity storage;
// haxtheweb/issues#3517). The real app runs twice in child processes over one temp HAXcms root
// (test/_helpers/plugin-entity-persist-child.cjs): the first enables glossary for a site and adds a term; the second,
// a restarted server with no memory of the first, must still list the term and mark it on the page.
//
// Constraints honored: CommonJS (.cjs), require(), node:test + node:assert/strict, no optional chaining.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CHILD = path.join(
  __dirname,
  "..",
  "_helpers",
  "plugin-entity-persist-child.cjs",
);

function runChild(root, step) {
  const env = Object.assign({}, process.env, {
    HOME: root,
    USERPROFILE: root,
    VERCEL_ENV: "",
    NODE_ENV: "",
  });
  delete env.HAXCMS_ENABLE_SSL;
  delete env.HAXCMS_PLUGIN_DIRS;
  const res = spawnSync(process.execPath, [CHILD, step], {
    cwd: root,
    env: env,
    encoding: "utf8",
    timeout: 120000,
  });
  const line = String(res.stdout || "")
    .split("\n")
    .find(function (l) {
      return l.indexOf("RESULT ") === 0;
    });
  assert.ok(line, step + ": no result from child:\n" + res.stdout + res.stderr);
  return JSON.parse(line.slice("RESULT ".length));
}

test("a glossary term saved in one request is there on the next server's page view", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-entity-persist-"));
  try {
    const first = runChild(root, "create");
    assert.equal(first.enable, 200);
    assert.equal(first.created, true, "the term was saved");
    assert.equal(first.storeFile, true, "the term is in the glossary's store");
    assert.equal(first.pageStatus, 200);
    assert.equal(first.pageMarked, true, "the term is marked on the page");

    const second = runChild(root, "view");
    assert.equal(second.storeFile, true);
    assert.equal(second.listStatus, 200);
    assert.equal(
      second.listHasTerm,
      true,
      "a restarted server lists the term from the store",
    );
    assert.equal(second.pageStatus, 200);
    assert.equal(
      second.pageMarked,
      true,
      "a restarted server still marks the term on the page",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
