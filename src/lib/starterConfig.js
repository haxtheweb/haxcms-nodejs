// Is a config folder's config.json still the starter file HAXcms wrote, or did
// someone set it up? (haxtheweb/issues#3568)
//
// A run that finds no config folder makes ~/.haxcmsconfig and copies in
// boilerplate/systemsetup/config.json, whose deploymentProfile
// (self-hosted-multi-site) describes a server being installed. For the HAX
// CLI building one site that file says nothing about the site, on the run
// that wrote it or on any later one.
//
// Invariants: only an exact, unedited starter file counts, so any change
// someone made (the profile included) means the file is theirs and its
// profile wins. Nothing is written. Only the config folder a run falls back
// to counts (the home folder's, or the packaged one when no home folder can
// be made), never a _config found above the working directory. A working
// directory that belongs to a multi-site install keeps the file's profile.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { isFallbackConfig } = require("./discoverConfigPath.js");

// sha256 of JSON.stringify(parsed file), so line endings and indentation
// don't matter, for each starter config.json released with a
// deploymentProfile. When boilerplate/systemsetup/config.json changes, add
// its digest at the end and keep the rest: they are on people's machines.
const STARTER_CONFIG_DIGESTS = [
  "0585baac5d4a9cbc3900a7406f490fa754eacde2f858cac70428967791accf64",
  "a56ab05f0821d7b28871eaf90b8e86bfe04668f8d7e002ef358a58d6cdde7d91",
  "ef0631d2b8dc9d154338be4f645e40f7554c982897796388686fb20249b1bd34",
  "6975ec8f5a1fe86a6d778fb1eb019a942ae7106643064239ef7807b07462c369",
  "e5968b32d82366ce2d88293af7a10a633f72f2a5365c691de8389807c2f23bc2",
  "69d969bba49366e1567fbba7768b7c351c6fb76f036743b4bb1d5afac6242e11",
  "78bfffd5265d00a1fb20fdbf0757d86ee2076ee78b64690c624ce98c25778f7f",
  "1b0dc052e9dda016300434be575f1cab9b1892b50c0be23625e91f4ae6e32abb",
  "0b1d1f6e5ab85ca760c9d307cb25cb8bc23727982da21b972555cdaf0cd43299",
  "68827408e02e5344b9bb28d5902ae7e116f3a4a596d4bfc8b202453571b8a0bf",
  "cf43fc9c1c833b1d9eb126e8ce332542a54e5be0fdc2ec03ca8454eab59a4a8e",
];

/** the digest of a config.json's text, or "" when it isn't JSON */
function configDigest(text) {
  try {
    return crypto
      .createHash("sha256")
      .update(JSON.stringify(JSON.parse(text)))
      .digest("hex");
  } catch {
    return "";
  }
}

/** whether the config.json in a config folder is an unedited starter file */
function isStarterConfig(configDirectory) {
  try {
    const text = fs.readFileSync(
      path.join(configDirectory, "config.json"),
      "utf8",
    );
    return STARTER_CONFIG_DIGESTS.includes(configDigest(text));
  } catch {
    return false;
  }
}

/**
 * Whether a folder is part of a multi-site install: the install's root (it
 * holds the sites folder) or anywhere inside the sites folder.
 */
function inMultisiteInstall(directory, sitesDirectory) {
  const resolved = path.resolve(directory);
  return (
    resolved.split(path.sep).includes(sitesDirectory) ||
    fs.existsSync(path.join(resolved, sitesDirectory))
  );
}

/**
 * Whether the config a CLI run found says nothing about the site it is
 * working on: the fallback folder's unedited starter file, with the working
 * directory outside any multi-site install.
 */
function isUnsetForCli(configDirectory, directory, sitesDirectory) {
  return (
    isFallbackConfig &&
    isStarterConfig(configDirectory) &&
    !inMultisiteInstall(directory, sitesDirectory)
  );
}

module.exports = {
  STARTER_CONFIG_DIGESTS,
  configDigest,
  isStarterConfig,
  inMultisiteInstall,
  isUnsetForCli,
};
