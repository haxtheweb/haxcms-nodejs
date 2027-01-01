"use strict";

// The account a server is given for its first start (lib/installAccount.js,
// haxtheweb/issues#2910): made once, kept as a hash, and never read again.
// HAXCMS is set up when it is required, so each start is a child process.

const { test, describe, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("child_process");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const LIB = path.resolve(__dirname, "../../src/lib");
const PASSWORD = "good-password-1";
const made = [];

function folder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-install-"));
  made.push(dir);
  fs.ensureDirSync(path.join(dir, "_config"));
  fs.writeFileSync(path.join(dir, "_config", ".isHAXcmsConfig"), "");
  return dir;
}

function start(dir, env) {
  const childEnv = Object.assign({}, process.env, { HAXCMS_ROOT: dir + "/" });
  Object.keys(childEnv)
    .filter((name) => /^HAXCMS_(RUNTIME|INSTALL)_|^haxcms_/.test(name))
    .forEach((name) => delete childEnv[name]);
  Object.assign(childEnv, env);
  const script = `const { HAXCMS } = require(${JSON.stringify(path.join(LIB, "HAXCMS.js"))});
    const email = require(${JSON.stringify(path.join(LIB, "accountEmail.js"))});
    process.stdout.write(JSON.stringify({ name: HAXCMS.user.name,
      good: HAXCMS.verifyStoredPassword(HAXCMS.user.password, ${JSON.stringify(PASSWORD)}),
      suggested: email.describe(HAXCMS, HAXCMS.user.name).suggested }));`;
  const run = spawnSync(process.execPath, ["-e", script], {
    cwd: dir,
    env: childEnv,
    encoding: "utf8",
  });
  assert.equal((run.stdout + run.stderr).includes(PASSWORD), false);
  return {
    code: run.status,
    said: run.stderr,
    account: run.status === 0 ? JSON.parse(run.stdout) : null,
  };
}

after(() => made.forEach((dir) => fs.removeSync(dir)));

describe("the account given for the first start", () => {
  test("is made once, and the environment means nothing after that", () => {
    const dir = folder();
    const first = start(dir, {
      HAXCMS_INSTALL_USERNAME: "jo",
      HAXCMS_INSTALL_PASSWORD: PASSWORD,
      HAXCMS_INSTALL_EMAIL: "jo@example.test",
    });
    assert.deepEqual(first.account, {
      name: "jo",
      good: true,
      suggested: "jo@example.test",
    });
    assert.match(first.said, /set up, with the account it was given/);
    const user = fs.readJsonSync(path.join(dir, "_config", ".user"));
    assert.match(user.password, /^scrypt\$/);
    assert.equal(
      fs.existsSync(path.join(dir, "_config", ".initial-admin-password")),
      false,
    );
    const second = start(dir, {
      HAXCMS_INSTALL_USERNAME: "eve",
      HAXCMS_INSTALL_PASSWORD: "another-password",
    });
    assert.equal(second.account.name, "jo");
    assert.equal(second.account.good, true);
  });

  test("can have its password in a file", () => {
    const dir = folder();
    fs.writeFileSync(path.join(dir, "secret"), PASSWORD + "\n");
    const run = start(dir, {
      HAXCMS_INSTALL_PASSWORD_FILE: path.join(dir, "secret"),
    });
    assert.equal(run.account.name, "admin");
    assert.equal(run.account.good, true);
  });

  test("stops the server when it won't do", () => {
    for (const env of [
      { HAXCMS_INSTALL_PASSWORD: "short" },
      { HAXCMS_INSTALL_PASSWORD_FILE: "/no/such/file" },
    ]) {
      const dir = folder();
      const run = start(dir, env);
      assert.notEqual(run.code, 0);
      assert.match(run.said, /HAXcms: /);
      assert.equal(fs.existsSync(path.join(dir, "_config", ".user")), false);
    }
  });

  test("is not the HAX CLI's business", () => {
    const run = start(folder(), {
      haxcms_middleware: "node-cli",
      HAXCMS_INSTALL_PASSWORD: "short",
    });
    assert.equal(run.code, 0);
    assert.equal(run.account.name, "admin");
  });
});
