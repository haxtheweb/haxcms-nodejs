"use strict";

// Rewrite references to a renamed site file (haxtheweb/issues#3542 A3).
// Renaming files/a.png to files/b.png moves the file; every page that names
// it must name the new file, or its image 404s. Same rules as haxcms-php
// lib/FileReferenceRewrite.php.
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
// - only the last path segment of a matching address changes, to the new
//   file name; its prefix, query string and fragment stay as written, so a
//   reference keeps working from wherever it was written;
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

/**
 * The address with its file name changed, or null when it does not name
 * fromPath.
 */
function renamedAddress(address, fromPath, toPath) {
  if (referencedPath(address) !== fromPath) {
    return null;
  }
  const suffixAt = address.search(/[?#]/);
  const pathPart = suffixAt === -1 ? address : address.substring(0, suffixAt);
  const suffix = suffixAt === -1 ? "" : address.substring(suffixAt);
  const slash = Math.max(pathPart.lastIndexOf("/"), pathPart.lastIndexOf("\\"));
  const newName = toPath.substring(toPath.lastIndexOf("/") + 1);
  return pathPart.substring(0, slash + 1) + encodeName(newName) + suffix;
}

/**
 * One attribute value (or a metadata string) with references to fromPath
 * renamed. A value that is not one whole address is read as a candidate
 * list (srcset): each comma-separated candidate's address (its first word)
 * is checked on its own.
 * @returns {{value: string, count: number}}
 */
function rewriteValue(value, fromPath, toPath) {
  const text = String(value);
  const whole = renamedAddress(text.trim(), fromPath, toPath);
  if (whole !== null) {
    return { value: text.replace(text.trim(), () => whole), count: 1 };
  }
  let count = 0;
  const parts = text.split(",").map((part) => {
    const address = part.trim().split(/\s+/)[0];
    if (!address) {
      return part;
    }
    const next = renamedAddress(address, fromPath, toPath);
    if (next === null) {
      return part;
    }
    count++;
    return part.replace(address, () => next);
  });
  return { value: parts.join(","), count };
}

/**
 * Page HTML with every attribute reference to fromPath renamed to toPath.
 * @returns {{content: string, count: number}} count of references changed
 */
function rewriteHtml(html, fromPath, toPath) {
  const source = typeof html === "string" ? html : "";
  let count = 0;
  const content = source.replace(
    ATTRIBUTE,
    (match, lead, doubleQuoted, singleQuoted) => {
      const quote = doubleQuoted !== undefined ? '"' : "'";
      const value = doubleQuoted !== undefined ? doubleQuoted : singleQuoted;
      if (value.indexOf("files/") === -1 && value.indexOf("files%2F") === -1) {
        return match;
      }
      const result = rewriteValue(value, fromPath, toPath);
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
 * Rename references to fromPath in the string values of a metadata object
 * (page metadata, site metadata), in place.
 * @returns {number} references changed
 */
function rewriteMetadata(target, fromPath, toPath, depth = 0) {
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
      const result = rewriteValue(value, fromPath, toPath);
      if (result.count > 0) {
        target[key] = result.value;
        count += result.count;
      }
    } else if (value && typeof value === "object") {
      count += rewriteMetadata(value, fromPath, toPath, depth + 1);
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
