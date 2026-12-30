"use strict";

// POST /system/api/v1/site/import/:platform for a platform core does not import
// itself: an enabled import.platform plugin (haxtheweb/issues#3364). The
// platform is the plugin's id (importer-hugo), or its id without "importer-"
// (hugo). The plugin converts; this route hands it what the person gave (a
// URL or one uploaded file) and turns its answer into the same response the
// core importers give, so app-hax, the hax CLI and haxcms-mcp create the site
// the same way they do for any import.
//
// Invariants (kept the same in haxcms-php's siteImport.php):
// - only an active, non-hidden implementer the person could have picked runs;
//   a hidden helper (import-source) never answers this route;
// - the input kinds the plugin declares (implements.input, implements.uploads)
//   are the only ones it is given;
// - an uploaded file is read under the conversion upload cap, before the plugin
//   sees it;
// - a file the plugin returns as data is staged under the bulk-import root and
//   a file it returns as a URL is left for createSite, which fetches it through
//   safeFetch; either way createSite's build.files checks decide what is kept;
// - a site made from an uploaded file is named after the file; the plugin's own
//   title is returned as site.title for the person to use instead (the rule is
//   core's, so every file importer names a site the same way).

const fs = require("fs-extra");
const path = require("path");
const { HAXCMS } = require("../../../../lib/HAXCMS.js");
const pluginSystem = require("../../../../lib/plugins/pluginSystem.js");
const {
  getBulkImportStagingRoot,
  stageFileBuffer,
  stageArchiveEntries,
} = require("../../../../lib/stageRemoteFile.js");
const {
  getConversionUploadMaxBytes,
} = require("../../../../lib/uploadSecurity.js");

const CONTRACT = "import.platform";

function sendError(res, status, message, reason) {
  const data = { error: message, items: [], filename: null, files: {} };
  if (reason) {
    data.reason = reason;
  }
  return res.status(status).json({ status: status, data: data });
}

/**
 * The importer plugin a platform name picks, from the implementers a person
 * could choose (active, not hidden), or null.
 * @param {Array} implementers rows from contractImplementers
 * @param {string} platform
 */
function pickImporter(implementers, platform) {
  const name = String(platform || "")
    .toLowerCase()
    .trim();
  if (name === "") {
    return null;
  }
  return (
    implementers.find((row) => row.id === name) ||
    implementers.find((row) => row.id === `importer-${name}`) ||
    null
  );
}

/** The site name a file gives: its name without the extension. */
function nameFromUpload(fileName) {
  const base = path.basename(String(fileName || ""));
  const ext = path.extname(base);
  const name = (ext ? base.slice(0, -ext.length) : base).trim();
  return name === "" ? null : name;
}

/** The URL the person gave, under either name the import routes accept. */
function urlFrom(body) {
  if (!body || typeof body !== "object") {
    return "";
  }
  for (const key of ["url", "repoUrl"]) {
    if (typeof body[key] === "string" && body[key].trim() !== "") {
      return body[key].trim();
    }
  }
  return "";
}

// a kind of content as importers name them (quiz, assignment, pages, ...)
const KIND_NAME = /^[a-z][a-z0-9_-]{0,39}$/i;
const MAX_KINDS = 50;

/**
 * The kinds of content a request asks to bring over (`include`,
 * haxtheweb/issues#3585): a list, or names separated by commas, as a
 * multipart form sends them.
 * @param {Object} body
 * @returns {string[]|null|false} null when none is named (everything comes
 *   over), false when it is not a list of kind names
 */
function includeFrom(body) {
  const given = body && typeof body === "object" ? body.include : undefined;
  if (given === undefined || given === null || given === "") {
    return null;
  }
  const list = typeof given === "string" ? given.split(",") : given;
  if (!Array.isArray(list) || list.length > MAX_KINDS) {
    return false;
  }
  const kinds = [];
  for (const entry of list) {
    const kind = typeof entry === "string" ? entry.trim() : "";
    if (!KIND_NAME.test(kind)) {
      return false;
    }
    if (!kinds.includes(kind)) {
      kinds.push(kind);
    }
  }
  return kinds.length ? kinds : null;
}

/** The upload handles a request's input carries, forgotten once the plugin has answered. */
function forgetUploads(h, input) {
  for (const f of (input && Array.isArray(input.files) && input.files) || []) {
    if (
      f &&
      typeof f.upload === "string" &&
      typeof h.forgetUpload === "function"
    ) {
      h.forgetUpload(f.upload);
    }
  }
}

/**
 * build.files for createSite from the plugin's files: a URL stays a URL
 * (createSite fetches it through safeFetch), data is staged here, and an
 * entry of the uploaded archive is copied out of it into the staging root a
 * part at a time, under the archive's per-entry guards (haxtheweb/issues#3493).
 * @param {Array} list the plugin's files
 * @param {string|null} archivePath the saved upload, for { entry } files
 * @returns {Promise<{ files: Object, warnings: Array }>}
 */
async function filesFor(list, archivePath) {
  const files = {};
  const warnings = [];
  if (!Array.isArray(list)) {
    return { files, warnings };
  }
  const root = getBulkImportStagingRoot();
  let idx = 0;
  const wanted = [];
  for (const entry of list) {
    if (!entry || typeof entry.path !== "string" || entry.path === "") {
      continue;
    }
    const name = entry.path.replace(/^\/+/, "").replace(/^files\//, "");
    if (typeof entry.url === "string" && /^https?:\/\//i.test(entry.url)) {
      files[name] = entry.url;
    } else if (typeof entry.data === "string") {
      const staged = stageFileBuffer(
        Buffer.from(entry.data, "base64"),
        root,
        idx++,
        name,
      );
      if (staged) {
        files[name] = staged;
      } else {
        warnings.push({ file: name, reason: "File could not be staged" });
      }
    } else if (typeof entry.entry === "string" && entry.entry !== "") {
      if (archivePath) {
        wanted.push({ entry: entry.entry, inside: entry.inside, name });
      } else {
        warnings.push({
          file: name,
          reason:
            "File could not be copied from the upload: no uploaded archive to copy it from",
        });
      }
    }
  }
  const staged = wanted.length
    ? await stageArchiveEntries(archivePath, wanted, root)
    : [];
  staged.forEach((copied, i) => {
    if (copied.path) {
      files[wanted[i].name] = copied.path;
    } else {
      warnings.push({
        file: wanted[i].name,
        reason: `File could not be copied from the upload: ${copied.problem}`,
      });
    }
  });
  return { files, warnings };
}

/**
 * The importer plugin a request names and the input to give it:
 * { h, importer, input, siteName }. Resolves to false when no enabled importer
 * plugin answers to that name, so the caller can refuse the platform as it
 * always has; a refused input is answered here, and what comes back is then
 * the response (no `importer`), for the caller to stop at.
 */
async function importerRequest(req, res, platform) {
  if (
    process.env.HAXCMS_PLUGINS === "off" ||
    !(await pluginSystem.engineAvailable())
  ) {
    return false;
  }
  const h = await pluginSystem.systemHost({
    user: pluginSystem.userRecord(HAXCMS.getActiveUserName()),
  });
  const importer = pickImporter(h.contractImplementers(CONTRACT), platform);
  if (!importer) {
    return false;
  }
  const accepts = Array.isArray(importer.input) ? importer.input : ["url"];
  const upload =
    req && Array.isArray(req.files) && req.files.length > 0
      ? req.files[0]
      : null;
  const url = urlFrom(req && req.body);
  const include = includeFrom(req && req.body);
  if (include === false) {
    return sendError(
      res,
      400,
      "`include` must be a list of kinds of content",
      "INPUT",
    );
  }
  let input = null;
  let siteName = null;
  let uploadPath = null;
  if (upload) {
    if (!accepts.includes("upload")) {
      return sendError(
        res,
        400,
        `${importer.title} does not take an uploaded file`,
        "INPUT",
      );
    }
    const fileName = String(upload.originalname || upload.name || "");
    const ext = path.extname(fileName).toLowerCase();
    const uploads = Array.isArray(importer.uploads) ? importer.uploads : [];
    if (uploads.length && !uploads.includes(ext)) {
      return sendError(
        res,
        400,
        `${importer.title} takes ${uploads.join(", ")} files`,
        "INPUT",
      );
    }
    // Security (SEC-DOS): the conversion upload cap, on the file as saved
    const maxBytes = getConversionUploadMaxBytes(HAXCMS.config);
    let size;
    try {
      size = fs.statSync(upload.path).size;
    } catch {
      return sendError(res, 400, "Unable to read uploaded file");
    }
    if (size > maxBytes) {
      return sendError(
        res,
        400,
        `File exceeds the maximum upload size of ${Math.round(maxBytes / (1024 * 1024))} MB`,
        "UPLOAD_SIZE",
      );
    }
    // the plugin gets a handle to the saved file, never its bytes: ctx.archive
    // reads it in place and media comes back as entries for core to copy
    // (haxtheweb/issues#3493)
    uploadPath = upload.path;
    input = {
      files: [{ name: fileName, upload: h.registerUpload(upload.path), size }],
    };
    siteName = nameFromUpload(fileName);
  } else if (url !== "") {
    if (!accepts.includes("url")) {
      return sendError(
        res,
        400,
        `${importer.title} does not take a URL`,
        "INPUT",
      );
    }
    input = { url: url };
  } else {
    return sendError(
      res,
      400,
      accepts.includes("upload")
        ? "missing `url` param or uploaded file"
        : "missing `url` param",
      "INPUT",
    );
  }
  if (include) {
    input.include = include;
  }
  return { h, importer, input, siteName, uploadPath };
}

/**
 * Run an importer plugin for the platform. Resolves to false when no enabled
 * importer plugin answers to that name, so the caller can refuse the platform
 * as it always has.
 */
async function convertPluginToSite(req, res, platform) {
  const ask = await importerRequest(req, res, platform);
  if (ask === false || !ask || !ask.importer) {
    return ask === false ? false : ask;
  }
  const { h, importer, input, siteName, uploadPath } = ask;
  let answers;
  try {
    answers = await h.callContract(CONTRACT, "convert", input, {
      only: importer.id,
    });
  } catch {
    // Security (SEC-ROUTE): what went wrong inside the engine is not shown to the caller
    return sendError(res, 422, `${importer.title} could not import this`);
  } finally {
    forgetUploads(h, input);
  }
  const hit = (answers || []).find((a) => a && a.plugin === importer.id);
  const result = hit && hit.result ? hit.result : null;
  if (!result) {
    // the engine logged why (a thrown error is plugin health, not the person's to read)
    return sendError(res, 422, `${importer.title} could not import this`);
  }
  if (typeof result.error === "string" && result.error !== "") {
    return sendError(res, 422, result.error);
  }
  if (!Array.isArray(result.items) || result.items.length === 0) {
    return sendError(res, 422, `${importer.title} found no pages to import`);
  }
  const { files, warnings } = await filesFor(result.files, uploadPath);
  const title =
    typeof result.title === "string" && result.title.trim() !== ""
      ? result.title.trim()
      : null;
  const site =
    result.site && typeof result.site === "object" ? { ...result.site } : {};
  if (title && !site.title) {
    site.title = title;
  }
  const data = {
    items: result.items,
    filename: siteName || title || importer.title,
    files: files,
    site: site,
    importer: importer.id,
  };
  if (result.truncated === true) {
    data.truncated = true;
  }
  if (result.stats && typeof result.stats === "object") {
    data.stats = result.stats;
  }
  if (warnings.length) {
    data.warnings = warnings.map((w) => ({
      code: "file:not-staged",
      message: `${w.file}: ${w.reason}`,
    }));
  }
  return res.json({ status: 200, data: data });
}

/**
 * Count what an importer plugin would bring over, before importing
 * (import.platform inspect, haxtheweb/issues#3364). Takes the same request as
 * the import; nothing is staged and no file data comes back. An importer
 * without inspect answers { counted: false }, and the screen imports without
 * showing counts. Resolves to false when no enabled importer plugin answers to
 * that name.
 */
async function inspectPluginImport(req, res, platform) {
  const ask = await importerRequest(req, res, platform);
  if (ask === false || !ask || !ask.importer) {
    return ask === false ? false : ask;
  }
  const { h, importer, input, siteName } = ask;
  const base = { importer: importer.id, filename: siteName || null };
  let answers;
  try {
    answers = await h.callContract(CONTRACT, "inspect", input, {
      only: importer.id,
    });
  } catch {
    // Security (SEC-ROUTE): what went wrong inside the engine is not shown to the caller
    return sendError(res, 422, `${importer.title} could not read this`);
  } finally {
    forgetUploads(h, input);
  }
  const hit = (answers || []).find((a) => a && a.plugin === importer.id);
  // no answer: the importer has no inspect (optional), or it failed and the
  // engine logged why; either way the import itself still runs, uncounted
  const result = hit && hit.result ? hit.result : null;
  if (!result) {
    return res.json({ status: 200, data: { ...base, counted: false } });
  }
  if (typeof result.error === "string" && result.error !== "") {
    return sendError(res, 422, result.error);
  }
  const data = { ...base, counted: true, kinds: countsOf(result.kinds) };
  const selectable = selectableOf(result.selectable, data.kinds);
  if (selectable.length) {
    data.selectable = selectable;
  }
  if (typeof result.title === "string" && result.title.trim() !== "") {
    data.title = result.title.trim();
  }
  if (!data.filename) {
    data.filename = data.title || importer.title;
  }
  data.outline = outlineOf(result.outline, 0);
  if (Array.isArray(result.warnings)) {
    data.warnings = result.warnings
      .filter((w) => typeof w === "string" && w !== "")
      .slice(0, MAX_WARNINGS);
  }
  return res.json({ status: 200, data: data });
}

const MAX_WARNINGS = 100;
const MAX_OUTLINE_DEPTH = 6;

/** The counts a plugin gave: non-negative whole numbers by kind name. */
function countsOf(kinds) {
  const out = {};
  if (!kinds || typeof kinds !== "object" || Array.isArray(kinds)) {
    return out;
  }
  for (const [kind, n] of Object.entries(kinds)) {
    if (KIND_NAME.test(kind) && Number.isInteger(n) && n >= 0) {
      out[kind] = n;
    }
  }
  return out;
}

/** The kinds a person can leave out: those the plugin says it can, that it also counted. */
function selectableOf(list, counts) {
  if (!Array.isArray(list)) {
    return [];
  }
  return [...new Set(list)].filter(
    (kind) => typeof kind === "string" && Object.hasOwn(counts, kind),
  );
}

/** The outline a plugin gave, titles only, as text, no deeper than MAX_OUTLINE_DEPTH. */
function outlineOf(list, depth) {
  if (!Array.isArray(list) || depth >= MAX_OUTLINE_DEPTH) {
    return [];
  }
  const out = [];
  for (const node of list) {
    if (!node || typeof node.title !== "string") {
      continue;
    }
    const entry = { title: node.title };
    const children = outlineOf(node.children, depth + 1);
    if (children.length) {
      entry.children = children;
    }
    out.push(entry);
  }
  return out;
}

module.exports = {
  convertPluginToSite,
  inspectPluginImport,
  pickImporter,
  nameFromUpload,
};
