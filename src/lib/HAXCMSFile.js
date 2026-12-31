const path = require("path");
const fs = require("fs-extra");
const crypto = require("crypto");
const { HAXCMS } = require("./HAXCMS.js");
const { isUnsafeRelativePath } = require("./pathConfinement.js");
const { buildFilePublicUrl } = require("./siteFileUrl.js");
const { getDeterministicFileUuid } = require("./siteFileUuid.js");
const {
  readMediaSettings,
  isUploadFormatAccepted,
  uploadLimits,
  effectiveUploadLimitMb,
  SAFE_UPLOAD_EXTENSION_REGEX,
} = require("./mediaSettings.js");
const FilesDataStore = require("./FilesDataStore.js");
const coreLog = require("./coreLog.js");
const sharp = require("sharp");
const dns = require("dns");

// the one upload allowlist (mediaSettings.SAFE_UPLOAD_FORMATS)
const ALLOWED_UPLOAD_EXTENSION_PATTERN = SAFE_UPLOAD_EXTENSION_REGEX;
const ALLOWED_MIME_BY_EXTENSION = {
  jpg: ["image/jpeg"],
  jpeg: ["image/jpeg"],
  png: ["image/png"],
  gif: ["image/gif"],
  webp: ["image/webp"],
  webm: ["video/webm", "audio/webm"],
  // .mp4 and .mov are the same ISO media container: phones, screen
  // recorders and editors routinely write a QuickTime brand into a .mp4
  // (and an mp4 brand into a .mov), and audio-only files carry an M4A
  // brand. Browsers play all of them, so each accepts the whole family
  mp4: ["video/mp4", "video/quicktime", "audio/mp4", "audio/x-m4a"],
  mp3: ["audio/mpeg", "audio/mp3"],
  mov: ["video/quicktime", "video/mp4"],
  csv: ["text/csv", "text/plain"],
  ppt: [
    "application/vnd.ms-powerpoint",
    "application/x-ole-storage",
    "application/octet-stream",
  ],
  pptx: [
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/zip",
  ],
  xlsx: [
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/zip",
  ],
  doc: [
    "application/msword",
    "application/x-ole-storage",
    "application/octet-stream",
  ],
  xls: [
    "application/vnd.ms-excel",
    "application/x-ole-storage",
    "application/octet-stream",
  ],
  docx: [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/zip",
  ],
  pdf: ["application/pdf"],
  rtf: ["application/rtf", "text/rtf", "text/plain"],
  txt: ["text/plain"],
  vtt: ["text/vtt", "text/plain"],
  // an .html file is stored and only ever served as a download (attachment,
  // sandboxed), so a fragment with no <html> or <body>, which reads as plain
  // text here and as text/html to libmagic in haxcms-php, is accepted too
  html: ["text/html", "application/xhtml+xml", "text/plain"],
  md: ["text/markdown", "text/plain"],
  xml: ["application/xml", "text/xml"],
  // calendars and contact cards are plain text, so the content
  // sniffer reports text/plain for them; libmagic on the PHP side
  // reports the registered types, and both backends accept the same
  // set. text/html is deliberately absent: a file carrying markup is
  // detected as text/html and rejected rather than stored and served
  ics: ["text/calendar", "text/x-vcalendar", "text/plain"],
  vcf: ["text/vcard", "text/x-vcard", "text/directory", "text/plain"],
  // an H5P package is a zip archive (h5p.json plus libraries and content);
  // it is stored as-is and unpacked in the browser by h5p-element, never on
  // the server, so the same archive types the office formats use are accepted
  h5p: ["application/zip", "application/x-zip-compressed"],
  // a KMZ (Google Earth) is a zip archive holding a doc.kml and its assets;
  // it is stored as-is and only ever served as a download, so the same
  // archive types are accepted, plus the registered KMZ type
  kmz: [
    "application/vnd.google-earth.kmz",
    "application/zip",
    "application/x-zip-compressed",
  ],
  // any other archive: stored as-is and only ever served as a download, or
  // unpacked by a plugin under the engine's own limits (a SCORM package)
  zip: ["application/zip", "application/x-zip-compressed"],
  css: ["text/css"],
  js: [
    "text/javascript",
    "application/javascript",
    "application/x-javascript",
    "text/ecmascript",
  ],
  svg: ["image/svg+xml"],
  woff: ["font/woff", "application/font-woff"],
  woff2: ["font/woff2", "application/font-woff2"],
  ttf: ["font/ttf", "application/font-sfnt", "application/x-font-ttf"],
  eot: ["application/vnd.ms-fontobject", "application/octet-stream"],
};
const IMAGE_EXTENSIONS = ["jpg", "jpeg", "png", "gif", "webp"];
const MIN_JPEG_QUALITY = 1;
const MAX_JPEG_QUALITY = 100;
const EXECUTABLE_FILE_EXTENSIONS = [
  "php",
  "php3",
  "php4",
  "php5",
  "php7",
  "php8",
  "phtml",
  "phar",
  "phpt",
  "cgi",
  "pl",
  "py",
  "rb",
  "sh",
  "bash",
  "zsh",
  "ksh",
  "csh",
  "tcsh",
  "asp",
  "aspx",
  "jsp",
  "exe",
  "dll",
  "com",
  "bat",
  "cmd",
  "msi",
];

function stripExecutableExtensionPatterns(fileName) {
  if (!fileName || typeof fileName !== "string") {
    return "";
  }
  const parsedName = path.parse(fileName);
  const parts = parsedName.base.split(".");
  if (parts.length <= 1) {
    return parsedName.base;
  }
  const safeParts = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) {
      continue;
    }
    if (i > 0) {
      const normalizedPart = part.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (EXECUTABLE_FILE_EXTENSIONS.includes(normalizedPart)) {
        continue;
      }
    }
    safeParts.push(part);
  }
  if (!safeParts.length) {
    return "";
  }
  const sanitizedBaseName = safeParts.join(".");
  if (parsedName.dir && parsedName.dir !== ".") {
    return path.join(parsedName.dir, sanitizedBaseName);
  }
  return sanitizedBaseName;
}

function normalizeFilenameExtensionCasing(fileName) {
  if (!fileName || typeof fileName !== "string") {
    return "";
  }
  const parsedName = path.parse(fileName);
  if (!parsedName.ext) {
    return fileName;
  }
  const normalizedBaseName = parsedName.name + parsedName.ext.toLowerCase();
  if (parsedName.dir && parsedName.dir !== ".") {
    return path.join(parsedName.dir, normalizedBaseName);
  }
  return normalizedBaseName;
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

function getTemporaryJpegPath(sourcePath) {
  const sourceDirectory = path.dirname(sourcePath);
  const sourceExtension = path.extname(sourcePath);
  const sourceBaseName = path.basename(sourcePath, sourceExtension);
  return path.join(
    sourceDirectory,
    sourceBaseName + "-jpeg-quality-" + Date.now() + sourceExtension,
  );
}

async function applyConfiguredJpegUploadQuality(filePath) {
  let mediaSettings = {};
  try {
    mediaSettings = await readMediaSettings(HAXCMS);
  } catch {
    return;
  }
  if (
    !mediaSettings ||
    typeof mediaSettings !== "object" ||
    Array.isArray(mediaSettings)
  ) {
    return;
  }
  const configuredQuality = normalizeJpegQualityValue(
    mediaSettings.jpegQuality,
  );
  if (configuredQuality === null) {
    return;
  }
  const temporaryPath = getTemporaryJpegPath(filePath);
  try {
    await sharp(filePath)
      .rotate()
      .jpeg({ quality: configuredQuality, mozjpeg: true })
      .toFile(temporaryPath);
    // a photo already saved harder than the setting would only grow; one with
    // metadata is still rewritten, so its location isn't published
    const source = await sharp(filePath).metadata();
    if (
      !source.exif &&
      !source.xmp &&
      !source.iptc &&
      fs.statSync(temporaryPath).size >= fs.statSync(filePath).size
    ) {
      fs.removeSync(temporaryPath);
      return;
    }
    fs.moveSync(temporaryPath, filePath, { overwrite: true });
  } catch (e) {
    if (fs.pathExistsSync(temporaryPath)) {
      fs.removeSync(temporaryPath);
    }
    throw e;
  }
}

// Best-effort image dimension read for the upload response (#3028 / #1541).
// Returns {width, height} for raster images, {0, 0} for non-images / SVG /
// errors so the inline recommendation UI can decide whether to suggest a
// resize without an extra round-trip.
async function readImageDimensions(filePath) {
  try {
    const metadata = await sharp(filePath, { failOn: "none" }).metadata();
    if (
      metadata &&
      metadata.format &&
      String(metadata.format).indexOf("svg") !== 0
    ) {
      return {
        width: typeof metadata.width === "number" ? metadata.width : 0,
        height: typeof metadata.height === "number" ? metadata.height : 0,
      };
    }
  } catch {
    // intentionally ignored
  }
  return { width: 0, height: 0 };
}

function mimeMatchesAllowed(actualMime, allowedMimes) {
  for (let i = 0; i < allowedMimes.length; i++) {
    const allowedMime = String(allowedMimes[i]).toLowerCase();
    if (allowedMime.endsWith("/*")) {
      const prefix = allowedMime.slice(0, -1);
      if (actualMime.startsWith(prefix)) {
        return true;
      }
    } else if (actualMime === allowedMime) {
      return true;
    }
  }
  return false;
}

function readFileSample(filePath, sampleSize = 8192) {
  if (!filePath || !fs.existsSync(filePath)) {
    return Buffer.alloc(0);
  }
  const fileDescriptor = fs.openSync(filePath, "r");
  const sample = Buffer.alloc(sampleSize);
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fileDescriptor, sample, 0, sampleSize, 0);
  } finally {
    fs.closeSync(fileDescriptor);
  }
  return sample.slice(0, bytesRead);
}

function isLikelyTextContent(buffer) {
  if (!buffer || !buffer.length) {
    return false;
  }
  let printableBytes = 0;
  for (let i = 0; i < buffer.length; i++) {
    const value = buffer[i];
    if (value === 0) {
      return false;
    }
    if (value === 9 || value === 10 || value === 13 || value >= 32) {
      printableBytes++;
    }
  }
  return printableBytes / buffer.length >= 0.85;
}

// ISO base media (mp4 / mov / m4a): the file is a run of boxes, each a
// 4 byte big-endian size and a 4 byte type. ftyp is normally first, but
// some cameras and older QuickTime writers put free / wide / skip boxes
// ahead of it, and QuickTime files may have no ftyp at all and start
// with moov or mdat. Walk the leading boxes in the sample to find it.
const ISO_MEDIA_LEADING_BOXES = ["free", "wide", "skip", "pnot", "junk"];
const ISO_MEDIA_HEADLESS_BOXES = ["moov", "mdat"];
function detectIsoMediaType(sample) {
  let offset = 0;
  for (let i = 0; i < 8 && offset + 8 <= sample.length; i++) {
    const size = sample.readUInt32BE(offset);
    const type = sample.toString("ascii", offset + 4, offset + 8);
    if (type === "ftyp") {
      if (offset + 12 > sample.length) {
        return "video/mp4";
      }
      const majorBrand = sample.toString("ascii", offset + 8, offset + 12);
      if (majorBrand === "qt  ") {
        return "video/quicktime";
      }
      if (majorBrand === "M4A " || majorBrand === "M4B ") {
        return "audio/mp4";
      }
      return "video/mp4";
    }
    if (offset === 0 && ISO_MEDIA_HEADLESS_BOXES.includes(type)) {
      return "video/quicktime";
    }
    if (!ISO_MEDIA_LEADING_BOXES.includes(type) || size < 8) {
      return null;
    }
    offset += size;
  }
  return null;
}

// MPEG audio without an ID3 tag starts at a frame header (11 sync bits).
// Some encoders pad the start with zero bytes first, so skip a short run
// of them.
function startsWithMpegAudioFrame(sample) {
  let offset = 0;
  while (offset < sample.length && offset < 4096 && sample[offset] === 0) {
    offset++;
  }
  if (offset + 1 >= sample.length) {
    return false;
  }
  const b0 = sample[offset];
  const b1 = sample[offset + 1];
  return b0 === 0xff && (b1 & 0xe0) === 0xe0;
}

function detectMimeTypeFromContent(filePath) {
  const sample = readFileSample(filePath);
  if (!sample.length) {
    return "application/octet-stream";
  }
  if (
    sample.length >= 3 &&
    sample[0] === 0xff &&
    sample[1] === 0xd8 &&
    sample[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    sample.length >= 8 &&
    sample[0] === 0x89 &&
    sample[1] === 0x50 &&
    sample[2] === 0x4e &&
    sample[3] === 0x47 &&
    sample[4] === 0x0d &&
    sample[5] === 0x0a &&
    sample[6] === 0x1a &&
    sample[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    sample.length >= 6 &&
    sample.toString("ascii", 0, 3) === "GIF" &&
    (sample.toString("ascii", 3, 6) === "87a" ||
      sample.toString("ascii", 3, 6) === "89a")
  ) {
    return "image/gif";
  }
  if (
    sample.length >= 12 &&
    sample.toString("ascii", 0, 4) === "RIFF" &&
    sample.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  if (
    sample.length >= 4 &&
    sample[0] === 0x1a &&
    sample[1] === 0x45 &&
    sample[2] === 0xdf &&
    sample[3] === 0xa3 &&
    sample.toString("utf8").toLowerCase().indexOf("webm") !== -1
  ) {
    return "video/webm";
  }
  const isoMedia = detectIsoMediaType(sample);
  if (isoMedia) {
    return isoMedia;
  }
  if (sample.length >= 3 && sample.toString("ascii", 0, 3) === "ID3") {
    return "audio/mpeg";
  }
  if (startsWithMpegAudioFrame(sample)) {
    return "audio/mpeg";
  }
  if (sample.length >= 5 && sample.toString("ascii", 0, 5) === "%PDF-") {
    return "application/pdf";
  }
  if (
    sample.length >= 4 &&
    sample[0] === 0x50 &&
    sample[1] === 0x4b &&
    (sample[2] === 0x03 || sample[2] === 0x05 || sample[2] === 0x07) &&
    (sample[3] === 0x04 || sample[3] === 0x06 || sample[3] === 0x08)
  ) {
    return "application/zip";
  }
  if (
    sample.length >= 8 &&
    sample[0] === 0xd0 &&
    sample[1] === 0xcf &&
    sample[2] === 0x11 &&
    sample[3] === 0xe0 &&
    sample[4] === 0xa1 &&
    sample[5] === 0xb1 &&
    sample[6] === 0x1a &&
    sample[7] === 0xe1
  ) {
    return "application/x-ole-storage";
  }
  const lowerText = sample.toString("utf8").toLowerCase();
  if (lowerText.indexOf("{\\rtf") === 0 || lowerText.indexOf("{\\rtf") === 1) {
    return "application/rtf";
  }
  if (lowerText.indexOf("<?xml") === 0) {
    return "application/xml";
  }
  if (
    lowerText.indexOf("<!doctype html") !== -1 ||
    lowerText.indexOf("<html") !== -1 ||
    lowerText.indexOf("<body") !== -1
  ) {
    return "text/html";
  }
  if (isLikelyTextContent(sample)) {
    return "text/plain";
  }
  return "application/octet-stream";
}

async function verifyImageContent(filePath) {
  try {
    const imageData = await sharp(filePath).metadata();
    if (!imageData || !imageData.width || !imageData.height) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * The message for a safe file type that Media settings turned off, e.g.
 * ".mp4 uploads are turned off in Media settings". Only called after the
 * name passed the safe allowlist, so the extension is [a-z0-9]. Mirrors
 * haxcms-php HAXCMSFile::formatTurnedOffMessage.
 * @param {string} fileName
 * @returns {string}
 */
function formatTurnedOffMessage(fileName) {
  const extension = path
    .extname(`${fileName || ""}`)
    .replace(/^\.+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return `.${extension} uploads are turned off in Media settings`;
}

/**
 * The refusal for a file whose type this site does not accept. The message
 * names the file's extension and says the site's accepted file types decide
 * it; the data carries the extension and the accepted extensions (from the
 * same checks the upload runs), so the editor can list them. A type outside
 * the safe list keeps the UPLOAD_TYPE_NOT_ALLOWED message code, with the
 * extension and the accepted list as its params; a safe type the Media
 * settings turned off keeps its own message, which names the setting. Same
 * answer as haxcms-php HAXCMSFile::typeRefusalData.
 * @param {string} fileName
 * @param {object} settings readMediaSettings() result
 * @param {string} message the English message (the turned-off message for a
 *   safe format the Media settings turned off)
 * @returns {object} the data of the refusal
 */
function typeRefusalData(fileName, settings, message = "") {
  // the text after the name's last dot ("" for a name with none, or one
  // that only starts with a dot), lower case, letters and digits only
  const base = `${fileName || ""}`.split(/[\\/]/).pop();
  const dot = base.lastIndexOf(".");
  const extension = (dot > 0 ? base.substring(dot + 1) : "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  const acceptedExtensions = uploadLimits(settings).acceptedExtensions;
  if (message) {
    return { message, extension, acceptedExtensions };
  }
  // matched by the UPLOAD_TYPE_NOT_ALLOWED patterns in haxcmsApiCodes.json
  const refusal =
    "File type not allowed: " +
    (extension
      ? "." + extension + " files are"
      : "files with no extension are") +
    " not among this site's accepted file types";
  return {
    message: refusal,
    code: "UPLOAD_TYPE_NOT_ALLOWED",
    params: {
      extension: extension ? "." + extension : "",
      accepted: acceptedExtensions.map((format) => "." + format).join(", "),
    },
    extension,
    acceptedExtensions,
  };
}

async function validateUploadMimeAndContent(filePath, fileName) {
  if (!filePath || !fs.existsSync(filePath)) {
    return {
      valid: false,
      message: "Uploaded file is missing",
    };
  }
  const extension = path.extname(fileName).replace(".", "").toLowerCase();
  if (!extension || !ALLOWED_MIME_BY_EXTENSION[extension]) {
    return {
      valid: false,
      message: "File type not allowed",
    };
  }
  const detectedMime = detectMimeTypeFromContent(filePath);
  if (!detectedMime) {
    return {
      valid: false,
      message: "Unable to determine uploaded file MIME type",
    };
  }
  if (
    !mimeMatchesAllowed(
      detectedMime.toLowerCase(),
      ALLOWED_MIME_BY_EXTENSION[extension],
    )
  ) {
    return {
      valid: false,
      message:
        "Detected MIME type " +
        detectedMime +
        " does not match allowed type for ." +
        extension,
    };
  }
  if (IMAGE_EXTENSIONS.includes(extension)) {
    const isValidImage = await verifyImageContent(filePath);
    if (!isValidImage) {
      return {
        valid: false,
        message: "Invalid image file content",
      };
    }
  }
  return {
    valid: true,
    detectedMime: detectedMime.toLowerCase(),
  };
}
function getBulkImportStagingRootPath() {
  const stagingRoot = path.join(HAXCMS.configDirectory, "tmp", "imports");
  if (!fs.pathExistsSync(stagingRoot)) {
    return null;
  }
  try {
    const resolvedRoot = fs.realpathSync(stagingRoot);
    if (!resolvedRoot) {
      return null;
    }
    return resolvedRoot;
  } catch {
    return null;
  }
}

function isPathWithinRoot(resolvedPath, resolvedRoot) {
  if (!resolvedPath || !resolvedRoot) {
    return false;
  }
  if (resolvedPath === resolvedRoot) {
    return true;
  }
  return resolvedPath.indexOf(resolvedRoot + path.sep) === 0;
}

function isValidBulkImportStagedPath(inputPath) {
  if (typeof inputPath !== "string") {
    return false;
  }
  const normalizedSource = inputPath.trim();
  if (normalizedSource === "" || normalizedSource.indexOf("\0") !== -1) {
    return false;
  }
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(normalizedSource) &&
    !/^[a-zA-Z]:[\\/]/.test(normalizedSource)
  ) {
    return false;
  }
  if (!path.isAbsolute(normalizedSource)) {
    return false;
  }
  if (!fs.pathExistsSync(normalizedSource)) {
    return false;
  }
  // reject symlinks to prevent TOCTOU attacks
  try {
    var lstats = fs.lstatSync(normalizedSource);
    if (lstats.isSymbolicLink()) {
      return false;
    }
  } catch {
    return false;
  }
  let resolvedSource = null;
  try {
    resolvedSource = fs.realpathSync(normalizedSource);
  } catch {
    return false;
  }
  if (!resolvedSource) {
    return false;
  }
  let sourceStats = null;
  try {
    sourceStats = fs.statSync(resolvedSource);
  } catch {
    return false;
  }
  if (!sourceStats || !sourceStats.isFile()) {
    return false;
  }
  const stagingRoot = getBulkImportStagingRootPath();
  if (!stagingRoot) {
    return false;
  }
  return isPathWithinRoot(resolvedSource, stagingRoot);
}

/**
 * Blocked IPv4 ranges as [network, prefixLength]. Compared as packed 32-bit
 * integers (CIDR match), never by string prefix.
 *
 * Security (SEC-SSRF): extends the base list (which covers
 * 0.0.0.0, 127/8, 169.254/16, 10/8, 192.168/16, 172.16/12 and the CGNAT
 * 100.64/10) with "this network" 0/8, IETF protocol assignments 192.0.0/24,
 * benchmarking 198.18/15, the three documentation nets (TEST-NET-1/2/3),
 * multicast 224/4 and reserved 240/4 (which includes limited broadcast
 * 255.255.255.255). Keep this list in parity with PHP SsrfGuard.
 */
const BLOCKED_IPV4_CIDRS = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

/**
 * Parse a strict dotted-quad IPv4 string into an unsigned 32-bit integer.
 * Returns null for anything that is not exactly four decimal octets 0-255
 * (no leading zeros, so octal-looking spellings are not silently accepted).
 */
function ipv4ToInt(ip) {
  if (typeof ip !== "string") {
    return null;
  }
  var parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }
  var value = 0;
  for (var i = 0; i < 4; i++) {
    var part = parts[i];
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) {
      return null;
    }
    var octet = parseInt(part, 10);
    if (octet > 255) {
      return null;
    }
    value = value * 256 + octet;
  }
  return value >>> 0;
}

function ipv4InCidr(ipInt, network, prefixLength) {
  var networkInt = ipv4ToInt(network);
  if (prefixLength === 0) {
    return true;
  }
  var mask = (0xffffffff << (32 - prefixLength)) >>> 0;
  return (ipInt & mask) >>> 0 === (networkInt & mask) >>> 0;
}

/**
 * Check if an IPv4 address is in a private, reserved, loopback, link-local,
 * carrier-grade NAT, documentation, benchmarking, multicast, or
 * cloud-metadata range (see BLOCKED_IPV4_CIDRS).
 *
 * Security (SEC-SSRF): split out from isPrivateOrReservedIP so
 * the embedded-IPv4 IPv6 forms (mapped, compat, NAT64, 6to4) reuse it.
 * Non-string/empty input and digit-and-dot strings that are not a valid
 * dotted quad fail closed (true). Other non-IP strings (hostnames) are not
 * addresses and are left to the caller (false) — resolver output is always a
 * canonical address, so this branch only matters for direct callers.
 */
function isPrivateOrReservedIPv4(ip) {
  if (!ip || typeof ip !== "string") {
    return true;
  }
  var ipInt = ipv4ToInt(ip);
  if (ipInt === null) {
    return /^[0-9.]+$/.test(ip);
  }
  for (var i = 0; i < BLOCKED_IPV4_CIDRS.length; i++) {
    if (ipv4InCidr(ipInt, BLOCKED_IPV4_CIDRS[i][0], BLOCKED_IPV4_CIDRS[i][1])) {
      return true;
    }
  }
  return false;
}

/**
 * Pack a textual IPv6 address into a 16-byte Buffer, or return null if the
 * input is not a valid IPv6 address (including plain IPv4, which has no ':').
 * Handles '::' compression and a trailing dotted-quad group
 * (::ffff:127.0.0.1) so the caller can inspect the canonical bytes.
 *
 * Node has no built-in inet_pton; this parser is the dependency-free
 * equivalent used by isPrivateOrReservedIP to detect IPv4-mapped and
 * IPv4-compatible forms by their 12-byte prefix regardless of whether the
 * embedded IPv4 is written as a dotted-quad or as hex groups.
 */
function ipv6ToBuffer(ip) {
  if (!ip || typeof ip !== "string" || ip.indexOf(":") === -1) {
    return null;
  }
  var idx = ip.indexOf("::");
  var leftPart = "";
  var rightPart = "";
  if (idx === -1) {
    leftPart = ip;
  } else {
    // at most one '::' is allowed
    if (ip.indexOf("::", idx + 1) !== -1) {
      return null;
    }
    leftPart = ip.slice(0, idx);
    rightPart = ip.slice(idx + 2);
  }
  var left = leftPart === "" ? [] : leftPart.split(":");
  var right = rightPart === "" ? [] : rightPart.split(":");
  // a trailing dotted-quad group occupies 2 group slots but is 1 array element
  var hasDotted =
    right.length > 0 && right[right.length - 1].indexOf(".") !== -1;
  var groupCount = left.length + right.length + (hasDotted ? 1 : 0);
  if (idx === -1) {
    if (groupCount !== 8) {
      return null;
    }
  } else if (groupCount > 8) {
    return null;
  }
  var groups = left.slice();
  if (idx !== -1) {
    var fill = 8 - groupCount;
    for (var f = 0; f < fill; f++) {
      groups.push("0");
    }
  }
  for (var r = 0; r < right.length; r++) {
    groups.push(right[r]);
  }
  var out = Buffer.alloc(16);
  var bytePos = 0;
  for (var i = 0; i < groups.length; i++) {
    var g = groups[i];
    if (g === "") {
      return null;
    }
    if (g.indexOf(".") !== -1) {
      // dotted-quad must be the last 4 bytes (groups 6+7)
      if (bytePos !== 12) {
        return null;
      }
      var octets = g.split(".");
      if (octets.length !== 4) {
        return null;
      }
      for (var j = 0; j < 4; j++) {
        var ov = parseInt(octets[j], 10);
        if (isNaN(ov) || ov < 0 || ov > 255 || String(ov) !== octets[j]) {
          return null;
        }
        out[bytePos + j] = ov;
      }
      bytePos += 4;
    } else {
      if (bytePos >= 16) {
        return null;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) {
        return null;
      }
      var n = parseInt(g, 16);
      out[bytePos] = (n >> 8) & 0xff;
      out[bytePos + 1] = n & 0xff;
      bytePos += 2;
    }
  }
  if (bytePos !== 16) {
    return null;
  }
  return out;
}

/**
 * Test whether a packed 16-byte IPv6 address falls inside prefix/prefixLength
 * (prefix is also a packed 16-byte Buffer). Pure byte/bit comparison.
 */
function ipv6InCidr(packed, prefix, prefixLength) {
  var fullBytes = Math.floor(prefixLength / 8);
  for (var i = 0; i < fullBytes; i++) {
    if (packed[i] !== prefix[i]) {
      return false;
    }
  }
  var remainingBits = prefixLength % 8;
  if (remainingBits === 0) {
    return true;
  }
  var mask = (0xff << (8 - remainingBits)) & 0xff;
  return (packed[fullBytes] & mask) === (prefix[fullBytes] & mask);
}

// Security (SEC-SSRF): blocked IPv6 ranges (CIDR on packed bytes). Keep in
// parity with PHP SsrfGuard. ::/128 and ::1/128 are matched separately above
// the table in isPrivateOrReservedIP.
const BLOCKED_IPV6_CIDRS = [
  [ipv6ToBuffer("fc00::"), 7],
  [ipv6ToBuffer("fe80::"), 10],
  [ipv6ToBuffer("ff00::"), 8],
  [ipv6ToBuffer("100::"), 64],
  [ipv6ToBuffer("64:ff9b:1::"), 48],
];
const IPV6_MAPPED_PREFIX = ipv6ToBuffer("::ffff:0:0");
const IPV6_COMPAT_PREFIX = ipv6ToBuffer("::");
const IPV6_NAT64_PREFIX = ipv6ToBuffer("64:ff9b::");
const IPV6_6TO4_PREFIX = ipv6ToBuffer("2002::");

/**
 * Check if an IP address is in a private, reserved, loopback, link-local,
 * cloud-metadata, or carrier-grade NAT range.
 *
 * Security (SEC-SSRF): normalizes IPv4-mapped
 * (::ffff:0:0/96) and IPv4-compatible (::/96) IPv6 addresses to their
 * embedded IPv4 form before checking. dns.lookup(..., {all:true}) returns
 * mapped/compat addresses verbatim, and an attacker-published AAAA record
 * (or a literal IP in a URL) of ::ffff:7f00:1 / ::ffff:a9fe:a9fe would
 * otherwise bypass the check and reach loopback/internal/metadata targets.
 *
 * A text-based match that only recognizes the dotted-quad spelling
 * (::ffff:127.0.0.1) and feeds substr to isPrivateOrReservedIPv4 matches
 * no private prefix for the hex spelling (::ffff:7f00:1 -> "7f00:1"). The
 * packed-byte approach canonicalizes every equivalent spelling to the same 16
 * bytes via ipv6ToBuffer, then decodes the trailing 4 bytes (inet_ntop
 * equivalent) and re-checks. The prefix test (bytes 0-9 zero + bytes 10-11 =
 * 0xffff for mapped; bytes 0-11 zero for compat) avoids touching legitimate
 * public v6 like 2001:db8::1.2.3.4, whose trailing 4 bytes happen to look
 * like an IPv4 address but whose prefix is not the mapped/compat prefix.
 * Mirrors PHP SsrfGuard::isPrivateOrReservedIP so both backends share the
 * same posture.
 */
function isPrivateOrReservedIP(ip) {
  if (!ip || typeof ip !== "string") {
    return true;
  }
  // Security (SEC-SSRF): drop an RFC 4007 zone index (fe80::1%eth0) before
  // packing so scoped link-local addresses cannot fall through to the IPv4
  // branch unrecognised.
  var zoneIndex = ip.indexOf("%");
  var packed = ipv6ToBuffer(
    zoneIndex > 0 && ip.indexOf(":") !== -1 ? ip.slice(0, zoneIndex) : ip,
  );
  if (packed) {
    // IPv6 unspecified (::) and loopback (::1) — matched on packed bytes so
    // every equivalent spelling (::, ::0001, 0:0:0:0:0:0:0:1, ::0.0.0.1) is
    // caught, not just the canonical text forms.
    var allZero = true;
    for (var z = 0; z < 16; z++) {
      if (packed[z] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      return true;
    }
    var isLoopback = true;
    for (var l = 0; l < 15; l++) {
      if (packed[l] !== 0) {
        isLoopback = false;
        break;
      }
    }
    if (isLoopback && packed[15] === 1) {
      return true;
    }
    // Security (SEC-SSRF): every remaining IPv6 rule is a CIDR match on the
    // packed bytes, never a textual prefix (the previous 'fe80' string test
    // missed fe90::-febf:: inside fe80::/10 and every non-canonical spelling).
    // Fully blocked ranges: fc00::/7 unique-local, fe80::/10 link-local,
    // ff00::/8 multicast, 100::/64 discard-only, 64:ff9b:1::/48 local-use
    // NAT64 (RFC 8215; not globally routable and its IPv4 position depends on
    // the operator's prefix length, so the whole /48 is refused).
    for (var b = 0; b < BLOCKED_IPV6_CIDRS.length; b++) {
      if (
        ipv6InCidr(packed, BLOCKED_IPV6_CIDRS[b][0], BLOCKED_IPV6_CIDRS[b][1])
      ) {
        return true;
      }
    }
    // Ranges that embed an IPv4 address: decode it and apply the IPv4 rules.
    //   ::ffff:0:0/96   IPv4-mapped           -> bytes 12-15
    //   ::/96           IPv4-compatible       -> bytes 12-15 (deprecated)
    //   64:ff9b::/96    well-known NAT64      -> bytes 12-15 (RFC 6052)
    //   2002::/16       6to4                  -> bytes 2-5   (RFC 3056)
    // The /96 prefix tests avoid touching legitimate public v6 like
    // 2001:db8::1.2.3.4, whose trailing 4 bytes merely look like an IPv4.
    if (
      ipv6InCidr(packed, IPV6_MAPPED_PREFIX, 96) ||
      ipv6InCidr(packed, IPV6_COMPAT_PREFIX, 96) ||
      ipv6InCidr(packed, IPV6_NAT64_PREFIX, 96)
    ) {
      return isPrivateOrReservedIPv4(
        packed[12] + "." + packed[13] + "." + packed[14] + "." + packed[15],
      );
    }
    if (ipv6InCidr(packed, IPV6_6TO4_PREFIX, 16)) {
      return isPrivateOrReservedIPv4(
        packed[2] + "." + packed[3] + "." + packed[4] + "." + packed[5],
      );
    }
    // any other IPv6 is treated as a public v6 address
    return false;
  }
  // not IPv6 -> treat as IPv4
  return isPrivateOrReservedIPv4(ip);
}

/**
 * Validate that a URL does not resolve to an internal/private/metadata IP.
 * Returns true if the URL is safe to fetch, false otherwise.
 *
 * Security (SEC-SSRF): checks ALL resolved DNS records (not just the
 * first) so a hostname that round-robins to an internal address is rejected.
 * Matches safeFetch.js assertUrlNotSSRF behavior; the hardened
 * isPrivateOrReservedIP predicate is shared by both paths.
 */
async function validateUrlNotSSRF(urlString) {
  var parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return false;
  }
  var protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") {
    return false;
  }
  var hostname = parsed.hostname;
  if (!hostname) {
    return false;
  }
  try {
    var records = await dns.promises.lookup(hostname, { all: true });
    if (!records || records.length === 0) {
      return false;
    }
    for (var i = 0; i < records.length; i++) {
      if (isPrivateOrReservedIP(records[i].address)) {
        return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

// a site object
class HAXCMSFile {
  /**
   * Save file into this site, optionally updating reference inside the page
   */
  async save(tmpFile, site, _page = null, imageOps = null, subfolder = "") {
    var returnData = {};
    // check for a file upload
    if (tmpFile["path"]) {
      // get contents of the file if it was uploaded into a variable
      let filedata = tmpFile["path"];
      const isBulkImport = !!tmpFile["bulk-import"];
      // optional subfolder under files/ (e.g. 'decks/mydeck') so callers like
      // importPptxDeck can target a nested collection while still getting
      // extension/MIME validation, sanitization, and collision-safe renaming.
      // strip leading/trailing slashes so the join is predictable.
      var subfolderPart = "";
      if (subfolder && typeof subfolder === "string") {
        // Security: subfolder must stay under files/ (no `..`, no absolute)
        if (isUnsafeRelativePath(subfolder)) {
          return {
            status: 500,
            data: { message: "Invalid subfolder" },
          };
        }
        subfolderPart = subfolder.replace(/^\/+|\/+$/g, "");
        if (subfolderPart) {
          subfolderPart = subfolderPart + "/";
        }
      }
      let pathPart = site.siteDirectory + "/files/" + subfolderPart;
      // ensure this path exists (recursive handles nested subfolders)
      if (!fs.existsSync(pathPart)) {
        fs.mkdirSync(pathPart, { recursive: true });
      }
      let incomingName = "";
      if (tmpFile.originalname) {
        incomingName = tmpFile.originalname;
      } else if (tmpFile.name) {
        incomingName = tmpFile.name;
      }
      let sanitizedIncomingName = normalizeFilenameExtensionCasing(
        stripExecutableExtensionPatterns(incomingName),
      );
      // ensure file is an image, video, docx, pdf, etc. of safe file types to allow uploading
      if (
        !sanitizedIncomingName ||
        !ALLOWED_UPLOAD_EXTENSION_PATTERN.test(sanitizedIncomingName)
      ) {
        return {
          status: 500,
          // named by the name it was sent with: the extension the person
          // chose, before executable parts are taken off
          data: typeRefusalData(incomingName, await readMediaSettings(HAXCMS)),
        };
      }
      // haxtheweb/issues#3054: the media settings' accepted formats narrow
      // the safe list above (an operator can turn off, say, csv uploads);
      // say so, so a refused upload is not mistaken for an unsafe file
      if (
        !isUploadFormatAccepted(
          await readMediaSettings(HAXCMS),
          path.extname(sanitizedIncomingName),
        )
      ) {
        return {
          status: 500,
          data: typeRefusalData(
            sanitizedIncomingName,
            await readMediaSettings(HAXCMS),
            formatTurnedOffMessage(sanitizedIncomingName),
          ),
        };
      }
      // Security (SEC-UPLOAD, SEC-DOS): enforce the configured maxUploadSizeMb as an
      // app-layer cap. multer's boot-time fileSize limit (1GB) is a separate
      // hard cap; this enforces the site's configured limit (if smaller) using
      // the multer-reported tmpFile.size. The remote-download path is checked
      // separately after the download completes.
      // The limit is effectiveUploadLimitMb: the setting, or its default
      // when unset, never above the server's own cap; the files list reports
      // the same number (haxtheweb/issues#3542 A13).
      if (typeof tmpFile["size"] === "number" && tmpFile["size"] > 0) {
        var limitMb = null;
        try {
          limitMb = effectiveUploadLimitMb(await readMediaSettings(HAXCMS));
        } catch {
          // intentionally ignored
        }
        if (limitMb !== null && tmpFile["size"] > limitMb * 1024 * 1024) {
          return {
            status: 413,
            data: {
              message:
                "File exceeds the maximum upload size of " + limitMb + "MB",
            },
          };
        }
      }
      // Bulk import: preserve the directory tree encoded in the incoming name
      // (e.g. 'files/assets/x.png' or 'assets/x.png'), mirroring PHP HAXCMSFile
      // save() dirname handling so Gitbook/Notion sub-folder image keys round-
      // trip correctly instead of being flattened to 'files/assets-x.png'.
      // Security (SEC-UPLOAD, SEC-PATH): reject traversal/null-byte/absolute dirnames so a
      // crafted upload name cannot write outside the site files dir. Non-bulk
      // imports keep the legacy flatten-slashes sanitization below.
      var importDirnamePart = "";
      if (isBulkImport) {
        var importNameRelative = String(incomingName).replace(/files\//g, "");
        var importParsed = path.parse(importNameRelative);
        var importDir = importParsed.dir;
        var importDirNorm = String(importDir).replace(/\\/g, "/");
        if (
          String(importDir).indexOf("\0") !== -1 ||
          importDirNorm.indexOf("..") !== -1 ||
          (importDir !== "" &&
            importDir !== "." &&
            importDirNorm.charAt(0) === "/")
        ) {
          return {
            status: 500,
            data: { message: "Invalid bulk import path" },
          };
        }
        if (importDir !== "" && importDir !== ".") {
          importDirnamePart = importDirNorm + "/";
          var nestedDir = path.join(pathPart, importDirnamePart);
          if (!fs.existsSync(nestedDir)) {
            fs.mkdirSync(nestedDir, { recursive: true });
          }
        }
      }
      // For bulk import the directory tree is preserved via importDirnamePart
      // above; sanitize only the basename. For non-bulk imports, keep the
      // legacy flatten-slashes sanitization of the full incoming name.
      var sanitizeBaseName = isBulkImport
        ? path.basename(sanitizedIncomingName)
        : sanitizedIncomingName;
      let newFilename = sanitizeBaseName
        .replace(/[/\\?%*:|"<>]/g, "-")
        .replace(/\s+/g, "-");
      // The write directory for the sanitized basename: the nested bulk-import
      // dir when present, otherwise the flat files/ (subfolderPart) dir.
      var collisionDir = importDirnamePart
        ? path.join(pathPart, importDirnamePart)
        : pathPart;
      const { name, ext } = path.parse(newFilename);
      let counter = 1;
      while (fs.existsSync(path.join(collisionDir, newFilename))) {
        newFilename = `${name}_${counter}${ext}`;
        counter++;
      }
      // relative path (from site root) used in the response file object and the
      // uuid/datastore records so callers learn the exact location, including
      // any subfolder / bulk-import nested dir / collision suffix
      var fileRelativePath =
        "files/" + subfolderPart + importDirnamePart + newFilename;
      let sourcePath = filedata;
      let remoteDownloadPath = null;
      if (isBulkImport && !isValidBulkImportStagedPath(filedata)) {
        return {
          status: 500,
          data: {
            message: "Invalid bulk import source",
          },
        };
      }
      if (
        !isBulkImport &&
        (filedata.startsWith("https://") || filedata.startsWith("http://"))
      ) {
        // SSRF guard: block requests to internal/private/metadata IPs
        var isUrlSafe = await validateUrlNotSSRF(filedata);
        if (!isUrlSafe) {
          return {
            status: 500,
            data: {
              message: "URL target is not allowed",
            },
          };
        }
        remoteDownloadPath = path.join(
          HAXCMS.configDirectory,
          "tmp",
          "haxcms-upload-" + Date.now() + "-" + crypto.randomUUID(),
        );
        // Security (SEC-SSRF): enforce maxUploadSizeMb while streaming (the
        // download is aborted as soon as it crosses the cap) rather than only
        // after the whole body has landed on disk.
        var dlStreamCapMb = null;
        try {
          var dlCapSettings = await readMediaSettings(HAXCMS);
          if (
            dlCapSettings &&
            typeof dlCapSettings.maxUploadSizeMb === "number" &&
            dlCapSettings.maxUploadSizeMb > 0
          ) {
            dlStreamCapMb = dlCapSettings.maxUploadSizeMb;
          }
        } catch {
          // intentionally ignored
        }
        try {
          try {
            await downloadAndSaveFile(filedata, remoteDownloadPath, {
              maxBytes: dlStreamCapMb ? dlStreamCapMb * 1024 * 1024 : undefined,
            });
          } catch (dlErr) {
            if (dlErr && dlErr.code === "SSRF_TOO_LARGE") {
              return {
                status: 500,
                data: {
                  message: dlStreamCapMb
                    ? "Downloaded file exceeds the maximum upload size of " +
                      dlStreamCapMb +
                      "MB"
                    : "Downloaded file exceeds the maximum allowed size",
                },
              };
            }
            throw dlErr;
          }
          sourcePath = remoteDownloadPath;
          // Security (SEC-UPLOAD, SEC-DOS): enforce the configured maxUploadSizeMb on
          // the downloaded file so URL imports cannot bypass the size cap.
          try {
            var dlStats = fs.statSync(remoteDownloadPath);
            var dlSizeSettings = await readMediaSettings(HAXCMS);
            if (
              dlSizeSettings &&
              typeof dlSizeSettings.maxUploadSizeMb === "number" &&
              dlSizeSettings.maxUploadSizeMb > 0
            ) {
              var dlMaxBytes = dlSizeSettings.maxUploadSizeMb * 1024 * 1024;
              if (dlStats.size > dlMaxBytes) {
                fs.removeSync(remoteDownloadPath);
                return {
                  status: 500,
                  data: {
                    message:
                      "Downloaded file exceeds the maximum upload size of " +
                      dlSizeSettings.maxUploadSizeMb +
                      "MB",
                  },
                };
              }
            }
          } catch {
            // intentionally ignored
          }
        } catch (err) {
          console.warn(err);
          return {
            status: 500,
            data: {
              message: "Failed to download remote file source",
            },
          };
        }
      }
      const mimeValidation = await validateUploadMimeAndContent(
        sourcePath,
        newFilename,
      );
      if (!mimeValidation.valid) {
        if (remoteDownloadPath && fs.existsSync(remoteDownloadPath)) {
          fs.removeSync(remoteDownloadPath);
        }
        return {
          status: 500,
          data: {
            message: mimeValidation.message,
          },
        };
      }
      const detectedMimeType = mimeValidation.detectedMime;
      let fullpath = path.join(collisionDir, newFilename);
      // TOCTOU defense: verify bulk import source is not a symlink right before move
      if (isBulkImport) {
        try {
          var preMoveStats = fs.lstatSync(sourcePath);
          if (preMoveStats.isSymbolicLink()) {
            return {
              status: 500,
              data: {
                message: "Bulk import source replaced with symlink",
              },
            };
          }
        } catch {
          return {
            status: 500,
            data: {
              message: "Unable to verify bulk import source",
            },
          };
        }
      }
      try {
        fs.moveSync(sourcePath, fullpath);
      } catch (err) {
        console.warn(err);
        coreLog.writeFailed("saving the upload to", fullpath, err);
        return {
          status: 500,
          data: {
            message: "Unable to save file to target location",
          },
        };
      }
      if (detectedMimeType === "image/jpeg") {
        try {
          await applyConfiguredJpegUploadQuality(fullpath);
        } catch (e) {
          console.warn(e);
        }
      }
      //@todo make a way of defining these as returns as well as number to take
      // specialized support for images to do scale and crop stuff automatically
      if (
        ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(
          detectedMimeType,
        )
      ) {
        // ensure folders exist
        // @todo comment this all in once we have a better way of doing it
        // front end should dictate stuff like this happening and probably
        // can actually accomplish much of it on its own
        /*try {
            fs.mkdir(path + 'scale-50');
            fs.mkdir(path + 'crop-sm');
        } catch (IOExceptionInterface exopenapiception) {
            echo "An error occurred while creating your directory at " +
                exception.getPath();
        }
        image = new ImageResize(fullpath);
        image
            .scale(50)
            .save(path + 'scale-50/' + upload['name'])
            .crop(100, 100)
            .save(path + 'crop-sm/' + upload['name']);*/
        // fake the file object creation stuff from CMS land
        returnData = {
          file: {
            path: fileRelativePath,
            fullUrl: buildFilePublicUrl(site, fileRelativePath),
            url: fileRelativePath,
            type: detectedMimeType,
            name: newFilename,
            size: tmpFile["size"],
          },
        };
      } else {
        // fake the file object creation stuff from CMS land
        returnData = {
          file: {
            path: fileRelativePath,
            fullUrl: buildFilePublicUrl(site, fileRelativePath),
            url: fileRelativePath,
            type: detectedMimeType,
            name: newFilename,
            size: tmpFile["size"],
          },
        };
      }
      // #3043: page.metadata.files is now rebuilt by page save from a
      // content path-scan, so upload NO LONGER appends to it. The file
      // record is upserted into files.json below so the uuid is stable
      // and O(1)-lookupable.
      // perform scale / crop operations if requested
      if (imageOps != null) {
        switch (imageOps) {
          case "thumbnail":
            await sharp(fullpath)
              .metadata()
              .then(({ width: _width }) =>
                sharp(fullpath)
                  .resize({
                    width: 250,
                    height: 250,
                    fit: sharp.fit.cover,
                    position: sharp.strategy.entropy,
                  })
                  .toFile(fullpath),
              );
            break;
        }
      }
      // Enrich the file record with a deterministic uuid (matches the v1
      // list/get records so the file can be operated on immediately via
      // @site/updateFileByUuid) and, for images, pixel dimensions used by
      // the inline post-upload recommendation UI (#3028 / #1541). Use the
      // actual on-disk size so the uuid agrees with listFiles' stat-based
      // uuid even after jpeg quality re-encoding or an in-place imageOps
      // transform changed the byte count.
      try {
        let onDiskSize = tmpFile["size"] || 0;
        if (fs.existsSync(fullpath)) {
          const onDiskStats = fs.statSync(fullpath);
          if (onDiskStats && typeof onDiskStats.size === "number") {
            onDiskSize = onDiskStats.size;
          }
        }
        returnData.file.uuid = getDeterministicFileUuid(
          site,
          fileRelativePath,
          onDiskSize,
        );
        const dims = await readImageDimensions(fullpath);
        returnData.file.width = dims.width;
        returnData.file.height = dims.height;
      } catch {
        // best-effort enrichment; never block an otherwise-successful upload
      }
      // #3043: upsert the file record into the per-site files.json datastore
      // so the uuid is stable across size changes and O(1)-lookupable. Only
      // for real site uploads (site has a manifest), not system/user/tmp.
      if (site && site.manifest) {
        try {
          const fileApiPath = fileRelativePath;
          const dataStore = new FilesDataStore(site);
          const storeRecord =
            await dataStore.buildFileRecordFromDisk(fileApiPath);
          if (storeRecord) {
            dataStore.upsertRecord(storeRecord);
            // the one the index keeps: another file can hold the first choice
            returnData.file.uuid = storeRecord.uuid;
          }
        } catch {
          // best-effort; never block an otherwise-successful upload
        }
      }
      return {
        status: 200,
        data: returnData,
      };
    }
  }
}

// Security (SEC-SSRF): total time allowed for a remote "file from URL"
// download. Generous because the byte cap below can be as large as the
// configured maxUploadSizeMb; previously there was no timeout at all.
const REMOTE_DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Download a remote URL to filepath.
 *
 * Security (SEC-SSRF): previously save() ran validateUrlNotSSRF and then a
 * raw axios GET, which re-resolved the hostname after the check (DNS-rebinding
 * window) and streamed an unbounded body. The pre-check in save() is kept for
 * its error message, but the fetch itself now goes through safeFetchToFile. safeFetchToFile pins the TCP connection to the
 * validated IP, streams to disk with a byte cap (options.maxBytes, default
 * the safeFetch 20 MB cap), applies a timeout, rejects non-2xx, and deletes
 * the partial file on any error. Redirects are still not followed
 * (parity with PHP SsrfGuard max_redirects=0).
 */
async function downloadAndSaveFile(url, filepath, options) {
  // lazy require: safeFetch.js requires this module (isPrivateOrReservedIP)
  const { safeFetchToFile } = require("./safeFetch.js");
  const opts = options || {};
  fs.ensureDirSync(path.dirname(filepath));
  return await safeFetchToFile(url, filepath, {
    maxBytes: opts.maxBytes,
    maxRedirects: 0,
    timeoutMs: opts.timeoutMs || REMOTE_DOWNLOAD_TIMEOUT_MS,
  });
}

HAXCMSFile.stripExecutableExtensionPatterns = stripExecutableExtensionPatterns;
HAXCMSFile.normalizeFilenameExtensionCasing = normalizeFilenameExtensionCasing;
HAXCMSFile.isValidBulkImportStagedPath = isValidBulkImportStagedPath;
HAXCMSFile.getBulkImportStagingRootPath = getBulkImportStagingRootPath;
HAXCMSFile.isPathWithinRoot = isPathWithinRoot;
HAXCMSFile.isPrivateOrReservedIP = isPrivateOrReservedIP;
HAXCMSFile.validateUrlNotSSRF = validateUrlNotSSRF;
HAXCMSFile.downloadAndSaveFile = downloadAndSaveFile;
HAXCMSFile.mimeMatchesAllowed = mimeMatchesAllowed;
// The HTTP status for a save() failure, from its message. A file the caller
// sent that is refused for what it is (its type, its content, where it was
// asked to go) is the caller's to fix: 400; one refused for its size is 413
// (Content Too Large). Anything else (a write that failed, a source that
// could not be checked) stays a 500.
// Mirrors haxcms-php HAXCMSFile::uploadRejectionStatus.
const UPLOAD_REJECTION_PATTERNS = [
  /^File type not allowed(?:: .+)?$/,
  /^\.[a-z0-9]+ uploads are turned off in Media settings$/,
  /^Detected MIME type .+ does not match allowed type for \..+$/,
  /^Unable to determine uploaded file MIME type$/,
  /^Invalid image file content$/,
  /^Invalid subfolder$/,
  /^Invalid upload source$/,
  /^File exceeds the maximum upload size of .+$/,
];
const UPLOAD_TOO_LARGE_PATTERN = /^File exceeds the maximum upload size of .+$/;
function uploadRejectionStatus(message) {
  const text = typeof message === "string" ? message : "";
  if (UPLOAD_TOO_LARGE_PATTERN.test(text)) {
    return 413;
  }
  for (let i = 0; i < UPLOAD_REJECTION_PATTERNS.length; i++) {
    if (UPLOAD_REJECTION_PATTERNS[i].test(text)) {
      return 400;
    }
  }
  return 500;
}
HAXCMSFile.uploadRejectionStatus = uploadRejectionStatus;
HAXCMSFile.formatTurnedOffMessage = formatTurnedOffMessage;
HAXCMSFile.typeRefusalData = typeRefusalData;
HAXCMSFile.detectMimeTypeFromContent = detectMimeTypeFromContent;
HAXCMSFile.ALLOWED_MIME_BY_EXTENSION = ALLOWED_MIME_BY_EXTENSION;
HAXCMSFile.IMAGE_EXTENSIONS = IMAGE_EXTENSIONS;
module.exports = HAXCMSFile;
