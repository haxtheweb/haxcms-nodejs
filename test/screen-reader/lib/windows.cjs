"use strict";

// NVDA on this Windows desktop. Guidepup (MIT) brings a portable NVDA and
// starts it with settings of its own; it leaves an installed NVDA as it was.
// It is not a dependency of HAXcms: GUIDEPUP_DIR says where it is
// (../README.md).

const fs = require("fs");
const { createRequire } = require("module");
const os = require("os");
const path = require("path");

const HOW =
  "Set it up as test/screen-reader/README.md says, and point GUIDEPUP_DIR to it.";

// NVDA as it comes, except that it doesn't read each key back, as with Orca:
// what is heard is then all HAX.
const NVDA_SETTINGS = {
  keyboard: { speakTypedCharacters: 0, speakTypedWords: 0 },
};

function loadGuidepup() {
  const dir = process.env.GUIDEPUP_DIR;
  if (!dir) throw new Error(`GUIDEPUP_DIR is not set. ${HOW}`);
  try {
    return createRequire(path.join(path.resolve(dir), "package.json"))(
      "@guidepup/guidepup",
    );
  } catch (error) {
    throw new Error(`No Guidepup in ${dir} (${error.message}). ${HOW}`);
  }
}

// The certificate of the relay in Guidepup's NVDA, where its installer puts it.
function readCertificate(version) {
  const cache =
    process.env.GUIDEPUP_SCREEN_READERS_PATH ||
    path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
      "guidepup",
    );
  return fs.readFileSync(
    path.join(
      cache,
      `nvda/all/${version}/extracted/userConfig/remoteAccess/localRelay/NvdaRemoteRelay.pem`,
    ),
  );
}

async function startDesktop({ width = 1400, height = 950 } = {}) {
  const { nvda } = loadGuidepup();
  const certificate = readCertificate(nvda.version);
  await nvda.start({ capture: false, settings: NVDA_SETTINGS });
  return {
    env: process.env,
    width,
    height,
    version: nvda.version,
    certificate,
    stop: () => nvda.stop().catch(() => {}),
  };
}

module.exports = { startDesktop };
