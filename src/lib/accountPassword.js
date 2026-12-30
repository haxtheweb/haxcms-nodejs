const fs = require("fs-extra");
const path = require("path");
const { writeFileAtomic } = require("./ConfigStorage.js");

// Changing the account's password from My Settings (haxtheweb/issues#3505).
// Parity with haxcms-php system/backend/php/lib/HAXCMSAccountPassword.php.
//
// Security (SEC-ACCOUNT): the rules this file keeps.
//   - A new password has at least 12 characters; nothing else is asked of it.
//     Passwords already in use keep working whatever their length.
//   - Only a hash is written, to private system config.
//   - A password that comes from the environment is not ours to change.

const MIN_LENGTH = 12;
const MAX_BYTES = 1024;

function userFile(haxcms) {
  return path.join(haxcms.configDirectory, ".user");
}

/** Whether this account's password is one HAXcms keeps and can write. */
function isChangeable(haxcms, user) {
  if (!haxcms || !haxcms.user || haxcms.user.name !== user) {
    return false;
  }
  try {
    const file = userFile(haxcms);
    fs.accessSync(file, fs.constants.W_OK);
    // in use is what the file holds, so nothing else (the environment) set it
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    return stored.name === user && stored.password === haxcms.user.password;
  } catch {
    return false;
  }
}

/** Why a new password is refused: "" | invalid | short */
function problemWith(password) {
  if (
    typeof password !== "string" ||
    password.includes("\u0000") ||
    Buffer.byteLength(password, "utf8") > MAX_BYTES
  ) {
    return "invalid";
  }
  return Array.from(password).length < MIN_LENGTH ? "short" : "";
}

/** Write the new password's hash, then use it. Throws when it can't be kept. */
function change(haxcms, password) {
  const hash = haxcms.hashPassword(password);
  if (hash === "") {
    throw new Error("The new password could not be hashed");
  }
  const name = haxcms.user.name;
  writeFileAtomic(
    userFile(haxcms),
    JSON.stringify({ name: name, password: hash }, null, 2),
    0o600,
    0o700,
  );
  haxcms.user = { name: name, password: hash };
  haxcms.superUser = { name: name, password: hash };
  // the file the first password was handed over in is out of date now
  try {
    fs.removeSync(path.join(haxcms.configDirectory, ".initial-admin-password"));
  } catch {
    // best-effort: it no longer opens anything
  }
}

module.exports = { MIN_LENGTH, change, isChangeable, problemWith };
