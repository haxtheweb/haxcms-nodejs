const path = require("path");
const fs = require("fs-extra");
const mime = require("mime");
const sharp = require("sharp");
const { HAXCMS } = require("../../lib/HAXCMS.js");
const HAXCMSFile = require("../../lib/HAXCMSFile.js");
const {
  readMediaSettings,
  uploadLimits,
} = require("../../lib/mediaSettings.js");
const {
  platformAllows,
  featureDisabledResponse,
} = require("../../lib/platformFeatures.js");
const {
  getApiBasePath,
  getCsvQuery,
  getQueryValue,
  sortRecords,
  paginateRecords,
  projectRecord,
  projectCollection,
  resolveSiteForRequest,
  normalizePathForResponse,
  sendFormattedResponse,
  ensureRequestBodyObject,
  ensureRequestQueryObject,
  decodePathToken,
  normalizeOperationName,
  isSiteApiRequestAuthenticated,
} = require("./siteRouteUtils.js");
const { buildFilePublicUrl } = require("../../lib/siteFileUrl.js");
const { getDeterministicFileUuid } = require("../../lib/siteFileUuid.js");
const fileOpsRateLimiter = require("../../lib/fileOpsRateLimiter.js");
const FilesDataStore = require("../../lib/FilesDataStore.js");
const FileContentScanner = require("../../lib/FileContentScanner.js");
const fileReferenceRewrite = require("../../lib/fileReferenceRewrite.js");
const FileStorage = require("../../lib/FileStorage.js");
const EntityRegistry = require("../../lib/EntityRegistry.js");
const { convertPptxToDeck } = require("../../lib/pptxDeckHelper.js");

const IMAGE_SCALE_PRESETS = {
  xs: { width: 150, height: 150 },
  sm: { width: 480, height: 480 },
  md: { width: 800, height: 800 },
  lg: { width: 1200, height: 1200 },
  xl: { width: 1920, height: 1920 },
};
const DEFAULT_SCALE_PRESET = "md";
const DEFAULT_JPEG_QUALITY = 90;
const MIN_JPEG_QUALITY = 1;
const MAX_JPEG_QUALITY = 100;
const COMPRESS_QUALITY_BY_LEVEL = {
  light: 90,
  medium: 70,
  heavy: 50,
  maximum: 30,
};
const DEFAULT_COMPRESS_LEVEL = "medium";
const ALLOWED_RENAME_EXTENSIONS = [
  "jpg",
  "jpeg",
  "png",
  "gif",
  "webm",
  "webp",
  "mp4",
  "mp3",
  "mov",
  "csv",
  "ppt",
  "pptx",
  "xlsx",
  "doc",
  "xls",
  "docx",
  "pdf",
  "rtf",
  "txt",
  "vtt",
  "html",
  "md",
  "xml",
  "h5p",
  "kmz",
];

function getDateCreatedValue(entryStats) {
  if (!entryStats || typeof entryStats !== "object") {
    return 0;
  }
  let createdMs = 0;
  if (
    typeof entryStats.mtimeMs === "number" &&
    Number.isFinite(entryStats.mtimeMs) &&
    entryStats.mtimeMs > 0
  ) {
    createdMs = entryStats.mtimeMs;
  } else if (
    typeof entryStats.ctimeMs === "number" &&
    Number.isFinite(entryStats.ctimeMs) &&
    entryStats.ctimeMs > 0
  ) {
    createdMs = entryStats.ctimeMs;
  } else if (
    typeof entryStats.birthtimeMs === "number" &&
    Number.isFinite(entryStats.birthtimeMs) &&
    entryStats.birthtimeMs > 0
  ) {
    createdMs = entryStats.birthtimeMs;
  }
  if (createdMs <= 0) {
    return 0;
  }
  // E1: dateCreated in SECONDS (matches metadata.updated), not milliseconds
  return Math.floor(createdMs / 1000);
}

// eslint-disable-next-line no-unused-vars -- unused; kept until the owner confirms it is dead
function toFileRecord(site, file) {
  const apiPath = `files/${file.relativePath}`;
  const dateCreated = getDateCreatedValue(file.stats);
  const fileSize =
    file && file.stats && typeof file.stats.size === "number"
      ? file.stats.size
      : 0;
  const baseFileUrl = buildFilePublicUrl(site, apiPath);
  return {
    path: apiPath,
    fullUrl:
      baseFileUrl +
      (dateCreated
        ? (baseFileUrl.indexOf("?") === -1 ? "?t=" : "&t=") + dateCreated
        : ""),
    url: apiPath,
    mimetype: mime.getType(file.absolutePath) || "",
    name: path.basename(apiPath),
    uuid: getDeterministicFileUuid(site, apiPath, fileSize),
    size: fileSize,
    dateCreated: dateCreated,
  };
}

function applyFileFilters(records, req) {
  const filterType = String(getQueryValue(req, "filter.type", "") || "")
    .trim()
    .toLowerCase();
  const filterExtension = String(
    getQueryValue(req, "filter.extension", "") || "",
  )
    .trim()
    .replace(/^\./, "")
    .toLowerCase();
  const filterStartsWith = String(
    getQueryValue(req, "filter.startsWith", "") || "",
  )
    .trim()
    .toLowerCase();
  const filterNameContains = String(
    getQueryValue(req, "filter.nameContains", "") || "",
  )
    .trim()
    .toLowerCase();
  return records.filter((record) => {
    const mimetype = String(record.mimetype || "").toLowerCase();
    const name = String(record.name || "").toLowerCase();
    const recordPath = String(record.path || "").toLowerCase();
    if (filterType !== "" && mimetype.indexOf(filterType) !== 0) {
      return false;
    }
    if (filterExtension !== "" && !name.endsWith(`.${filterExtension}`)) {
      return false;
    }
    if (filterStartsWith !== "" && recordPath.indexOf(filterStartsWith) !== 0) {
      return false;
    }
    if (filterNameContains !== "" && name.indexOf(filterNameContains) === -1) {
      return false;
    }
    return true;
  });
}
function resolveUploadedFile(req) {
  if (req && req.file && req.file.path) {
    return req.file;
  }
  if (req && Array.isArray(req.files) && req.files.length > 0) {
    const preferredFields = ["file-upload", "upload", "file", "files[]"];
    for (let i = 0; i < preferredFields.length; i++) {
      const matched = req.files.find(
        (item) => item && item.path && item.fieldname === preferredFields[i],
      );
      if (matched) {
        return matched;
      }
    }
    for (let i = 0; i < req.files.length; i++) {
      const item = req.files[i];
      if (item && item.path) {
        return item;
      }
    }
  }
  return null;
}

function createStatusError(message, status) {
  const statusError = new Error(message);
  statusError.status = status;
  return statusError;
}

// Security (SEC-ROUTE): only surface exception messages that
// come from intentional createStatusError validation errors (which carry a
// .status). Unexpected internal exceptions (sharp, fs-extra, library
// internals) have no .status and their .message may disclose internal
// paths/structure, so they get the generic fallback. Used by every file
// mutation/detail catch block so clients never receive raw internals.
// (Shared implementation in lib/clientErrorMessage.js.)
const {
  resolveClientFacingErrorMessage,
} = require("../../lib/clientErrorMessage.js");

// Security (SEC-RATELIMIT): count-window rate limit for authenticated file-mutation
// ops, keyed by the validated auth context's userName:siteName (set by
// validateSiteApiRouteAccess before dispatch). Returns true when the request
// may proceed; returns false after sending a 429 + Retry-So the handler can
// short-circuit. Mirrors the PHP HAXCMS::checkFileOpsRateLimit behavior.
function checkFileOpsRateLimit(req, res) {
  const settings = HAXCMS.getFileOpsRateLimitSettings();
  if (!settings.enabled) {
    return true;
  }
  const auth = req && req.haxcmsSiteApiAuth;
  if (!auth || auth.authenticated !== true) {
    return true;
  }
  const now = Date.now();
  const key = fileOpsRateLimiter.getRateKey(auth.userName, auth.siteName);
  const entry = fileOpsRateLimiter.getTrackerEntry(key, now, settings);
  if (fileOpsRateLimiter.isBlocked(entry, now)) {
    const retryAfter = fileOpsRateLimiter.getRetryAfterSeconds(entry, now);
    if (retryAfter > 0) {
      res.set("Retry-After", String(retryAfter));
    }
    res.status(429).json({
      status: 429,
      data: {
        message: fileOpsRateLimiter.buildRateLimitMessage(settings, retryAfter),
      },
    });
    return false;
  }
  const blockedNow = fileOpsRateLimiter.registerAttempt(entry, now, settings);
  if (blockedNow) {
    const retryAfter = fileOpsRateLimiter.getRetryAfterSeconds(entry, now);
    if (retryAfter > 0) {
      res.set("Retry-After", String(retryAfter));
    }
    res.status(429).json({
      status: 429,
      data: {
        message: fileOpsRateLimiter.buildRateLimitMessage(settings, retryAfter),
      },
    });
    return false;
  }
  return true;
}

function normalizeJpegQualityValue(value) {
  const numericValue = parseInt(value, 10);
  if (Number.isNaN(numericValue)) {
    return null;
  }
  if (numericValue < MIN_JPEG_QUALITY) {
    return MIN_JPEG_QUALITY;
  }
  if (numericValue > MAX_JPEG_QUALITY) {
    return MAX_JPEG_QUALITY;
  }
  return numericValue;
}

function resolveJpegQualityFromSettings(mediaSettings = {}) {
  let configuredQuality = null;
  if (
    mediaSettings &&
    typeof mediaSettings === "object" &&
    !Array.isArray(mediaSettings)
  ) {
    configuredQuality = normalizeJpegQualityValue(mediaSettings.jpegQuality);
  }
  if (configuredQuality !== null) {
    return configuredQuality;
  }
  return DEFAULT_JPEG_QUALITY;
}

function isPathInsideDirectory(basePath, candidatePath) {
  if (!basePath || !candidatePath) {
    return false;
  }
  if (basePath === candidatePath) {
    return true;
  }
  return candidatePath.indexOf(basePath + path.sep) === 0;
}

function resolveSiteFilesRootPath(site) {
  let siteRootPath = "";
  try {
    siteRootPath = fs.realpathSync(path.resolve(site.siteDirectory));
  } catch {
    throw createStatusError("Unable to resolve site path", 500);
  }
  const filesRootCandidate = path.join(siteRootPath, "files");
  if (!fs.pathExistsSync(filesRootCandidate)) {
    throw createStatusError("Files directory was not found", 404);
  }
  const filesRootStats = fs.lstatSync(filesRootCandidate);
  if (filesRootStats.isSymbolicLink() || !filesRootStats.isDirectory()) {
    throw createStatusError("Files directory was not found", 404);
  }
  let filesRootPath = "";
  try {
    filesRootPath = fs.realpathSync(filesRootCandidate);
  } catch {
    throw createStatusError("Files directory was not found", 404);
  }
  if (!isPathInsideDirectory(siteRootPath, filesRootPath)) {
    throw createStatusError(
      "Files directory is outside of allowed site path",
      403,
    );
  }
  return {
    siteRootPath,
    filesRootPath,
  };
}

function normalizeRequestedFilePath(inputPath = "") {
  let normalizedPath = decodePathToken(inputPath);
  if (
    normalizedPath === "" ||
    normalizedPath.indexOf("\0") !== -1 ||
    normalizedPath.indexOf("..") !== -1
  ) {
    return "";
  }
  if (normalizedPath.indexOf("files/") !== 0) {
    return "";
  }
  return normalizedPath;
}

function resolveSiteFilePath(site, requestedPath) {
  const normalizedPath = normalizeRequestedFilePath(requestedPath);
  if (normalizedPath === "") {
    throw createStatusError("Invalid file path", 400);
  }
  const siteRoots = resolveSiteFilesRootPath(site);
  const resolvedPath = path.resolve(siteRoots.siteRootPath, normalizedPath);
  if (!isPathInsideDirectory(siteRoots.filesRootPath, resolvedPath)) {
    throw createStatusError(
      "File path is outside of allowed files directory",
      403,
    );
  }
  return {
    normalizedPath,
    resolvedPath,
    filesRootPath: siteRoots.filesRootPath,
  };
}

function sanitizeFileRenameBaseName(inputValue = "") {
  let value = String(inputValue || "").trim();
  if (value === "") {
    return "";
  }
  try {
    value = decodeURIComponent(value);
  } catch {
    // intentionally ignored
  }
  value = value
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  return value;
}

function getAllowedExtension(extensionValue = "") {
  const normalizedExtension = String(extensionValue || "")
    .trim()
    .toLowerCase()
    .replace(/^\.+/, "");
  if (
    normalizedExtension === "" ||
    !/^[a-z0-9]+$/.test(normalizedExtension) ||
    !ALLOWED_RENAME_EXTENSIONS.includes(normalizedExtension)
  ) {
    return "";
  }
  return normalizedExtension;
}

function parseRenameRequestName(requestedName, sourceExtension) {
  let normalizedInput = String(requestedName || "").trim();
  if (normalizedInput === "") {
    throw createStatusError("New file name is required", 400);
  }
  try {
    normalizedInput = decodeURIComponent(normalizedInput);
  } catch {
    // intentionally ignored
  }
  const segments = normalizedInput.split(".");
  if (segments.length > 2) {
    throw createStatusError("File name can only include one extension", 400);
  }
  let baseInput = normalizedInput;
  let extensionInput = "";
  if (segments.length === 2) {
    baseInput = segments[0];
    extensionInput = segments[1];
  }
  const safeBaseName = sanitizeFileRenameBaseName(baseInput);
  if (safeBaseName === "") {
    throw createStatusError(
      "New file name must include at least one alphanumeric character",
      400,
    );
  }
  if (extensionInput !== "") {
    const allowedInputExtension = getAllowedExtension(extensionInput);
    if (allowedInputExtension === "") {
      throw createStatusError("Requested extension is not allowed", 400);
    }
    if (allowedInputExtension !== sourceExtension) {
      throw createStatusError(
        "Extension cannot be changed during rename and must remain ." +
          sourceExtension,
        400,
      );
    }
  }
  return safeBaseName;
}

function getDuplicateFileInfo(fileInfo) {
  const sourceFileName = path.basename(fileInfo.normalizedPath);
  const sourceExtension = path.extname(sourceFileName);
  const sourceBaseName = path.basename(sourceFileName, sourceExtension);
  const sourceDirectory = path.dirname(fileInfo.normalizedPath);
  let attempt = 0;
  let outputFileName = "";
  let outputPath = "";
  let normalizedOutputPath = "";
  do {
    attempt++;
    const suffix = attempt === 1 ? "-copy" : "-copy-" + attempt;
    outputFileName = sourceBaseName + suffix + sourceExtension;
    outputPath = path.resolve(
      path.dirname(fileInfo.resolvedPath),
      outputFileName,
    );
    normalizedOutputPath = normalizePathForResponse(
      path.join(sourceDirectory, outputFileName),
    ).replace(/^\/+/, "");
  } while (fs.pathExistsSync(outputPath) && attempt < 1000);
  if (fs.pathExistsSync(outputPath)) {
    throw createStatusError(
      "Unable to generate a unique duplicate file name",
      400,
    );
  }
  if (!isPathInsideDirectory(fileInfo.filesRootPath, outputPath)) {
    throw createStatusError(
      "Duplicated file path is outside of allowed files directory",
      403,
    );
  }
  return {
    outputPath,
    normalizedOutputPath,
  };
}

/**
 * Pick a collision-safe .jpg output path for convert-jpg.
 * Same-directory basename.jpg when free; otherwise basename_1.jpg, etc.
 * Already-jpg sources re-encode in place.
 */
function getUniqueJpgOutputPaths(fileInfo) {
  const sourceExtension = path.extname(fileInfo.normalizedPath).toLowerCase();
  const sourceBasename = path.basename(
    fileInfo.normalizedPath,
    path.extname(fileInfo.normalizedPath),
  );
  const sourceDir = path.dirname(fileInfo.normalizedPath);
  const absoluteDir = path.dirname(fileInfo.resolvedPath);
  // jpeg/jpg source: in-place re-encode (same path the caller already owns)
  if (sourceExtension === ".jpg" || sourceExtension === ".jpeg") {
    return {
      outputRelativePath: fileInfo.normalizedPath,
      outputAbsolutePath: fileInfo.resolvedPath,
    };
  }
  let counter = 0;
  let outputFileName = sourceBasename + ".jpg";
  let outputAbsolutePath = path.join(absoluteDir, outputFileName);
  while (
    fs.pathExistsSync(outputAbsolutePath) &&
    path.resolve(outputAbsolutePath) !== path.resolve(fileInfo.resolvedPath) &&
    counter < 1000
  ) {
    counter++;
    outputFileName = sourceBasename + "_" + counter + ".jpg";
    outputAbsolutePath = path.join(absoluteDir, outputFileName);
  }
  if (
    fs.pathExistsSync(outputAbsolutePath) &&
    path.resolve(outputAbsolutePath) !== path.resolve(fileInfo.resolvedPath)
  ) {
    throw createStatusError(
      "Unable to generate a unique JPG output file name",
      400,
    );
  }
  const outputRelativePath = normalizePathForResponse(
    path.join(sourceDir, outputFileName),
  ).replace(/^\/+/, "");
  return {
    outputRelativePath: outputRelativePath,
    outputAbsolutePath: outputAbsolutePath,
  };
}

function getRenamedFileInfo(fileInfo, requestedName) {
  const sourceFileName = path.basename(fileInfo.normalizedPath);
  const sourceRawExtension = path.extname(sourceFileName);
  const sourceExtension = getAllowedExtension(sourceRawExtension);
  if (sourceExtension === "") {
    throw createStatusError(
      "Current file extension is not allowed for rename",
      400,
    );
  }
  const sourceDirectory = path.dirname(fileInfo.normalizedPath);
  const safeBaseName = parseRenameRequestName(requestedName, sourceExtension);
  const outputFileName = safeBaseName + "." + sourceExtension;
  const outputPath = path.resolve(
    path.dirname(fileInfo.resolvedPath),
    outputFileName,
  );
  if (!isPathInsideDirectory(fileInfo.filesRootPath, outputPath)) {
    throw createStatusError(
      "Renamed file path is outside of allowed files directory",
      403,
    );
  }
  const normalizedOutputPath = normalizePathForResponse(
    path.join(sourceDirectory, outputFileName),
  ).replace(/^\/+/, "");
  if (normalizedOutputPath === fileInfo.normalizedPath) {
    throw createStatusError(
      "New file name must be different from current name",
      400,
    );
  }
  if (fs.pathExistsSync(outputPath)) {
    throw createStatusError("A file with this name already exists", 400);
  }
  return {
    outputPath,
    normalizedOutputPath,
  };
}

function ensureExistingRegularFile(filePath, filesRootPath) {
  if (!fs.pathExistsSync(filePath)) {
    throw createStatusError("Requested file was not found", 404);
  }
  const stats = fs.lstatSync(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw createStatusError("Requested file path is not a valid file", 404);
  }
  let realFilePath = "";
  try {
    realFilePath = fs.realpathSync(filePath);
  } catch {
    throw createStatusError("Requested file was not found", 404);
  }
  if (!isPathInsideDirectory(filesRootPath, realFilePath)) {
    throw createStatusError(
      "File path is outside of allowed files directory",
      403,
    );
  }
  return realFilePath;
}

function buildFileRecord(site, absolutePath, siteRelativePath = null) {
  const normalizedRelativePath = siteRelativePath
    ? normalizePathForResponse(siteRelativePath)
    : normalizePathForResponse(path.relative(site.siteDirectory, absolutePath));
  const safeRelativePath = normalizedRelativePath.replace(/^\/+/, "");
  const stats = fs.statSync(absolutePath);
  const dateCreated = getDateCreatedValue(stats);
  const baseFileUrl = buildFilePublicUrl(site, safeRelativePath);
  return {
    path: safeRelativePath,
    url: safeRelativePath,
    fullUrl:
      baseFileUrl +
      (dateCreated
        ? (baseFileUrl.indexOf("?") === -1 ? "?t=" : "&t=") + dateCreated
        : ""),
    mimetype: mime.getType(absolutePath) || "",
    name: path.basename(safeRelativePath),
    uuid: getDeterministicFileUuid(site, safeRelativePath, stats.size || 0),
    size: stats.size || 0,
    dateCreated: dateCreated,
  };
}

function getSafeOutputBasename(relativePath) {
  let safeName = path
    .basename(relativePath, path.extname(relativePath))
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^\.+/, "")
    .replace(/\.+$/, "");
  if (safeName === "") {
    safeName = "image";
  }
  return safeName;
}

// eslint-disable-next-line no-unused-vars -- unused; kept until the owner confirms it is dead
function getImgOpsOutputPath(filesRootPath, sourceRelativePath, width, height) {
  const outputDirectory = path.resolve(filesRootPath, "imgops");
  if (fs.pathExistsSync(outputDirectory)) {
    const outputDirectoryStats = fs.lstatSync(outputDirectory);
    if (
      outputDirectoryStats.isSymbolicLink() ||
      !outputDirectoryStats.isDirectory()
    ) {
      throw createStatusError("Output path is not writable", 400);
    }
  } else {
    try {
      fs.ensureDirSync(outputDirectory);
    } catch {
      throw createStatusError(
        "Unable to prepare image operations directory",
        500,
      );
    }
  }
  let resolvedOutputDirectory = "";
  try {
    resolvedOutputDirectory = fs.realpathSync(outputDirectory);
  } catch {
    throw createStatusError(
      "Unable to prepare image operations directory",
      500,
    );
  }
  if (!isPathInsideDirectory(filesRootPath, resolvedOutputDirectory)) {
    throw createStatusError("Invalid output file path", 403);
  }
  const outputFileName =
    getSafeOutputBasename(sourceRelativePath) +
    "-" +
    String(width) +
    "x" +
    String(height) +
    ".jpg";
  const resolvedOutputPath = path.resolve(
    resolvedOutputDirectory,
    outputFileName,
  );
  if (!isPathInsideDirectory(filesRootPath, resolvedOutputPath)) {
    throw createStatusError("Invalid output file path", 403);
  }
  if (fs.pathExistsSync(resolvedOutputPath)) {
    const outputStats = fs.lstatSync(resolvedOutputPath);
    if (outputStats.isSymbolicLink() || !outputStats.isFile()) {
      throw createStatusError("Output path is not writable", 400);
    }
  }
  return {
    outputPath: resolvedOutputPath,
    relativePath: "files/imgops/" + outputFileName,
  };
}

function getScalePreset(sizeKey) {
  const requestedKey = typeof sizeKey === "string" ? sizeKey.toLowerCase() : "";
  if (requestedKey && IMAGE_SCALE_PRESETS[requestedKey]) {
    return {
      key: requestedKey,
      preset: IMAGE_SCALE_PRESETS[requestedKey],
    };
  }
  return {
    key: DEFAULT_SCALE_PRESET,
    preset: IMAGE_SCALE_PRESETS[DEFAULT_SCALE_PRESET],
  };
}

function getCompressLevel(levelKey) {
  const requestedKey =
    typeof levelKey === "string" ? levelKey.toLowerCase() : "";
  if (requestedKey && COMPRESS_QUALITY_BY_LEVEL[requestedKey]) {
    return {
      key: requestedKey,
      quality: COMPRESS_QUALITY_BY_LEVEL[requestedKey],
    };
  }
  return {
    key: DEFAULT_COMPRESS_LEVEL,
    quality: COMPRESS_QUALITY_BY_LEVEL[DEFAULT_COMPRESS_LEVEL],
  };
}

function getTemporaryImagePath(sourcePath, operationLabel = "tmp") {
  const sourceDirectory = path.dirname(sourcePath);
  const sourceExtension = path.extname(sourcePath);
  const sourceBaseName = path.basename(sourcePath, sourceExtension);
  return path.join(
    sourceDirectory,
    sourceBaseName + "-" + operationLabel + "-" + Date.now() + sourceExtension,
  );
}

async function convertImageToJpg(
  sourcePath,
  outputPath,
  transformMode = "none",
  jpegQuality = DEFAULT_JPEG_QUALITY,
) {
  const metadata = await sharp(sourcePath, { failOn: "none" }).metadata();
  if (
    !metadata ||
    !metadata.format ||
    String(metadata.format).indexOf("svg") === 0
  ) {
    throw createStatusError("Only raster images can be converted to JPG", 400);
  }
  let pipeline = sharp(sourcePath).rotate();
  if (transformMode === "black-and-white") {
    pipeline = pipeline.grayscale();
  } else if (transformMode === "sepia") {
    pipeline = pipeline
      .grayscale()
      .linear(1.08, 0)
      .recomb([
        [0.393, 0.769, 0.189],
        [0.349, 0.686, 0.168],
        [0.272, 0.534, 0.131],
      ]);
  }
  const normalizedQuality = normalizeJpegQualityValue(jpegQuality);
  const outputQuality =
    normalizedQuality !== null ? normalizedQuality : DEFAULT_JPEG_QUALITY;
  await pipeline
    .jpeg({ quality: outputQuality, mozjpeg: true })
    .toFile(outputPath);
}

// eslint-disable-next-line no-unused-vars -- unused; kept until the owner confirms it is dead
async function scaleImageToPreset(
  sourcePath,
  outputPath,
  width,
  height,
  jpegQuality = DEFAULT_JPEG_QUALITY,
) {
  const metadata = await sharp(sourcePath, { failOn: "none" }).metadata();
  if (
    !metadata ||
    !metadata.format ||
    String(metadata.format).indexOf("svg") === 0
  ) {
    throw createStatusError("Only raster images can be scaled", 400);
  }
  const normalizedQuality = normalizeJpegQualityValue(jpegQuality);
  const outputQuality =
    normalizedQuality !== null ? normalizedQuality : DEFAULT_JPEG_QUALITY;
  await sharp(sourcePath)
    .rotate()
    .resize({
      width: width,
      height: height,
      fit: "inside",
      withoutEnlargement: true,
    })
    .jpeg({ quality: outputQuality, mozjpeg: true })
    .toFile(outputPath);
}

async function scaleImageInPlace(
  sourcePath,
  targetWidth,
  targetHeight,
  jpegQuality = DEFAULT_JPEG_QUALITY,
) {
  let metadata = null;
  try {
    metadata = await sharp(sourcePath, { failOn: "none" }).metadata();
  } catch {
    throw createStatusError("Only raster images can be scaled", 400);
  }
  if (
    !metadata ||
    !metadata.format ||
    String(metadata.format).indexOf("svg") === 0
  ) {
    throw createStatusError("Only raster images can be scaled", 400);
  }
  if (["jpeg", "png", "webp", "gif"].indexOf(String(metadata.format)) === -1) {
    throw createStatusError(
      "Image format does not support in-place scaling",
      400,
    );
  }
  // scaling never enlarges: an image that already fits inside the size is
  // left as it is (not re-encoded) and reported as skipped
  if (
    Number(metadata.width) > 0 &&
    Number(metadata.height) > 0 &&
    Number(metadata.width) <= targetWidth &&
    Number(metadata.height) <= targetHeight
  ) {
    return { scaled: false };
  }
  const normalizedQuality = normalizeJpegQualityValue(jpegQuality);
  const outputQuality =
    normalizedQuality !== null ? normalizedQuality : DEFAULT_JPEG_QUALITY;
  const temporaryPath = getTemporaryImagePath(sourcePath, "scale");
  try {
    let pipeline = sharp(sourcePath).rotate().resize({
      width: targetWidth,
      height: targetHeight,
      fit: "inside",
      withoutEnlargement: true,
    });
    const format = String(metadata.format);
    if (format === "jpeg") {
      pipeline = pipeline.jpeg({ quality: outputQuality, mozjpeg: true });
    } else if (format === "png") {
      pipeline = pipeline.png();
    } else if (format === "webp") {
      pipeline = pipeline.webp({ quality: outputQuality });
    } else if (format === "gif") {
      pipeline = pipeline.gif();
    } else {
      throw createStatusError(
        "Image format does not support in-place scaling",
        400,
      );
    }
    const buffer = await pipeline.toBuffer();
    await fs.writeFile(temporaryPath, buffer);
    fs.moveSync(temporaryPath, sourcePath, { overwrite: true });
    try {
      const now = new Date();
      fs.utimesSync(sourcePath, now, now);
    } catch {
      // intentionally ignored
    }
    return { scaled: true };
  } catch (e) {
    if (fs.pathExistsSync(temporaryPath)) {
      fs.removeSync(temporaryPath);
    }
    throw createStatusError(
      // Security (SEC-ROUTE): don't promote raw sharp/fs messages to status errors
      resolveClientFacingErrorMessage(e, "Unable to scale image"),
      e && e.status ? e.status : 500,
    );
  }
}

async function compressImageInPlace(
  sourcePath,
  jpegQuality = DEFAULT_JPEG_QUALITY,
) {
  let metadata = null;
  try {
    metadata = await sharp(sourcePath, { failOn: "none" }).metadata();
  } catch {
    throw createStatusError("Only raster images can be compressed", 400);
  }
  if (
    !metadata ||
    !metadata.format ||
    String(metadata.format).indexOf("svg") === 0
  ) {
    throw createStatusError("Only raster images can be compressed", 400);
  }
  const normalizedQuality = normalizeJpegQualityValue(jpegQuality);
  const outputQuality =
    normalizedQuality !== null ? normalizedQuality : DEFAULT_JPEG_QUALITY;
  const temporaryPath = getTemporaryImagePath(sourcePath, "compress");
  try {
    let pipeline = sharp(sourcePath).rotate();
    const format = String(metadata.format);
    if (format === "jpeg") {
      pipeline = pipeline.jpeg({ quality: outputQuality, mozjpeg: true });
    } else if (format === "png") {
      pipeline = pipeline.png({ quality: outputQuality });
    } else if (format === "webp") {
      pipeline = pipeline.webp({ quality: outputQuality });
    } else if (format === "gif") {
      pipeline = pipeline.gif();
    } else {
      throw createStatusError(
        "Image format does not support in-place compression",
        400,
      );
    }
    const buffer = await pipeline.toBuffer();
    await fs.writeFile(temporaryPath, buffer);
    fs.moveSync(temporaryPath, sourcePath, { overwrite: true });
    try {
      const now = new Date();
      fs.utimesSync(sourcePath, now, now);
    } catch {
      // intentionally ignored
    }
  } catch (e) {
    if (fs.pathExistsSync(temporaryPath)) {
      fs.removeSync(temporaryPath);
    }
    throw createStatusError(
      // Security (SEC-ROUTE): don't promote raw sharp/fs messages to status errors
      resolveClientFacingErrorMessage(e, "Unable to compress image"),
      e && e.status ? e.status : 500,
    );
  }
}

async function transformImageInPlace(
  sourcePath,
  transformMode = "none",
  jpegQuality = DEFAULT_JPEG_QUALITY,
) {
  let metadata = null;
  try {
    metadata = await sharp(sourcePath, { failOn: "none" }).metadata();
  } catch {
    throw createStatusError("Only raster images can be transformed", 400);
  }
  if (
    !metadata ||
    !metadata.format ||
    String(metadata.format).indexOf("svg") === 0
  ) {
    throw createStatusError("Only raster images can be transformed", 400);
  }
  const normalizedQuality = normalizeJpegQualityValue(jpegQuality);
  const outputQuality =
    normalizedQuality !== null ? normalizedQuality : DEFAULT_JPEG_QUALITY;
  const temporaryPath = getTemporaryImagePath(sourcePath, "transform");
  try {
    let pipeline = sharp(sourcePath).rotate();
    if (transformMode === "black-and-white") {
      pipeline = pipeline.grayscale();
    } else if (transformMode === "sepia") {
      pipeline = pipeline
        .grayscale()
        .linear(1.08, 0)
        .recomb([
          [0.393, 0.769, 0.189],
          [0.349, 0.686, 0.168],
          [0.272, 0.534, 0.131],
        ]);
    } else {
      throw createStatusError(
        "Unsupported in-place transform: " + transformMode,
        400,
      );
    }
    const format = String(metadata.format);
    if (format === "jpeg") {
      pipeline = pipeline.jpeg({ quality: outputQuality, mozjpeg: true });
    } else if (format === "png") {
      pipeline = pipeline.png({ quality: outputQuality });
    } else if (format === "webp") {
      pipeline = pipeline.webp({ quality: outputQuality });
    } else if (format === "gif") {
      pipeline = pipeline.gif();
    } else {
      throw createStatusError(
        "Image format does not support in-place transform",
        400,
      );
    }
    const buffer = await pipeline.toBuffer();
    await fs.writeFile(temporaryPath, buffer);
    fs.moveSync(temporaryPath, sourcePath, { overwrite: true });
    try {
      const now = new Date();
      fs.utimesSync(sourcePath, now, now);
    } catch {
      // intentionally ignored
    }
  } catch (e) {
    if (fs.pathExistsSync(temporaryPath)) {
      fs.removeSync(temporaryPath);
    }
    throw createStatusError(
      // Security (SEC-ROUTE): don't promote raw sharp/fs messages to status errors
      resolveClientFacingErrorMessage(e, "Unable to transform image"),
      e && e.status ? e.status : 500,
    );
  }
}

// Formats replaceFileContent accepts, both for the file being replaced and
// for the upload (what a browser canvas encodes). Animated and vector formats
// (gif, svg) are left out: a canvas can not round-trip them, so replacing
// would drop frames or vectors. Mirrors haxcms-php.
const REPLACEABLE_IMAGE_FORMATS = ["jpeg", "png", "webp"];

/**
 * Replace a raster image's pixels with an uploaded image (the browser-made
 * crop from haxtheweb/issues#1149), keeping the file's path, name and format.
 * Security (SEC-UPLOAD): the upload is never written to files/ as sent. It is
 * decoded and re-encoded into the existing file's own format, so the bytes on
 * disk always match the file's extension whatever the client claimed.
 */
async function replaceImageContentInPlace(
  sourcePath,
  uploadPath,
  jpegQuality = DEFAULT_JPEG_QUALITY,
) {
  let sourceMetadata = null;
  try {
    sourceMetadata = await sharp(sourcePath, { failOn: "none" }).metadata();
  } catch {
    sourceMetadata = null;
  }
  const sourceFormat =
    sourceMetadata && sourceMetadata.format
      ? String(sourceMetadata.format)
      : "";
  if (!REPLACEABLE_IMAGE_FORMATS.includes(sourceFormat)) {
    throw createStatusError(
      "Only JPG, PNG and WebP images can be replaced",
      400,
    );
  }
  let uploadMetadata = null;
  try {
    uploadMetadata = await sharp(uploadPath, { failOn: "none" }).metadata();
  } catch {
    uploadMetadata = null;
  }
  // the same formats a browser canvas encodes; one still frame only
  if (
    !uploadMetadata ||
    !REPLACEABLE_IMAGE_FORMATS.includes(String(uploadMetadata.format || "")) ||
    !uploadMetadata.width ||
    !uploadMetadata.height ||
    (uploadMetadata.pages && uploadMetadata.pages > 1)
  ) {
    throw createStatusError(
      "The uploaded file must be a JPG, PNG or WebP image",
      400,
    );
  }
  const normalizedQuality = normalizeJpegQualityValue(jpegQuality);
  const outputQuality =
    normalizedQuality !== null ? normalizedQuality : DEFAULT_JPEG_QUALITY;
  let pipeline = sharp(uploadPath).rotate();
  if (sourceFormat === "jpeg") {
    pipeline = pipeline.jpeg({ quality: outputQuality, mozjpeg: true });
  } else if (sourceFormat === "png") {
    pipeline = pipeline.png();
  } else {
    pipeline = pipeline.webp({ quality: outputQuality });
  }
  const temporaryPath = getTemporaryImagePath(sourcePath, "replace");
  try {
    await pipeline.toFile(temporaryPath);
    fs.moveSync(temporaryPath, sourcePath, { overwrite: true });
    try {
      const now = new Date();
      fs.utimesSync(sourcePath, now, now);
    } catch {
      // intentionally ignored
    }
  } catch (e) {
    if (fs.pathExistsSync(temporaryPath)) {
      fs.removeSync(temporaryPath);
    }
    throw createStatusError(
      // Security (SEC-ROUTE): don't promote raw sharp/fs messages to status errors
      resolveClientFacingErrorMessage(e, "Unable to replace image"),
      e && e.status ? e.status : 500,
    );
  }
}

async function rotateImageInPlace(sourcePath, rotation = 90) {
  let metadata = null;
  try {
    metadata = await sharp(sourcePath, { failOn: "none" }).metadata();
  } catch {
    throw createStatusError("Only raster images can be rotated", 400);
  }
  if (
    !metadata ||
    !metadata.format ||
    String(metadata.format).indexOf("svg") === 0
  ) {
    throw createStatusError("Only raster images can be rotated", 400);
  }
  const normalizedRotation = parseInt(rotation, 10);
  const rotationValue = Number.isNaN(normalizedRotation)
    ? 90
    : normalizedRotation;
  const temporaryPath = getTemporaryImagePath(sourcePath, "rotate");
  try {
    const rotatedBuffer = await sharp(sourcePath)
      .rotate(rotationValue)
      .toBuffer();
    await fs.writeFile(temporaryPath, rotatedBuffer);
    fs.moveSync(temporaryPath, sourcePath, { overwrite: true });
    try {
      const now = new Date();
      fs.utimesSync(sourcePath, now, now);
    } catch {
      // intentionally ignored
    }
  } catch (e) {
    if (fs.pathExistsSync(temporaryPath)) {
      fs.removeSync(temporaryPath);
    }
    throw createStatusError(
      // Security (SEC-ROUTE): don't promote raw sharp/fs messages to status errors
      resolveClientFacingErrorMessage(e, "Unable to rotate image"),
      e && e.status ? e.status : 500,
    );
  }
}

function resolveRequestedFilePath(req, site) {
  const params =
    req && req.params && typeof req.params === "object" ? req.params : {};
  const decodedPath = decodePathToken(params.fileUuid || "");
  if (!decodedPath || !site || !site.siteDirectory) {
    return "";
  }
  const normalizedUuid = String(decodedPath).trim().toLowerCase();
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      normalizedUuid,
    )
  ) {
    throw createStatusError(
      "File uuid is required and must be a valid UUID",
      400,
    );
  }
  // #3043: resolve the file path from the UUID via the files.json datastore
  // (O(1) from the uuid index, stable UUID). This replaces the old O(n)
  // directory walk + n-hash recompute — THE fix for the sepia 'File not found
  // for fileUuid' bug (the deterministic UUID shifts when file size changes;
  // files.json gives stable persisted UUIDs).
  const dataStore = new FilesDataStore(site);
  const record = dataStore.getByUuid(normalizedUuid);
  if (record && record.path) {
    return String(record.path);
  }
  throw createStatusError("Requested file was not found", 404);
}

// #3043: After a file operation (compress, scale, sepia, black-and-white,
// rotate-90, convert-jpg, rename, duplicate), upsert the updated record into
// the per-site files.json datastore so the uuid's metadata (size, dimensions,
// mtime, fullUrl cache-buster) is current.
//
// For in-place transforms (compress, scale, sepia, black-and-white,
// rotate-90) the uuid is preserved — files.json owns identity (hybrid
// model), so the uuid stays stable across size/content changes while
// the metadata updates. For new-path operations (convert-jpg to a new
// filename, duplicate, rename) a new uuid is assigned from the new
// path+size unless the old path's uuid is carried over (rename).
async function upsertFileRecordInDataStore(
  site,
  normalizedPath,
  oldNormalizedPath,
) {
  const dataStore = new FilesDataStore(site);
  // Look up the existing uuid. For in-place ops this is the same path;
  // for rename, look up by the OLD path (the file moved).
  const lookupPath =
    oldNormalizedPath !== undefined && oldNormalizedPath !== null
      ? oldNormalizedPath
      : normalizedPath;
  const existing = dataStore.getByPath(lookupPath);
  let existingUuid = "";
  if (existing && existing.uuid) {
    existingUuid = String(existing.uuid);
  }
  // Build a fresh record from disk (new size, dimensions, mtime, fullUrl).
  const record = await dataStore.buildFileRecordFromDisk(normalizedPath);
  if (!record) {
    return null;
  }
  // Preserve the existing uuid for in-place transforms / rename (hybrid
  // model: files.json owns identity, uuid stable across content changes).
  if (existingUuid !== "" && record.uuid) {
    record.uuid = existingUuid;
  }
  dataStore.upsertRecord(record);
  // For rename: remove the old-path record if the uuid changed or the
  // old path is now stale.
  if (
    oldNormalizedPath !== undefined &&
    oldNormalizedPath !== null &&
    oldNormalizedPath !== normalizedPath
  ) {
    const oldRecord = dataStore.getByPath(oldNormalizedPath);
    if (oldRecord && oldRecord.uuid && oldRecord.uuid !== existingUuid) {
      dataStore.removeRecord(oldRecord.uuid);
    }
  }
  // Return the upserted record so callers can sync the response uuid with
  // the files.json uuid (the stable, preserved uuid — not the deterministic
  // one from buildFileRecord which shifts on path/size changes).
  return record;
}

function readOperationPayload(req, operationOverride = "") {
  const body = ensureRequestBodyObject(req);
  const operation = operationOverride
    ? normalizeOperationName(operationOverride)
    : // an operation is a string; any other type counts as none
      normalizeOperationName(
        typeof body.operation === "string" ? body.operation : "",
      );
  return {
    operation,
    size:
      typeof body.size === "string"
        ? body.size.trim().toLowerCase()
        : String(body.size || "")
            .trim()
            .toLowerCase(),
    level:
      typeof body.level === "string"
        ? body.level.trim().toLowerCase()
        : String(body.level || "")
            .trim()
            .toLowerCase(),
    newName:
      typeof body.newName === "string"
        ? body.newName
        : typeof body.name === "string"
          ? body.name
          : typeof body.value === "string"
            ? body.value
            : "",
  };
}

// DRAFT plugin platform (spec/06): file.before.save / file.after.save around a change to an existing file and
// file.before.delete / file.after.delete around a delete. A veto refuses the operation before the file is touched.
// With no active plugin nothing runs; what a hook returns is not applied.
const pluginSystem = require("../../lib/plugins/pluginSystem.js");
function pluginActor(req) {
  return pluginSystem.userRecord(
    req && req.haxcmsSiteApiAuth && req.haxcmsSiteApiAuth.userName
      ? req.haxcmsSiteApiAuth.userName
      : "",
  );
}
function pluginFileRecord(record, extra) {
  return Object.assign(
    {
      id: record.uuid || null,
      name: record.name || "",
      path: record.path || "",
      mimeType: record.mimetype || record.mimeType || "",
      size: record.size || 0,
    },
    extra || {},
  );
}
async function pluginFileSubject(site, requestedPath, payload) {
  if (
    process.env.HAXCMS_PLUGINS === "off" ||
    !(await pluginSystem.listening(site))
  ) {
    return null;
  }
  try {
    const info = resolveSiteFilePath(site, requestedPath);
    const resolved = ensureExistingRegularFile(
      info.resolvedPath,
      info.filesRootPath,
    );
    return pluginFileRecord(buildFileRecord(site, resolved), {
      operation: payload.operation,
    });
  } catch {
    // the operation itself reports a missing or invalid file
    return null;
  }
}
function isPageLocked(page) {
  return !!(
    page &&
    page.metadata &&
    (page.metadata.locked === true || page.metadata.locked === "true")
  );
}

/**
 * haxtheweb/issues#3542 A3: the pages (and site metadata) that name a file
 * about to be renamed, with what each becomes. Nothing is written here.
 */
async function planFileReferenceRename(site, fromPath, toPath) {
  const pages = [];
  const items =
    site.manifest && Array.isArray(site.manifest.items)
      ? site.manifest.items
      : [];
  for (const item of items) {
    if (!item || !item.id) {
      continue;
    }
    const page = site.loadNode(item.id);
    if (!page) {
      continue;
    }
    let html = "";
    try {
      html =
        typeof site.getPageContent === "function"
          ? String((await site.getPageContent(page)) || "")
          : "";
    } catch {
      html = "";
    }
    const rewritten = fileReferenceRewrite.rewriteHtml(html, fromPath, toPath);
    const metadata =
      page.metadata && typeof page.metadata === "object"
        ? JSON.parse(JSON.stringify(page.metadata))
        : {};
    const metadataCount = fileReferenceRewrite.rewriteMetadata(
      metadata,
      fromPath,
      toPath,
    );
    if (rewritten.count > 0 || metadataCount > 0) {
      pages.push({
        page,
        previous: html,
        content: rewritten.count > 0 ? rewritten.content : html,
        contentChanged: rewritten.count > 0,
        metadata,
      });
    }
  }
  const siteMetadata =
    site.manifest && site.manifest.metadata
      ? JSON.parse(JSON.stringify(site.manifest.metadata))
      : null;
  const siteCount = siteMetadata
    ? fileReferenceRewrite.rewriteMetadata(siteMetadata, fromPath, toPath)
    : 0;
  return { pages, siteMetadata: siteCount > 0 ? siteMetadata : null };
}

/**
 * Write a rename plan through the content write path: each page's file, its
 * files list ("used in"), its metadata and alternate formats, then site.json
 * once. The caller commits.
 */
async function applyFileReferenceRename(site, plan) {
  const now = Math.floor(Date.now() / 1000);
  for (const entry of plan.pages) {
    const page = entry.page;
    if (entry.contentChanged) {
      const written = await page.writeLocation(
        entry.content,
        site.siteDirectory,
      );
      if (written === false) {
        throw createStatusError("failed to write", 500);
      }
    }
    page.metadata = entry.metadata;
    await FileContentScanner.rebuildPageFilesUuids(site, page, entry.content);
    page.metadata.updated = now;
    await site.updateNode(page, false);
    if (typeof site.writePageAlternateFormats === "function") {
      await site.writePageAlternateFormats(page, entry.content);
    }
  }
  if (plan.siteMetadata) {
    // Security (prototype pollution): only own keys of the plain JSON copy
    // made by planFileReferenceRename are assigned back
    Object.keys(plan.siteMetadata).forEach((key) => {
      if (key !== "__proto__" && key !== "constructor" && key !== "prototype") {
        site.manifest.metadata[key] = plan.siteMetadata[key];
      }
    });
  }
  if (plan.pages.length > 0 || plan.siteMetadata) {
    if (
      site.manifest.metadata &&
      site.manifest.metadata.site &&
      typeof site.manifest.metadata.site === "object"
    ) {
      site.manifest.metadata.site.updated = now;
    }
    await site.manifest.save(false);
  }
}

async function performFileOperation(
  site,
  requestedPath,
  payload,
  jpegQuality,
  actor = null,
) {
  const subject = await pluginFileSubject(site, requestedPath, payload || {});
  const gone = !!subject && payload.operation === "delete";
  if (subject) {
    const pre = await pluginSystem.before(
      site,
      "file",
      subject,
      gone ? null : subject,
      { delete: gone, user: actor },
    );
    if (pre.veto) {
      throw createStatusError(pre.veto.message, pre.veto.status || 409);
    }
  }
  const result = await runFileOperation(
    site,
    requestedPath,
    payload,
    jpegQuality,
    actor,
  );
  if (subject) {
    // a rename's record is the file under its new name, so the hooks and the
    // log see what it became ("File renamed: old → new")
    let record = subject;
    if (
      payload.operation === "rename" &&
      result &&
      result.data &&
      result.data.file &&
      typeof result.data.file === "object"
    ) {
      record = pluginFileRecord(result.data.file, { operation: "rename" });
    }
    try {
      await pluginSystem.after(site, "file", record, gone ? null : subject, {
        delete: gone,
        user: actor,
      });
    } catch {
      // the file operation is done; a plugin failing afterwards never undoes it
    }
  }
  return result;
}

async function runFileOperation(
  site,
  requestedPath,
  payload,
  jpegQuality,
  actor = null,
) {
  const operation = payload.operation;
  if (
    ![
      "delete",
      "rename",
      "convert-jpg",
      "scale",
      "sepia",
      "black-and-white",
      "rotate-90",
      "compress",
      "duplicate",
      "convert-pptx-deck",
    ].includes(operation)
  ) {
    throw createStatusError("Unsupported file operation", 400);
  }
  let fileInfo = resolveSiteFilePath(site, requestedPath);
  fileInfo.resolvedPath = ensureExistingRegularFile(
    fileInfo.resolvedPath,
    fileInfo.filesRootPath,
  );
  if (operation === "delete") {
    fs.removeSync(fileInfo.resolvedPath);
    return {
      commitMessage: "File deleted: " + fileInfo.normalizedPath,
      data: {
        operation: operation,
        path: fileInfo.normalizedPath,
        deleted: true,
      },
    };
  }
  if (operation === "rename") {
    const renameInfo = getRenamedFileInfo(fileInfo, payload.newName);
    // haxtheweb/issues#3542 A3: a rename is not an edit of the pages that
    // use the file, but a locked page is never written. Like the other bulk
    // content writes (block operations answer 423 for a locked page), the
    // rename is refused before anything moves, naming the locked pages, so
    // no page is left pointing at a file that is gone.
    const plan = await planFileReferenceRename(
      site,
      fileInfo.normalizedPath,
      renameInfo.normalizedOutputPath,
    );
    const lockedPages = plan.pages
      .filter((entry) => isPageLocked(entry.page))
      .map((entry) => ({
        id: entry.page.id,
        title: entry.page.title || "Untitled",
      }));
    if (lockedPages.length > 0) {
      // the wording of the shared PAGE_LOCKED message code; lockedPages
      // lists every page for a client that names them
      const lockedError = createStatusError(
        'Page "' + lockedPages.map((p) => p.title).join('", "') + '" is locked',
        423,
      );
      lockedError.reason = "locked";
      lockedError.lockedPages = lockedPages;
      throw lockedError;
    }
    // DRAFT plugin platform: each page the rename rewrites is a page save; a
    // veto refuses the rename before the file moves
    const pluginSaves = [];
    for (const entry of plan.pages) {
      const pluginSave = await pluginSystem.pageSave(
        site,
        Object.assign({}, entry.page, {
          content: entry.content,
          metadata: entry.metadata,
        }),
        Object.assign({}, entry.page, { content: entry.previous }),
        { user: actor },
      );
      if (pluginSave.veto) {
        throw createStatusError(
          pluginSave.veto.message,
          pluginSave.veto.status || 409,
        );
      }
      pluginSaves.push(pluginSave);
    }
    fs.moveSync(fileInfo.resolvedPath, renameInfo.outputPath, {
      overwrite: false,
    });
    const renamedFile = buildFileRecord(
      site,
      renameInfo.outputPath,
      renameInfo.normalizedOutputPath,
    );
    // #3043: carry the uuid to the new path in files.json (uuid stable,
    // path/name/fullUrl updated; old path record scrubbed if stale).
    const upsertedRecord = await upsertFileRecordInDataStore(
      site,
      renameInfo.normalizedOutputPath,
      fileInfo.normalizedPath,
    );
    // Sync the response uuid with the files.json uuid (the preserved uuid),
    // so the caller can immediately operate on the file via the response uuid.
    if (upsertedRecord && upsertedRecord.uuid) {
      renamedFile.uuid = upsertedRecord.uuid;
    }
    await applyFileReferenceRename(site, plan);
    for (let i = 0; i < pluginSaves.length; i++) {
      await pluginSaves[i].after(
        Object.assign({}, plan.pages[i].page, {
          content: plan.pages[i].content,
        }),
      );
    }
    const pagesUpdated = plan.pages.length;
    return {
      commitMessage:
        "File renamed: " +
        fileInfo.normalizedPath +
        " -> " +
        renameInfo.normalizedOutputPath +
        (pagesUpdated > 0
          ? " (" +
            pagesUpdated +
            (pagesUpdated === 1 ? " page" : " pages") +
            " updated)"
          : ""),
      data: {
        operation: operation,
        source: fileInfo.normalizedPath,
        path: renameInfo.normalizedOutputPath,
        file: renamedFile,
        pagesUpdated: pagesUpdated,
        updatedPages: plan.pages.map((entry) => ({
          id: entry.page.id,
          title: entry.page.title || "",
        })),
      },
    };
  }
  if (operation === "rotate-90") {
    await rotateImageInPlace(fileInfo.resolvedPath, 90);
    const rotatedFile = buildFileRecord(
      site,
      fileInfo.resolvedPath,
      fileInfo.normalizedPath,
    );
    // #3043: update the uuid's metadata in files.json (in-place transform —
    // uuid preserved, size/dimensions/mtime refreshed).
    const upsertedRecord = await upsertFileRecordInDataStore(
      site,
      fileInfo.normalizedPath,
    );
    if (upsertedRecord && upsertedRecord.uuid) {
      rotatedFile.uuid = upsertedRecord.uuid;
    }
    return {
      commitMessage: "File rotated (90deg): " + fileInfo.normalizedPath,
      data: {
        operation: operation,
        path: fileInfo.normalizedPath,
        file: rotatedFile,
      },
    };
  }
  if (operation === "convert-jpg") {
    // #3043: write the converted JPG in the SAME directory as the source
    // file (files/<basename>.jpg), not under files/imgops/. The output
    // path is derived from the validated source path so it stays within
    // the files/ directory. If the source is already a .jpg/.jpeg the
    // output path equals the source — an in-place re-encode. If another
    // file already occupies <basename>.jpg (e.g. image.png -> image.jpg
    // while image.jpg exists), pick a collision-safe name instead of
    // overwriting that other file.
    const jpgOutput = getUniqueJpgOutputPaths(fileInfo);
    const outputRelativePath = jpgOutput.outputRelativePath;
    const outputAbsolutePath = jpgOutput.outputAbsolutePath;
    // Security: verify the output path stays within the files root.
    if (!isPathInsideDirectory(fileInfo.filesRootPath, outputAbsolutePath)) {
      throw createStatusError("Invalid output file path", 403);
    }
    await convertImageToJpg(
      fileInfo.resolvedPath,
      outputAbsolutePath,
      "none",
      jpegQuality,
    );
    const convertedFile = buildFileRecord(
      site,
      outputAbsolutePath,
      outputRelativePath,
    );
    // #3043: upsert the new/updated file's record into files.json. For a
    // new path (png -> jpg) this assigns a new uuid; for an in-place
    // re-encode (jpg -> jpg) the existing uuid is preserved.
    const upsertedRecord = await upsertFileRecordInDataStore(
      site,
      outputRelativePath,
    );
    if (upsertedRecord && upsertedRecord.uuid) {
      convertedFile.uuid = upsertedRecord.uuid;
    }
    return {
      commitMessage:
        "File converted to JPG: " +
        fileInfo.normalizedPath +
        " -> " +
        outputRelativePath,
      data: {
        operation: operation,
        source: fileInfo.normalizedPath,
        file: convertedFile,
      },
    };
  }
  if (operation === "sepia" || operation === "black-and-white") {
    // Apply the transform in place (preserving the original format/filename)
    // so the operation does not create a new file in the site files list.
    await transformImageInPlace(fileInfo.resolvedPath, operation, jpegQuality);
    const transformedFile = buildFileRecord(
      site,
      fileInfo.resolvedPath,
      fileInfo.normalizedPath,
    );
    // #3043: update the uuid's metadata in files.json (in-place transform —
    // uuid preserved, size/dimensions/mtime refreshed).
    const upsertedRecord = await upsertFileRecordInDataStore(
      site,
      fileInfo.normalizedPath,
    );
    if (upsertedRecord && upsertedRecord.uuid) {
      transformedFile.uuid = upsertedRecord.uuid;
    }
    return {
      commitMessage:
        "File transformed (" + operation + "): " + fileInfo.normalizedPath,
      data: {
        operation: operation,
        path: fileInfo.normalizedPath,
        file: transformedFile,
      },
    };
  }
  if (operation === "duplicate") {
    const duplicateInfo = getDuplicateFileInfo(fileInfo);
    fs.copySync(fileInfo.resolvedPath, duplicateInfo.outputPath);
    const duplicatedFile = buildFileRecord(
      site,
      duplicateInfo.outputPath,
      duplicateInfo.normalizedOutputPath,
    );
    // #3043: upsert the new file's record into files.json (new path ->
    // new uuid from path+size).
    const upsertedRecord = await upsertFileRecordInDataStore(
      site,
      duplicateInfo.normalizedOutputPath,
    );
    if (upsertedRecord && upsertedRecord.uuid) {
      duplicatedFile.uuid = upsertedRecord.uuid;
    }
    return {
      commitMessage:
        "File duplicated: " +
        fileInfo.normalizedPath +
        " -> " +
        duplicateInfo.normalizedOutputPath,
      data: {
        operation: operation,
        source: fileInfo.normalizedPath,
        path: duplicateInfo.normalizedOutputPath,
        file: duplicatedFile,
      },
    };
  }
  if (operation === "convert-pptx-deck") {
    // Convert an uploaded .pptx into a deck.json manifest + stored media.
    // The .pptx stays where it was uploaded in files/; the deck folder gets
    // only deck.json + extracted media. Not exposed in hax-file-actions
    // (hidden from the files admin screen) — invoked by the slide-deck
    // uploadTransform schema hook via @site/updateFileByUuid.
    return await convertPptxToDeck(
      site,
      fileInfo.resolvedPath,
      fileInfo.normalizedPath,
    );
  }
  if (operation === "compress") {
    const compressLevel = getCompressLevel(payload.level);
    await compressImageInPlace(fileInfo.resolvedPath, compressLevel.quality);
    const compressedFile = buildFileRecord(
      site,
      fileInfo.resolvedPath,
      fileInfo.normalizedPath,
    );
    // #3043: update the uuid's metadata in files.json after compression
    // (in-place transform — uuid preserved, new size/dimensions/mtime).
    const upsertedRecord = await upsertFileRecordInDataStore(
      site,
      fileInfo.normalizedPath,
    );
    if (upsertedRecord && upsertedRecord.uuid) {
      compressedFile.uuid = upsertedRecord.uuid;
    }
    return {
      commitMessage:
        "File compressed (" +
        compressLevel.key +
        "): " +
        fileInfo.normalizedPath,
      data: {
        operation: operation,
        path: fileInfo.normalizedPath,
        file: compressedFile,
      },
    };
  }
  const presetData = getScalePreset(payload.size);
  const scaleResult = await scaleImageInPlace(
    fileInfo.resolvedPath,
    presetData.preset.width,
    presetData.preset.height,
    jpegQuality,
  );
  // already no larger than the size: nothing changed, nothing to commit.
  // scaled / skipped count the files (one here), skippedReason says why, so
  // the editor can say the file was already smaller (same in haxcms-php)
  if (!scaleResult || scaleResult.scaled !== true) {
    const unchangedFile = buildFileRecord(
      site,
      fileInfo.resolvedPath,
      fileInfo.normalizedPath,
    );
    // the uuid files.json already holds for it (read only: nothing is written)
    const storedRecord = new FilesDataStore(site).getByPath(
      fileInfo.normalizedPath,
    );
    if (storedRecord && storedRecord.uuid) {
      unchangedFile.uuid = storedRecord.uuid;
    }
    return {
      commitMessage: "",
      data: {
        operation: operation,
        path: fileInfo.normalizedPath,
        file: unchangedFile,
        size: presetData.key,
        scaled: 0,
        skipped: 1,
        skippedReason: "already-smaller",
      },
    };
  }
  const scaledFile = buildFileRecord(
    site,
    fileInfo.resolvedPath,
    fileInfo.normalizedPath,
  );
  // #3043: update the uuid's metadata in files.json after scaling
  // (in-place transform — uuid preserved, new size/dimensions/mtime).
  const upsertedRecord = await upsertFileRecordInDataStore(
    site,
    fileInfo.normalizedPath,
  );
  if (upsertedRecord && upsertedRecord.uuid) {
    scaledFile.uuid = upsertedRecord.uuid;
  }
  return {
    commitMessage:
      "File scaled (" + presetData.key + "): " + fileInfo.normalizedPath,
    data: {
      operation: operation,
      path: fileInfo.normalizedPath,
      file: scaledFile,
      size: presetData.key,
      scaled: 1,
      skipped: 0,
    },
  };
}

async function listFiles(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    return res.status(404).json({
      status: 404,
      data: {
        message: "Unable to resolve site context for /x/api/v1/files",
      },
    });
  }
  const apiBasePath = getApiBasePath(req);
  const fields = getCsvQuery(req, "fields");
  // #3043: list reads from files.json. Before returning, auto-index any
  // on-disk files missing from the index (reconcileMissingFromDisk) and
  // flag orphans (records whose disk file is gone) into a non-destructive
  // 'orphans' array — files.json is NOT mutated for orphans.
  const dataStore = new FilesDataStore(site);
  try {
    await dataStore.reconcileMissingFromDisk();
  } catch {
    // intentionally ignored
  }
  const orphans = dataStore.flagOrphans();
  // Build a set of orphan uuids so we can exclude them from the main files
  // list (orphans go only in the 'orphans' array, non-destructive).
  const orphanUuids = {};
  for (let i = 0; i < orphans.length; i++) {
    const orphanUuid =
      orphans[i] && orphans[i].uuid
        ? String(orphans[i].uuid).toLowerCase()
        : "";
    if (orphanUuid !== "") {
      orphanUuids[orphanUuid] = true;
    }
  }
  let records = dataStore.getRecords().filter((record) => {
    const uuid = record && record.uuid ? String(record.uuid).toLowerCase() : "";
    return (
      uuid === "" || !Object.prototype.hasOwnProperty.call(orphanUuids, uuid)
    );
  });
  // Apply the filename filter that collectSiteFiles used to handle.
  const filterFilename = String(
    getQueryValue(req, "filename", "") || "",
  ).toLowerCase();
  if (filterFilename !== "") {
    records = records.filter((record) => {
      const name = String(record.name || "").toLowerCase();
      const recordPath = String(record.path || "").toLowerCase();
      return (
        recordPath.indexOf(filterFilename) !== -1 ||
        name.indexOf(filterFilename) !== -1
      );
    });
  }
  let filteredRecords = applyFileFilters(records, req);
  filteredRecords = sortRecords(
    filteredRecords,
    getQueryValue(req, "sort", ""),
    "path",
  );
  const paged = paginateRecords(filteredRecords, req, 25, 500);
  const outputRecords = projectCollection(paged.records, fields);
  const outputOrphans = projectCollection(orphans, fields);
  // what an upload will accept, from the checks HAXCMSFile.save runs, so a
  // client can refuse a file before sending it (haxtheweb/issues#3542 A13)
  let mediaSettingsForLimits = {};
  try {
    mediaSettingsForLimits = await readMediaSettings(HAXCMS);
  } catch {
    // the defaults apply, as they do for the upload
  }
  return sendFormattedResponse(
    req,
    res,
    {
      count: outputRecords.length,
      total: paged.page.total,
      page: paged.page,
      files: outputRecords,
      orphans: outputOrphans,
      uploadLimits: uploadLimits(mediaSettingsForLimits),
      links: {
        self: `${apiBasePath}/v1/files`,
      },
    },
    {
      allowedFormats: ["json", "md", "yaml", "xml"],
      defaultFormat: "json",
    },
  );
}

/**
 * The folder under files/ an upload asks for (the optional `subfolder`
 * field), as the path HAXCMSFile.save takes, or false when it can't be used.
 * Mirrors haxcms-php HAXCMSFile::uploadSubfolder.
 *
 * Invariants: an empty or missing value is files/ itself; a leading
 * "files/" is dropped, as are slashes at either end; every folder name
 * starts with a letter or digit and holds only letters, digits, ".", "_"
 * and "-" (so no "..", no absolute path, no backslash); at most 8 levels of
 * at most 64 characters each; nothing under haxcms-managed/, which holds
 * the files HAXcms generates.
 */
function normalizeUploadSubfolder(value) {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string") {
    return false;
  }
  let folder = value.trim().replace(/^\/+|\/+$/g, "");
  if (folder.toLowerCase() === "files") {
    return "";
  }
  if (folder.toLowerCase().indexOf("files/") === 0) {
    folder = folder.slice("files/".length).replace(/^\/+/, "");
  }
  if (folder === "") {
    return "";
  }
  const parts = folder.split("/");
  if (parts.length > 8) {
    return false;
  }
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length > 64 || !/^[a-z0-9][a-z0-9._-]*$/i.test(parts[i])) {
      return false;
    }
  }
  if (parts[0].toLowerCase() === "haxcms-managed") {
    return false;
  }
  return parts.join("/");
}

async function createFile(req, res) {
  if (!isSiteApiRequestAuthenticated(req, "authenticated-site")) {
    return res.status(403).json({
      status: 403,
      data: {
        message: "Authenticated site access is required for this endpoint",
      },
    });
  }
  if (!checkFileOpsRateLimit(req, res)) {
    return;
  }
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    return res.status(404).json({
      status: 404,
      data: { message: "Unable to resolve site context for /x/api/v1/files" },
    });
  }
  if (!platformAllows(site, "uploadMedia")) {
    return featureDisabledResponse(
      res,
      "Uploading media is disabled for this site",
    );
  }
  const upload = resolveUploadedFile(req);
  if (!upload) {
    return res.status(400).json({
      status: 400,
      data: { message: "Missing file upload" },
    });
  }
  const body = ensureRequestBodyObject(req);
  const query = ensureRequestQueryObject(req);
  const nodeId =
    (body.node && typeof body.node === "object" && body.node.id) ||
    body.nodeId ||
    query.nodeId ||
    "";
  let page = null;
  if (nodeId && typeof site.loadNode === "function") {
    page = site.loadNode(String(nodeId));
  }
  // optional folder under files/ to put the upload in
  const subfolder = normalizeUploadSubfolder(
    Object.prototype.hasOwnProperty.call(body, "subfolder")
      ? body.subfolder
      : undefined,
  );
  if (subfolder === false) {
    return res.status(400).json({
      status: 400,
      data: { message: "Invalid subfolder" },
    });
  }
  upload.name = upload.originalname || upload.name || "";
  upload.tmp_name = path.join("./", upload.path);
  // DRAFT plugin platform: file.before.save for the upload; a veto refuses it before it is stored
  const pluginUpload =
    process.env.HAXCMS_PLUGINS !== "off" && (await pluginSystem.listening(site))
      ? pluginFileRecord({
          name: upload.name,
          mimetype: upload.mimetype || "",
          size: upload.size || 0,
        })
      : null;
  if (pluginUpload) {
    const pre = await pluginSystem.before(site, "file", pluginUpload, null, {
      user: pluginActor(req),
    });
    if (pre.veto) {
      const status = pre.veto.status || 409;
      return res.status(status).json({
        status: status,
        data: { message: pre.veto.message, plugin: pre.veto.plugin },
      });
    }
  }
  const file = new HAXCMSFile();
  let fileResult = null;
  try {
    fileResult = await file.save(upload, site, page, null, subfolder);
  } catch (e) {
    return res.status(500).json({
      status: 500,
      data: {
        message: resolveClientFacingErrorMessage(e, "Unable to save file"),
      },
    });
  }
  if (!fileResult || Number(fileResult.status) !== 200) {
    // D58: HAXCMSFile.save now returns D1 error shape {status, data:{message}}
    // instead of the internal {status, __failed:{status, message}} wrapper.
    const failureMessage =
      fileResult &&
      fileResult.data &&
      typeof fileResult.data.message === "string"
        ? fileResult.data.message
        : "Unable to save file";
    // a file refused for what it is answers 400; a failed write stays 500
    const failureStatus = HAXCMSFile.uploadRejectionStatus(failureMessage);
    const failureData = { message: failureMessage };
    // a refused file type also says which extension was refused and which
    // ones this site accepts (and its message code)
    if (fileResult && fileResult.data) {
      ["code", "params", "extension", "acceptedExtensions"].forEach((key) => {
        if (Object.prototype.hasOwnProperty.call(fileResult.data, key)) {
          failureData[key] = fileResult.data[key];
        }
      });
    }
    return res.status(failureStatus).json({
      status: failureStatus,
      data: failureData,
    });
  }
  try {
    // Security (SEC-UPLOAD, SEC-EXEC): use the server-generated sanitized filename from
    // the save result, not the attacker-controlled upload.originalname, so user
    // input never reaches the git commit message (argument-injection defense).
    var savedFileName =
      (fileResult &&
        fileResult.data &&
        fileResult.data.file &&
        fileResult.data.file.name) ||
      "file";
    await site.gitCommit("File added: " + savedFileName);
  } catch {
    // intentionally ignored
  }
  if (pluginUpload) {
    try {
      const stored = (fileResult.data && fileResult.data.file) || {};
      await pluginSystem.after(
        site,
        "file",
        pluginFileRecord(Object.assign({}, pluginUpload, stored)),
        null,
        { user: pluginActor(req) },
      );
    } catch {
      // the file is stored; a plugin failing afterwards never undoes it
    }
  }
  return res.status(200).json(fileResult);
}

async function fileDetail(req, res) {
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    return res.status(404).json({
      status: 404,
      data: {
        message: "Unable to resolve site context for /x/api/v1/files/:fileUuid",
      },
    });
  }
  const fields = getCsvQuery(req, "fields");
  try {
    // #3043: O(1) uuid load via the files.json datastore. The record is
    // already the full FileRecord shape, so no directory walk or hash
    // recompute is needed.
    const params =
      req && req.params && typeof req.params === "object" ? req.params : {};
    const decodedUuid = decodePathToken(params.fileUuid || "");
    const normalizedUuid = String(decodedUuid || "")
      .trim()
      .toLowerCase();
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        normalizedUuid,
      )
    ) {
      return res.status(400).json({
        status: 400,
        data: {
          message: "File uuid is required and must be a valid UUID",
        },
      });
    }
    const dataStore = new FilesDataStore(site);
    const record = dataStore.getByUuid(normalizedUuid);
    if (!record) {
      return res.status(404).json({
        status: 404,
        data: {
          message: "Requested file was not found",
        },
      });
    }
    return sendFormattedResponse(req, res, projectRecord(record, fields), {
      allowedFormats: ["json", "md", "yaml", "xml"],
      defaultFormat: "json",
    });
  } catch (e) {
    return res.status(e && e.status ? e.status : 500).json({
      status: e && e.status ? e.status : 500,
      data: {
        message: resolveClientFacingErrorMessage(e, "Unable to load file"),
      },
    });
  }
}

async function updateFile(req, res) {
  if (!isSiteApiRequestAuthenticated(req, "authenticated-site")) {
    return res.status(403).json({
      status: 403,
      data: {
        message: "Authenticated site access is required for this endpoint",
      },
    });
  }
  if (!checkFileOpsRateLimit(req, res)) {
    return;
  }
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    return res.status(404).json({
      status: 404,
      data: {
        message:
          "Unable to resolve site context for /x/api/v1/files/{fileUuid}",
      },
    });
  }
  if (!platformAllows(site, "uploadMedia")) {
    return featureDisabledResponse(
      res,
      "File operations are disabled for this site",
    );
  }
  const payload = readOperationPayload(req);
  if (payload.operation === "delete") {
    return res.status(400).json({
      status: 400,
      data: {
        message: "Use DELETE /x/api/v1/files/{fileUuid} for file deletion",
      },
    });
  }
  let mediaSettings = {};
  try {
    mediaSettings = await readMediaSettings(HAXCMS);
  } catch {
    // intentionally ignored
  }
  const jpegQuality = resolveJpegQualityFromSettings(mediaSettings);
  try {
    // resolveRequestedFilePath can throw createStatusError (404 when the uuid
    // no longer matches a file on disk, e.g. after a rename changed the uuid;
    // 400 for an invalid uuid). Wrap it so the error returns cleanly with the
    // correct status instead of bubbling up as an unhandled 500.
    const requestedPath = resolveRequestedFilePath(req, site);
    if (!requestedPath) {
      return res.status(400).json({
        status: 400,
        data: { message: "File uuid is required and must be a valid UUID" },
      });
    }
    // the file first, then the operation on it: the same order as haxcms-php
    // (haxtheweb/issues#3394)
    if (!payload.operation) {
      return res.status(400).json({
        status: 400,
        data: { message: "Operation is required" },
      });
    }
    const result = await performFileOperation(
      site,
      requestedPath,
      payload,
      jpegQuality,
      pluginActor(req),
    );
    // an operation that changed nothing (a scale skipped because the image
    // is already smaller) makes no commit
    if (result.commitMessage) {
      await site.gitCommit(result.commitMessage);
    }
    return res.status(200).json({
      status: 200,
      data: result.data,
    });
  } catch (e) {
    const data = {
      message: resolveClientFacingErrorMessage(
        e,
        "Unable to complete file operation",
      ),
    };
    if (e && e.status === 423 && Array.isArray(e.lockedPages)) {
      data.reason = "locked";
      data.lockedPages = e.lockedPages;
    }
    return res.status(e && e.status ? e.status : 500).json({
      status: e && e.status ? e.status : 500,
      data: data,
    });
  }
}

/**
 * POST /x/api/v1/files/{fileUuid}/content (replaceFileContent): replace an
 * image's contents with an uploaded image while keeping its uuid, path and
 * name, so every page that uses it shows the new image. Used by the in-browser
 * crop in site admin Files (haxtheweb/issues#1149).
 */
async function replaceFileContent(req, res) {
  if (!isSiteApiRequestAuthenticated(req, "authenticated-site")) {
    return res.status(403).json({
      status: 403,
      data: {
        message: "Authenticated site access is required for this endpoint",
      },
    });
  }
  if (!checkFileOpsRateLimit(req, res)) {
    return;
  }
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    return res.status(404).json({
      status: 404,
      data: {
        message:
          "Unable to resolve site context for /x/api/v1/files/{fileUuid}/content",
      },
    });
  }
  if (!platformAllows(site, "uploadMedia")) {
    return featureDisabledResponse(
      res,
      "File operations are disabled for this site",
    );
  }
  const upload = resolveUploadedFile(req);
  if (!upload) {
    return res.status(400).json({
      status: 400,
      data: { message: "Missing file upload" },
    });
  }
  let mediaSettings = {};
  try {
    mediaSettings = await readMediaSettings(HAXCMS);
  } catch {
    // intentionally ignored
  }
  const jpegQuality = resolveJpegQualityFromSettings(mediaSettings);
  try {
    const requestedPath = resolveRequestedFilePath(req, site);
    if (!requestedPath) {
      return res.status(400).json({
        status: 400,
        data: { message: "File uuid is required and must be a valid UUID" },
      });
    }
    const fileInfo = resolveSiteFilePath(site, requestedPath);
    fileInfo.resolvedPath = ensureExistingRegularFile(
      fileInfo.resolvedPath,
      fileInfo.filesRootPath,
    );
    // DRAFT plugin platform: file.before.save for the file whose content is about to be replaced
    const pluginSubject = await pluginFileSubject(site, requestedPath, {
      operation: "replace-content",
    });
    if (pluginSubject) {
      const pre = await pluginSystem.before(
        site,
        "file",
        pluginSubject,
        pluginSubject,
        { user: pluginActor(req) },
      );
      if (pre.veto) {
        throw createStatusError(pre.veto.message, pre.veto.status || 409);
      }
    }
    await replaceImageContentInPlace(
      fileInfo.resolvedPath,
      upload.path,
      jpegQuality,
    );
    const replacedFile = buildFileRecord(
      site,
      fileInfo.resolvedPath,
      fileInfo.normalizedPath,
    );
    // in-place change: files.json keeps the uuid, size/dimensions/mtime refresh
    const upsertedRecord = await upsertFileRecordInDataStore(
      site,
      fileInfo.normalizedPath,
    );
    if (upsertedRecord && upsertedRecord.uuid) {
      replacedFile.uuid = upsertedRecord.uuid;
    }
    await site.gitCommit("File content replaced: " + fileInfo.normalizedPath);
    if (pluginSubject) {
      try {
        await pluginSystem.after(
          site,
          "file",
          pluginFileRecord(replacedFile, { operation: "replace-content" }),
          pluginSubject,
          { user: pluginActor(req) },
        );
      } catch {
        // the content is replaced; a plugin failing afterwards never undoes it
      }
    }
    return res.status(200).json({
      status: 200,
      data: {
        operation: "replace-content",
        path: fileInfo.normalizedPath,
        file: replacedFile,
      },
    });
  } catch (e) {
    return res.status(e && e.status ? e.status : 500).json({
      status: e && e.status ? e.status : 500,
      data: {
        message: resolveClientFacingErrorMessage(
          e,
          "Unable to replace file content",
        ),
      },
    });
  }
}

async function deleteFile(req, res) {
  if (!isSiteApiRequestAuthenticated(req, "authenticated-site")) {
    return res.status(403).json({
      status: 403,
      data: {
        message: "Authenticated site access is required for this endpoint",
      },
    });
  }
  if (!checkFileOpsRateLimit(req, res)) {
    return;
  }
  const site = await resolveSiteForRequest(req);
  if (!site || !site.manifest || !site.siteDirectory) {
    return res.status(404).json({
      status: 404,
      data: {
        message:
          "Unable to resolve site context for /x/api/v1/files/{fileUuid}",
      },
    });
  }
  if (!platformAllows(site, "uploadMedia")) {
    return featureDisabledResponse(
      res,
      "File operations are disabled for this site",
    );
  }
  let mediaSettings = {};
  try {
    mediaSettings = await readMediaSettings(HAXCMS);
  } catch {
    // intentionally ignored
  }
  const jpegQuality = resolveJpegQualityFromSettings(mediaSettings);
  // #3043: resolve the file uuid for post-delete data-layer cleanup.
  const params =
    req && req.params && typeof req.params === "object" ? req.params : {};
  const deleteFileUuid = String(decodePathToken(params.fileUuid || "") || "")
    .trim()
    .toLowerCase();
  try {
    // resolveRequestedFilePath can throw createStatusError (404 when the uuid
    // no longer matches a file on disk, e.g. after a rename changed the uuid;
    // 400 for an invalid uuid). Wrap it so the error returns cleanly with the
    // correct status instead of bubbling up as an unhandled 500.
    const requestedPath = resolveRequestedFilePath(req, site);
    if (!requestedPath) {
      return res.status(400).json({
        status: 400,
        data: { message: "File uuid is required and must be a valid UUID" },
      });
    }
    const result = await performFileOperation(
      site,
      requestedPath,
      readOperationPayload(req, "delete"),
      jpegQuality,
      pluginActor(req),
    );
    await site.gitCommit(result.commitMessage);
    // #3043: on DELETE, scrub the uuid from every page's
    // page.metadata.files (one manifest save) via the FileStorage adapter.
    // performFileOperation() deletes the disk file + git-commits; this
    // handles the data-layer cleanup so 'used in' references stay clean.
    if (
      deleteFileUuid &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        deleteFileUuid,
      )
    ) {
      try {
        const registry = new EntityRegistry(site);
        const fileStorage = FileStorage.registerOn(registry);
        fileStorage.delete(deleteFileUuid);
      } catch {
        // best-effort cleanup; never block an otherwise-successful delete
      }
    }
    return res.status(200).json({
      status: 200,
      data: result.data,
    });
  } catch (e) {
    return res.status(e && e.status ? e.status : 500).json({
      status: e && e.status ? e.status : 500,
      data: {
        message: resolveClientFacingErrorMessage(
          e,
          "Unable to complete file operation",
        ),
      },
    });
  }
}

module.exports = {
  listFiles,
  normalizeUploadSubfolder,
  fileDetail,
  createFile,
  updateFile,
  replaceFileContent,
  deleteFile,
  // Exported for direct unit testing of the in-place, format-preserving
  // resize path (see test/unit/files-image-ops.test.cjs). Not wired to a
  // route; performFileOperation remains the sole production caller.
  scaleImageInPlace,
  // Exported for direct unit testing of the in-place compression path and
  // the collision-safe duplicate-path generator (see
  // test/unit/files-compress-duplicate.test.cjs). Not wired to a route;
  // performFileOperation remains the sole production caller of both.
  compressImageInPlace,
  getDuplicateFileInfo,
  // Exported for direct unit testing of the path-scoping / security gate
  // (see test/unit/files-path-security.test.cjs). performFileOperation is
  // the single entrypoint every mutation route (updateFile/deleteFile)
  // funnels through, and resolveSiteFilePath is the gate that confines
  // every operation to the requested site's files/ directory. Not wired to
  // a new route; updateFile/deleteFile remain the sole production callers.
  performFileOperation,
  resolveSiteFilePath,
  // Exported for direct unit testing of the error-leak gate (see
  // test/unit/files-error-leak.test.cjs). Used by every file mutation/detail
  // catch block; not a route handler.
  resolveClientFacingErrorMessage,
  // #3043: Exported for direct unit testing of the files.json upsert path
  // after file operations (see test/unit/siteRoutesFiles.test.cjs). Used by
  // performFileOperation; not a route handler.
  upsertFileRecordInDataStore,
};
