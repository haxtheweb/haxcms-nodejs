"use strict";

// Rewrite references to site files that were renamed (haxtheweb/issues#3542
// A3) or moved (#3525). Renaming files/a.png to files/b.png moves the file;
// every page that names it must name the new file, or its image 404s. Same
// rules as haxcms-php lib/FileReferenceRewrite.php.
//
// Every function takes the files as (fromPath, toPath), or as one Map of
// from => to for several at once.
//
// What counts as a reference: an attribute value (any attribute: src, href,
// source, poster, image, srcset and other candidate lists) whose address, or
// one of whose comma-separated candidates, resolves to the old path by the
// same rule FileContentScanner.normalizeFileReference uses to find a page's
// files (a leading "./", "/" or site folder prefix, a query string and a
// fragment are all allowed, and the address may be percent-encoded). Plain
// text that merely mentions the path is not a reference and is left alone.
//
// Invariants:
// - for a rename only the last path segment of a matching address changes,
//   and for a move the part from files/ on; its prefix, query string and
//   fragment stay as written, so a reference keeps working from wherever it
//   was written;
// - the new name is percent-encoded per segment, so it can never end an
//   attribute value or add markup;
// - metadata walks only plain objects and arrays, never follows a key that
//   could reach a prototype (__proto__, constructor, prototype), and stops
//   at MAX_DEPTH.

const FileContentScanner = require("./FileContentScanner.js");

const MAX_DEPTH = 12;
const UNSAFE_KEYS = ["__proto__", "constructor", "prototype"];
// a quoted attribute value after its name; the stored HTML is serialized,
// so values are always quoted
const ATTRIBUTE =
  /(\s[A-Za-z_:][-A-Za-z0-9_:.]*\s*=\s*)(?:"([^"]*)"|'([^']*)')/g;

function decodeSafely(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// the file a single address names, as a files/... path, or ""
function referencedPath(address) {
  const raw = String(address || "").trim();
  if (raw === "") {
    return "";
  }
  const direct = FileContentScanner.normalizeFileReference(raw);
  const cut = raw.split(/[?#]/)[0];
  const decoded = FileContentScanner.normalizeFileReference(decodeSafely(cut));
  return decoded !== "" ? decoded : direct;
}

function encodeName(name) {
  return String(name)
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

const asMoves = (from, to) =>
  from instanceof Map ? from : new Map([[from, to]]);
const folderOf = (file) => file.substring(0, file.lastIndexOf("/") + 1);
// where the files/ part of an address starts, however its slash is written
const FILES_PART = /files(?:\/|\\|%2[fF]|%5[cC])/;

/**
 * The address with its file's new name or place, or null when it names none
 * of the moved files.
 */
function renamedAddress(address, moves) {
  const fromPath = referencedPath(address);
  if (!moves.has(fromPath)) {
    return null;
  }
  const toPath = moves.get(fromPath);
  const suffixAt = address.search(/[?#]/);
  const pathPart = suffixAt === -1 ? address : address.substring(0, suffixAt);
  const suffix = suffixAt === -1 ? "" : address.substring(suffixAt);
  if (folderOf(fromPath) !== folderOf(toPath)) {
    const filesAt = pathPart.search(FILES_PART);
    return pathPart.substring(0, filesAt) + encodeName(toPath) + suffix;
  }
  const slash = Math.max(pathPart.lastIndexOf("/"), pathPart.lastIndexOf("\\"));
  const newName = toPath.substring(toPath.lastIndexOf("/") + 1);
  return pathPart.substring(0, slash + 1) + encodeName(newName) + suffix;
}

/**
 * One attribute value (or a metadata string) with references to the moved
 * files changed. A value that is not one whole address is read as a candidate
 * list (srcset): each comma-separated candidate's address (its first word)
 * is checked on its own.
 * @returns {{value: string, count: number}}
 */
function rewriteValue(value, fromPath, toPath) {
  const text = String(value);
  const moves = asMoves(fromPath, toPath);
  const whole = renamedAddress(text.trim(), moves);
  if (whole !== null) {
    return { value: text.replace(text.trim(), () => whole), count: 1 };
  }
  let count = 0;
  const parts = text.split(",").map((part) => {
    const address = part.trim().split(/\s+/)[0];
    if (!address) {
      return part;
    }
    const next = renamedAddress(address, moves);
    if (next === null) {
      return part;
    }
    count++;
    return part.replace(address, () => next);
  });
  return { value: parts.join(","), count };
}

/**
 * Page HTML with every attribute reference to a moved file changed.
 * @returns {{content: string, count: number}} count of references changed
 */
function rewriteHtml(html, fromPath, toPath) {
  const source = typeof html === "string" ? html : "";
  const moves = asMoves(fromPath, toPath);
  let count = 0;
  const content = source.replace(
    ATTRIBUTE,
    (match, lead, doubleQuoted, singleQuoted) => {
      const quote = doubleQuoted !== undefined ? '"' : "'";
      const value = doubleQuoted !== undefined ? doubleQuoted : singleQuoted;
      if (value.indexOf("files/") === -1 && value.indexOf("files%2F") === -1) {
        return match;
      }
      const result = rewriteValue(value, moves);
      if (result.count === 0) {
        return match;
      }
      count += result.count;
      return lead + quote + result.value + quote;
    },
  );
  return { content, count };
}

/**
 * Change references to the moved files in the string values of a metadata object
 * (page metadata, site metadata), in place.
 * @returns {number} references changed
 */
function rewriteMetadata(target, fromPath, toPath, depth = 0) {
  const moves = asMoves(fromPath, toPath);
  if (!target || typeof target !== "object" || depth > MAX_DEPTH) {
    return 0;
  }
  let count = 0;
  const keys = Array.isArray(target)
    ? target.map((_, i) => i)
    : Object.keys(target);
  for (const key of keys) {
    if (UNSAFE_KEYS.indexOf(String(key)) !== -1) {
      continue;
    }
    const value = target[key];
    if (typeof value === "string") {
      if (value.indexOf("files") === -1) {
        continue;
      }
      const result = rewriteValue(value, moves);
      if (result.count > 0) {
        target[key] = result.value;
        count += result.count;
      }
    } else if (value && typeof value === "object") {
      count += rewriteMetadata(value, moves, null, depth + 1);
    }
  }
  return count;
}

module.exports = {
  rewriteHtml,
  rewriteValue,
  rewriteMetadata,
  referencedPath,
};
