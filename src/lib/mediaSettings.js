const path = require("path");
const EntityRegistry = require("./EntityRegistry.js");
const ConfigStorage = require("./ConfigStorage.js");

const MIN_JPEG_QUALITY = 1;
const MAX_JPEG_QUALITY = 100;
const MIN_UPLOAD_SIZE_MB = 1;
const MAX_UPLOAD_SIZE_MB = 10240;
const DEFAULT_JPEG_QUALITY = 80;
// Security: 256 MB default upload cap (was 1 GB). Operators can raise it via
// settings/media.json (maxUploadSizeMb, up to MAX_UPLOAD_SIZE_MB) when a
// deployment really needs larger media files.
const DEFAULT_MAX_UPLOAD_SIZE_MB = 256;
// haxtheweb/issues#3054: every format HAXcms can safely store (the
// HAXCMSFile upload allowlist). acceptedFormats narrows uploads within this
// list; a format outside it is never accepted, whatever the setting says.
const SAFE_UPLOAD_FORMATS = [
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
  "ics",
  "vcf",
  "h5p",
  "kmz",
  "zip",
];
const DEFAULT_ACCEPTED_FORMATS = SAFE_UPLOAD_FORMATS.join(",");
// The one upload allowlist as a file-name test. Every route that writes into
// files/ (direct upload, build.files bulk import, importers, remote staging)
// uses this, so the list lives in one place. Built only from the fixed
// [a-z0-9] tokens above, never from input.
const SAFE_UPLOAD_EXTENSION_REGEX = new RegExp(
  "\\.(" + SAFE_UPLOAD_FORMATS.join("|") + ")$",
  "i",
);
// Earlier releases stored or showed an images-only list while the setting
// was not yet applied to uploads, so a saved list made only of these formats
// that was never confirmed as a choice (acceptedFormatsChosen) means "not
// chosen" and reads as the default, instead of suddenly blocking documents
// and media. A list saved from now on is marked chosen and kept as given.
const LEGACY_IMAGE_FORMATS = ["jpg", "jpeg", "png", "gif", "webp", "svg"];
const DEFAULT_MEDIA_SETTINGS = {
  jpegQuality: DEFAULT_JPEG_QUALITY,
  maxUploadSizeMb: DEFAULT_MAX_UPLOAD_SIZE_MB,
  acceptedFormats: DEFAULT_ACCEPTED_FORMATS,
};

function getMediaSettingsFilePath(haxcms) {
  const configDirectory =
    haxcms &&
    typeof haxcms.configDirectory === "string" &&
    haxcms.configDirectory
      ? haxcms.configDirectory
      : path.join(process.cwd(), "_config");
  return path.join(configDirectory, "settings", "media.json");
}

function normalizeJpegQuality(value) {
  if (value === null || typeof value === "undefined" || value === "") {
    return null;
  }
  const parsedValue = parseInt(value, 10);
  if (Number.isNaN(parsedValue)) {
    return null;
  }
  if (parsedValue < MIN_JPEG_QUALITY) {
    return MIN_JPEG_QUALITY;
  }
  if (parsedValue > MAX_JPEG_QUALITY) {
    return MAX_JPEG_QUALITY;
  }
  return parsedValue;
}
function normalizeMaxUploadSizeMb(value) {
  if (value === null || typeof value === "undefined" || value === "") {
    return null;
  }
  const parsedValue = parseInt(value, 10);
  if (Number.isNaN(parsedValue)) {
    return null;
  }
  if (parsedValue < MIN_UPLOAD_SIZE_MB) {
    return MIN_UPLOAD_SIZE_MB;
  }
  if (parsedValue > MAX_UPLOAD_SIZE_MB) {
    return MAX_UPLOAD_SIZE_MB;
  }
  return parsedValue;
}
function normalizeAcceptedFormats(value) {
  if (value === null || typeof value === "undefined") {
    return null;
  }
  let candidates = [];
  if (Array.isArray(value)) {
    candidates = value;
  } else if (typeof value === "string") {
    candidates = value.split(",");
  } else {
    return null;
  }
  const seen = {};
  const normalized = [];
  for (let i = 0; i < candidates.length; i++) {
    const format = `${candidates[i] || ""}`
      .trim()
      .toLowerCase()
      .replace(/^\.+/, "");
    if (!format || !/^[a-z0-9]+$/.test(format) || seen[format]) {
      continue;
    }
    seen[format] = true;
    normalized.push(format);
  }
  if (normalized.length === 0) {
    return null;
  }
  return normalized.join(",");
}

function normalizeMediaSettings(input = {}) {
  const source =
    input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const normalized = {
    jpegQuality: normalizeJpegQuality(source.jpegQuality),
    maxUploadSizeMb: normalizeMaxUploadSizeMb(source.maxUploadSizeMb),
    acceptedFormats: normalizeAcceptedFormats(source.acceptedFormats),
  };
  // kept only alongside a list, and only when true
  if (
    normalized.acceptedFormats !== null &&
    source.acceptedFormatsChosen === true
  ) {
    normalized.acceptedFormatsChosen = true;
  }
  return normalized;
}

/**
 * Whether a saved acceptedFormats value is a list left over from before the
 * setting applied to uploads: only image formats, never confirmed as a
 * choice. Such a list reads as the default (haxtheweb/issues#3488).
 * @param {object} source saved media settings
 * @returns {boolean}
 */
function isUnchosenImagesOnlyList(source) {
  if (!source || source.acceptedFormatsChosen === true) {
    return false;
  }
  const normalized = normalizeAcceptedFormats(source.acceptedFormats);
  if (normalized === null) {
    return false;
  }
  return normalized
    .split(",")
    .every((format) => LEGACY_IMAGE_FORMATS.indexOf(format) !== -1);
}

// haxtheweb/issues#3508: the most the app itself accepts per upload, in MB
// (multer's fileSize cap in app.js). HAXCMS_UPLOAD_LIMIT ("50mb", "1gb")
// names a lower limit set in front of the app (a proxy), when there is one.
const APP_UPLOAD_LIMIT_MB = 1024;

/**
 * A size like "50mb", "1gb", "512kb", "100M" or "1048576" (bytes) in MB,
 * or null when it can't be read.
 */
function sizeToMb(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const match = /^(\d+)\s*([kmg]?)b?$/i.exec(String(value).trim());
  if (!match) {
    return null;
  }
  const n = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  if (unit === "g") {
    return n * 1024;
  }
  if (unit === "m") {
    return n;
  }
  if (unit === "k") {
    return Math.floor(n / 1024);
  }
  return Math.floor(n / (1024 * 1024));
}

/**
 * The largest upload the server accepts, in MB: HAXCMS_UPLOAD_LIMIT when it
 * is set and lower, otherwise the app's own cap. A Media setting above this
 * can never be met, so saving caps it here and Status warns about it. Same
 * as haxcms-php HAXCMSMediaSettingsService::serverUploadLimitMb.
 */
function serverUploadLimitMb() {
  const configured = sizeToMb(process.env.HAXCMS_UPLOAD_LIMIT || "");
  if (configured !== null && configured > 0) {
    return Math.max(
      MIN_UPLOAD_SIZE_MB,
      Math.min(configured, APP_UPLOAD_LIMIT_MB),
    );
  }
  return APP_UPLOAD_LIMIT_MB;
}

/** A maxUploadSizeMb value lowered to what the server accepts. */
function capToServerLimit(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return value;
  }
  return Math.min(value, serverUploadLimitMb());
}

function getEffectiveMediaSettings(settings = {}) {
  const source =
    settings && typeof settings === "object" && !Array.isArray(settings)
      ? settings
      : {};
  return {
    jpegQuality:
      source.jpegQuality == null ? DEFAULT_JPEG_QUALITY : source.jpegQuality,
    maxUploadSizeMb:
      source.maxUploadSizeMb == null
        ? DEFAULT_MAX_UPLOAD_SIZE_MB
        : source.maxUploadSizeMb,
    acceptedFormats:
      source.acceptedFormats == null || isUnchosenImagesOnlyList(source)
        ? DEFAULT_ACCEPTED_FORMATS
        : source.acceptedFormats,
  };
}

/**
 * Formats in a submitted acceptedFormats value that HAXcms can never store
 * (outside SAFE_UPLOAD_FORMATS). saveMediaSettings refuses a list that
 * names any, so the setting can only narrow the allowlist, never claim to
 * widen it (haxtheweb/issues#3054).
 * @param {string|string[]} value
 * @returns {string[]} normalized unsupported formats, in the order given
 */
function unsupportedAcceptedFormats(value) {
  const normalized = normalizeAcceptedFormats(value);
  if (normalized === null) {
    return [];
  }
  return normalized
    .split(",")
    .filter((format) => SAFE_UPLOAD_FORMATS.indexOf(format) === -1);
}

/**
 * Whether an upload with this extension is accepted: it must be a safe
 * format, and one the media settings accept (haxtheweb/issues#3054).
 * @param {object} settings readMediaSettings() result
 * @param {string} extension file extension, with or without the dot
 * @returns {boolean}
 */
function isUploadFormatAccepted(settings, extension) {
  const format = `${extension || ""}`.trim().toLowerCase().replace(/^\.+/, "");
  if (SAFE_UPLOAD_FORMATS.indexOf(format) === -1) {
    return false;
  }
  const accepted = getEffectiveMediaSettings(settings).acceptedFormats;
  return `${accepted}`.split(",").indexOf(format) !== -1;
}

/**
 * The largest upload accepted, in MB: the Media setting (its default when
 * unset), never above what the server accepts. HAXCMSFile.save refuses a
 * larger file with this number, and the files list reports it, so the two
 * can never disagree (haxtheweb/issues#3542 A13). Same as haxcms-php
 * HAXCMSMediaSettingsService::effectiveUploadLimitMb.
 * @param {object} settings readMediaSettings() result
 * @returns {number}
 */
function effectiveUploadLimitMb(settings) {
  const configured = getEffectiveMediaSettings(settings).maxUploadSizeMb;
  const value =
    typeof configured === "number" && Number.isFinite(configured)
      ? configured
      : DEFAULT_MAX_UPLOAD_SIZE_MB;
  return Math.min(Math.max(value, MIN_UPLOAD_SIZE_MB), serverUploadLimitMb());
}

/**
 * The upload limits a client can check before sending a file: the size
 * limit in MB and the lower-case extensions (no dot) an upload is accepted
 * with, from the same checks the upload runs.
 * @param {object} settings readMediaSettings() result
 * @returns {{maxUploadSizeMb: number, acceptedExtensions: string[]}}
 */
function uploadLimits(settings) {
  return {
    maxUploadSizeMb: effectiveUploadLimitMb(settings),
    acceptedExtensions: SAFE_UPLOAD_FORMATS.filter((format) =>
      isUploadFormatAccepted(settings, format),
    ),
  };
}

function hasSupportedMediaSettingsPayload(input = {}) {
  const source =
    input && typeof input === "object" && !Array.isArray(input) ? input : {};
  return (
    Object.prototype.hasOwnProperty.call(source, "jpegQuality") ||
    Object.prototype.hasOwnProperty.call(source, "maxUploadSizeMb") ||
    Object.prototype.hasOwnProperty.call(source, "acceptedFormats")
  );
}

// media.json is the first config entity (haxtheweb/issues#3467): the same
// file as before, read and written through ConfigStorage, so the write is
// now atomic and the path comes from the one storage resolver.
function mediaConfigStorage(haxcms) {
  const definition = new EntityRegistry().getDefinition("config");
  return new ConfigStorage(definition, {
    systemDirectory: path.dirname(
      path.dirname(getMediaSettingsFilePath(haxcms)),
    ),
  });
}

async function readMediaSettings(haxcms) {
  const existing = mediaConfigStorage(haxcms).read("media");
  return normalizeMediaSettings(existing === null ? {} : existing);
}

async function writeMediaSettings(haxcms, settings = {}, hooks = null) {
  const source =
    settings && typeof settings === "object" && !Array.isArray(settings)
      ? settings
      : {};
  // load, change and save in one step, so two saves never lose each
  // other's fields
  const change = async (existing) => {
    const nextSettings = normalizeMediaSettings(
      existing === null ? {} : existing,
    );
    if (Object.prototype.hasOwnProperty.call(source, "jpegQuality")) {
      nextSettings.jpegQuality = normalizeJpegQuality(source.jpegQuality);
    }
    if (Object.prototype.hasOwnProperty.call(source, "maxUploadSizeMb")) {
      // never above what the server accepts (haxtheweb/issues#3508)
      nextSettings.maxUploadSizeMb = capToServerLimit(
        normalizeMaxUploadSizeMb(source.maxUploadSizeMb),
      );
    }
    if (Object.prototype.hasOwnProperty.call(source, "acceptedFormats")) {
      nextSettings.acceptedFormats = normalizeAcceptedFormats(
        source.acceptedFormats,
      );
      // a list saved now is a choice, even an images-only one; clearing the
      // list goes back to the default
      if (nextSettings.acceptedFormats === null) {
        delete nextSettings.acceptedFormatsChosen;
      } else {
        nextSettings.acceptedFormatsChosen = true;
      }
    }
    if (hooks) {
      await hooks.ask(nextSettings, existing);
    }
    return nextSettings;
  };
  const stored = await mediaConfigStorage(haxcms).update("media", change);
  if (hooks) {
    await hooks.saved(stored);
  }
  return stored;
}

module.exports = {
  getMediaSettingsFilePath,
  normalizeJpegQuality,
  normalizeMaxUploadSizeMb,
  normalizeAcceptedFormats,
  normalizeMediaSettings,
  getEffectiveMediaSettings,
  serverUploadLimitMb,
  sizeToMb,
  capToServerLimit,
  isUploadFormatAccepted,
  effectiveUploadLimitMb,
  uploadLimits,
  isUnchosenImagesOnlyList,
  unsupportedAcceptedFormats,
  SAFE_UPLOAD_FORMATS,
  SAFE_UPLOAD_EXTENSION_REGEX,
  DEFAULT_ACCEPTED_FORMATS,
  DEFAULT_MEDIA_SETTINGS,
  hasSupportedMediaSettingsPayload,
  readMediaSettings,
  writeMediaSettings,
};
