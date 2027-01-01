"use strict";

// The account a server is told to make on its first start, for containers
// (haxtheweb/issues#2910). Read only while there is no account yet: after
// that these do nothing, so the password can be changed in HAXcms and stays
// changed. HAXCMS_RUNTIME_USERNAME / _PASSWORD are the other way: they
// replace the account on every start and nobody can change them.
//
//   HAXCMS_INSTALL_PASSWORD       at least 12 characters
//   HAXCMS_INSTALL_PASSWORD_FILE  a file with it instead (a Docker secret)
//   HAXCMS_INSTALL_USERNAME       admin unless given
//   HAXCMS_INSTALL_EMAIL          suggested to them (lib/accountEmail.js)
//
// haxcms-php's image reads the same names (scripts/docker/first-start.php).

const fs = require("fs");
const { MIN_LENGTH } = require("./accountPassword.js");

/** The same letters a name can have as in haxcms-php's installer. */
function cleanName(value) {
  return (
    String(value || "")
      .replace(/[^A-Za-z0-9_.-]/g, "")
      .slice(0, 64) || "admin"
  );
}

/**
 * The account to make, or null when none was given. Throws when one was given
 * that won't do: a server told who its owner is must not start with another.
 * @returns {{name: string, password: string}|null}
 */
function installAccount(env = process.env) {
  let password = env.HAXCMS_INSTALL_PASSWORD || "";
  const file = (env.HAXCMS_INSTALL_PASSWORD_FILE || "").trim();
  if (file !== "") {
    try {
      password = fs.readFileSync(file, "utf8").replace(/[\r\n]+$/, "");
    } catch {
      password = "";
    }
    if (password === "") {
      throw new Error(
        "HAXcms: no password could be read from HAXCMS_INSTALL_PASSWORD_FILE.",
      );
    }
  }
  if (password === "") {
    return null;
  }
  if (password.length < MIN_LENGTH) {
    throw new Error(
      `HAXcms: HAXCMS_INSTALL_PASSWORD needs at least ${MIN_LENGTH} characters.`,
    );
  }
  return { name: cleanName(env.HAXCMS_INSTALL_USERNAME), password };
}

module.exports = { installAccount };
