"use strict";

// Move a folder, also when the two ends are on different filesystems. A
// container keeps _sites and _archived on volumes of their own (the Dockerfile
// declares them), and rename() refuses to cross from one to the other (EXDEV),
// so archiving and restoring a site has to be able to copy instead. Same rules
// as haxcms-php lib/MoveFolder.php.
//
// Invariants:
// - the folder is never half there: it is copied under a hidden name next to
//   where it goes and takes its own name once the copy is complete;
// - a move that fails leaves the original as it was and nothing at the new
//   place;
// - the original goes only once the copy is in place;
// - links are copied as links, never followed (a site's build/ can be one, and
//   what it points at is not the site's to copy).
//
// The hidden name starts with a dot, which every listing of sites skips.

const fs = require("fs-extra");
const path = require("path");
const crypto = require("crypto");
const coreLog = require("./coreLog.js");

const PREFIX = ".moving-";

function hiddenBeside(target) {
  return path.join(
    path.dirname(target),
    PREFIX + crypto.randomBytes(8).toString("hex"),
  );
}

async function copyAcross(from, to) {
  const staged = hiddenBeside(to);
  try {
    await fs.copy(from, staged, {
      dereference: false,
      preserveTimestamps: true,
      errorOnExist: true,
    });
    await fs.rename(staged, to);
  } catch (error) {
    await fs.remove(staged).catch(() => {});
    throw error;
  }
  // out of the way in one step, so the site is never listed half deleted
  const leaving = hiddenBeside(from);
  try {
    await fs.rename(from, leaving);
  } catch (error) {
    await fs.remove(to).catch(() => {});
    throw error;
  }
  await fs.remove(leaving).catch((error) => {
    // the move is done; what is left over only takes up space
    coreLog.writeFailed("clearing the moved folder", leaving, error);
  });
}

/**
 * @param {string} from an existing folder
 * @param {string} to   where it goes; must not exist
 */
async function moveFolder(from, to) {
  try {
    await fs.rename(from, to);
  } catch (error) {
    if (!error || error.code !== "EXDEV") {
      throw error;
    }
    await copyAcross(from, to);
  }
}

module.exports = { moveFolder };
