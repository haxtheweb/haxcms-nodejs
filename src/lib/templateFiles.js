"use strict";

// Templates carry the files they use (haxtheweb/issues#3499): copies of the
// site files a template's HTML names, kept beside it, so inserting it into
// another site brings them along. Spec:
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#templates-carry-the-files-they-use
// Kept identical in haxcms-php (TemplateFiles.php).
//
// Invariants:
// - a name is read only when every segment is a plain name (no "..", no
//   empty segment, no backslash, not absolute) and it resolves, links
//   followed, to a regular file inside the site's files/ folder; a link is
//   never read;
// - a template carries at most MAX_FILES files and MAX_BYTES together; when
//   refused nothing is copied and what it carried stays;
// - carried files are copied into a fresh folder and swapped in inside the
//   scope's write lock, together with metadata.files;
// - using a template never overwrites a site file: a different file already
//   there makes the copy go to the first free <name>-<n>.<ext>, and only
//   references to files that moved are rewritten.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MAX_FILES = 50;
const MAX_BYTES = 25 * 1024 * 1024;
const FREE_NAME_TRIES = 1000;

class TemplateFilesError extends Error {
  constructor(code, message, status) {
    super(message || code);
    this.name = "TemplateFilesError";
    this.code = code;
    this.status = status || 400;
  }
}

// a files/ path's part under files/, decoded, or null when it isn't a plain
// relative name
function relativeName(token) {
  let value = token.replace(/^\.\//, "");
  if (!value.startsWith("files/")) {
    return null;
  }
  value = value.slice("files/".length).split(/[?#]/)[0];
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  if (decoded === "" || decoded.includes("\\") || decoded.includes("\0")) {
    return null;
  }
  const segments = decoded.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return null;
  }
  return segments.join("/");
}

/**
 * The files/ names a template's HTML uses, in the order it names them: each
 * attribute value, whole or one srcset candidate.
 * @returns {Array<{token: string, rel: string}>} token as written (without
 *   query or hash), rel the decoded name under files/
 */
function referencedFiles(content) {
  const found = [];
  const seen = new Set();
  const html = typeof content === "string" ? content : "";
  // a quoted attribute value; the stored HTML is serialized, so values are
  // always quoted
  const attribute = /=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = attribute.exec(html)) !== null) {
    const value = match[1] !== undefined ? match[1] : match[2];
    const candidates = value.includes(",")
      ? value.split(",").map((part) => part.trim().split(/\s+/)[0])
      : [value.trim()];
    for (const candidate of candidates) {
      const token = candidate.split(/[?#]/)[0];
      const rel = relativeName(token);
      if (rel !== null && !seen.has(rel)) {
        seen.add(rel);
        found.push({ token, rel });
      }
    }
  }
  return found;
}

// the file a name points to inside a folder, or null: a regular file whose
// real path stays inside the folder, never a link
function fileInside(root, rel) {
  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return null;
  }
  const candidate = path.join(realRoot, ...rel.split("/"));
  let stat;
  try {
    stat = fs.lstatSync(candidate);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return null;
  }
  const real = fs.realpathSync(candidate);
  if (!real.startsWith(realRoot + path.sep)) {
    return null;
  }
  return { file: real, size: stat.size };
}

function sameBytes(a, b) {
  const one = fs.statSync(a);
  const two = fs.statSync(b);
  if (one.size !== two.size) {
    return false;
  }
  const hash = (file) =>
    crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  return hash(a) === hash(b);
}

// name-2.ext, name-3.ext ... for the nth try
function withSuffix(name, n) {
  const slash = name.lastIndexOf("/");
  const dot = name.lastIndexOf(".");
  return dot > slash + 1
    ? `${name.slice(0, dot)}-${n}${name.slice(dot)}`
    : `${name}-${n}`;
}

function siteFilesRoot(site) {
  return path.join(site.siteDirectory, "files");
}

/**
 * Copy the site files a template uses into its files folder and record them
 * (carryTemplateFiles).
 * @param {object} site the site the files are copied from
 * @param {JosIndexStorage} storage the template entity's storage
 * @param {string} scope
 * @param {string} id
 * @returns {Promise<Array>} metadata.files
 */
async function carry(site, storage, scope, id) {
  const record = storage.get(id, { scope });
  if (!record) {
    throw new TemplateFilesError("not-found", "template not found", 404);
  }
  const root = siteFilesRoot(site);
  const picked = [];
  let total = 0;
  for (const { rel } of referencedFiles(record.content)) {
    const found = fileInside(root, rel);
    if (!found) {
      continue;
    }
    picked.push({ rel, file: found.file, size: found.size });
    total += found.size;
  }
  if (picked.length > MAX_FILES) {
    throw new TemplateFilesError(
      "too-many-files",
      `a template carries at most ${MAX_FILES} files`,
    );
  }
  if (total > MAX_BYTES) {
    throw new TemplateFilesError(
      "files-too-large",
      `a template carries at most ${MAX_BYTES} bytes of files`,
      413,
    );
  }
  const folder = storage.filesPath(scope, id);
  const files = await storage.setCarriedFiles(scope, id, () => {
    const fresh = `${folder}.${crypto.randomUUID()}.tmp`;
    try {
      for (const item of picked) {
        const target = path.join(fresh, ...item.rel.split("/"));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(item.file, target);
      }
      fs.rmSync(folder, { recursive: true, force: true });
      if (picked.length > 0) {
        fs.renameSync(fresh, folder);
      }
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
    return picked.map((item) => ({
      path: `files/${item.rel}`,
      size: item.size,
    }));
  });
  if (files === null) {
    throw new TemplateFilesError("not-found", "template not found", 404);
  }
  return files;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A template's content for this site, with the files it carries put into the
 * site's files/ folder (useTemplate).
 * @returns {Promise<{content: string, files: Array}>}
 */
async function use(site, storage, scope, id) {
  const record = storage.get(id, { scope });
  if (!record) {
    throw new TemplateFilesError("not-found", "template not found", 404);
  }
  let content = typeof record.content === "string" ? record.content : "";
  const listed =
    record.metadata && Array.isArray(record.metadata.files)
      ? record.metadata.files
      : [];
  if (listed.length === 0) {
    return { content, files: [] };
  }
  const folder = storage.filesPath(scope, id);
  const root = siteFilesRoot(site);
  const tokens = new Map();
  referencedFiles(content).forEach(({ token, rel }) => {
    if (!tokens.has(rel)) {
      tokens.set(rel, []);
    }
    tokens.get(rel).push(token);
  });
  const moved = [];
  for (const item of listed) {
    const rel = relativeName(String(item && item.path ? item.path : ""));
    const carried = rel === null ? null : fileInside(folder, rel);
    if (!carried) {
      continue;
    }
    let to = rel;
    let suffix = 1;
    let copied = false;
    for (let n = 1; n <= FREE_NAME_TRIES; n++) {
      suffix = n;
      to = n === 1 ? rel : withSuffix(rel, n);
      const target = path.join(root, ...to.split("/"));
      if (!fs.existsSync(target)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(carried.file, target);
        copied = true;
        break;
      }
      const existing = fileInside(root, to);
      if (existing && sameBytes(existing.file, carried.file)) {
        break;
      }
      if (n === FREE_NAME_TRIES) {
        throw new TemplateFilesError(
          "no-free-name",
          `no free name for files/${rel}`,
          409,
        );
      }
    }
    moved.push({ from: `files/${rel}`, to: `files/${to}`, copied });
    if (to !== rel) {
      for (const token of tokens.get(rel) || []) {
        const next = withSuffix(token, suffix);
        content = content.replace(
          new RegExp(
            `(^|["'\\s,=])${escapeRegExp(token)}(?=["'\\s,?#]|$)`,
            "g",
          ),
          (_, before) => `${before}${next}`,
        );
      }
    }
  }
  return { content, files: moved };
}

module.exports = {
  carry,
  use,
  referencedFiles,
  TemplateFilesError,
  MAX_FILES,
  MAX_BYTES,
};
