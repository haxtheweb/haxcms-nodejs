"use strict";

// A HAXCMS_ROOT set without a trailing separator is the same root as one set
// with it: paths in HAXCMS.js are built as HAXCMS_ROOT + "<name>".
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function rootFor(value, home) {
  const out = execFileSync(
    process.execPath,
    [
      "-e",
      'const { HAXCMS } = require("./src/lib/HAXCMS.js"); process.stdout.write("ROOT=" + HAXCMS.HAXCMS_ROOT + "\\n"); process.exit(0);',
    ],
    {
      cwd: path.join(__dirname, "../.."),
      env: Object.assign({}, process.env, {
        HAXCMS_ROOT: value,
        HOME: home,
        USERPROFILE: home,
      }),
      encoding: "utf8",
    },
  );
  const match = /^ROOT=(.*)$/m.exec(out);
  return match ? match[1] : "";
}

test("HAXCMS_ROOT always ends with a path separator", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-root-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bare = path.join(home, "install");
  fs.mkdirSync(bare);
  assert.equal(rootFor(bare, home), bare + path.sep);
  assert.equal(rootFor(bare + path.sep, home), bare + path.sep);
});
