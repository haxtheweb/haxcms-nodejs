const fs = require("fs-extra");
const path = require("path");
const expressPackage = require("express/package.json");
const childProcess = require("child_process");
const v8 = require("v8");
const mediaSettings = require("./mediaSettings.js");
const gitHistory = require("./gitHistory.js");
const {
  buildPlatformUpdateInfo,
  fetchLatestRelease,
} = require("./platformUpdates.js");

const RELEASES_PAGE_URL = "https://github.com/haxtheweb/haxcms-nodejs/releases";
const RELEASES_LATEST_URL =
  "https://github.com/haxtheweb/haxcms-nodejs/releases/latest";
const DISCORD_SUPPORT_URL = "https://discord.gg/aCGxmRHEJP";
const UPLOAD_LIMIT_HELP_URL =
  "https://expressjs.com/en/resources/middleware/body-parser.html";
const HAXTHEWEB_URL = "https://haxtheweb.org";
const NODE_RELEASES_URL = "https://nodejs.org/en/download/releases";
const EXPRESS_URL = "https://expressjs.com/";

function normalizeVersion(value = "") {
  let normalized = typeof value === "string" ? value : `${value || ""}`;
  normalized = normalized.trim();
  if (normalized.toLowerCase().indexOf("v") === 0) {
    normalized = normalized.substring(1);
  }
  return normalized;
}

/**
 * The runtime as a person reads it: its name and full version
 * ("Node.js 24.21.0"). haxcms-php answers "PHP 8.4.1" in the same shape.
 */
function getRuntimeVersionLabel() {
  const nodeVersion =
    process.versions && process.versions.node ? `${process.versions.node}` : "";
  return nodeVersion ? `Node.js ${nodeVersion}` : "Node.js";
}

function getServerVersionLabel(req) {
  const protocol = req && req.protocol === "https" ? "https" : "http";
  const expressVersion =
    expressPackage && expressPackage.version ? `${expressPackage.version}` : "";
  if (expressVersion) {
    return `${protocol}-express/${expressVersion}`;
  }
  return `${protocol}-express`;
}

function getProcessOwnership() {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const gid = typeof process.getgid === "function" ? process.getgid() : null;
  return {
    uid,
    gid,
  };
}
function formatBytes(value = 0) {
  const bytes = Number(value);
  if (!bytes || bytes < 0) {
    return "Unknown";
  }
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (bytes >= gib) {
    return `${(bytes / gib).toFixed(2)} GiB`;
  }
  return `${(bytes / mib).toFixed(0)} MiB`;
}

/**
 * Free space where sites are saved: { freeBytes, totalBytes }, or null when
 * the platform can't say. Free is what this process may use, not what is
 * reserved for root.
 */
function readDiskSpace(directory) {
  try {
    const stats = fs.statfsSync(directory);
    const totalBytes = stats.blocks * stats.bsize;
    return totalBytes > 0
      ? { freeBytes: stats.bavail * stats.bsize, totalBytes }
      : null;
  } catch {
    return null;
  }
}

/**
 * The disk space status row, or null when free space is unknown. An error
 * below 100 MiB free (saves are about to fail), a warning below 1 GiB or 5%.
 * Kept the same as buildDiskSpaceRow in haxcms-php.
 */
function buildDiskSpaceRow(space) {
  if (
    !space ||
    !Number.isFinite(space.freeBytes) ||
    !Number.isFinite(space.totalBytes) ||
    space.freeBytes < 0 ||
    space.totalBytes <= 0
  ) {
    return null;
  }
  const mib = 1024 * 1024;
  const gib = 1024 * mib;
  const size = (bytes) =>
    bytes >= gib
      ? `${(bytes / gib).toFixed(1)} GiB`
      : `${Math.floor(bytes / mib)} MiB`;
  const percent = Math.floor((space.freeBytes / space.totalBytes) * 100);
  let tone = "ok";
  let description = "Free space on the disk that holds your sites.";
  if (space.freeBytes < 100 * mib) {
    tone = "error";
    description =
      "The disk that holds your sites is full or nearly full, so saving, uploading and making sites will fail. Free up space on the server.";
  } else if (
    space.freeBytes < gib ||
    space.freeBytes / space.totalBytes < 0.05
  ) {
    tone = "warning";
    description =
      "The disk that holds your sites is running low. Free up space on the server before saves start to fail.";
  }
  return {
    key: "disk-space",
    tone,
    title: "Disk space",
    value: `${size(space.freeBytes)} free of ${size(space.totalBytes)} (${percent}%)`,
    description,
  };
}

function getNodeMemoryLimitLabel() {
  try {
    const heapStats = v8.getHeapStatistics();
    if (
      heapStats &&
      typeof heapStats.heap_size_limit === "number" &&
      heapStats.heap_size_limit > 0
    ) {
      return formatBytes(heapStats.heap_size_limit);
    }
  } catch {
    // intentionally ignored
  }
  return "Unknown";
}

// the server's own upload limit (haxtheweb/issues#3508): "50mb" was shown
// here whatever the app accepted (its real cap is 1 GB unless
// HAXCMS_UPLOAD_LIMIT names a lower one set in front of it)
function getNodeUploadLimitLabel() {
  return `${mediaSettings.serverUploadLimitMb()}MB`;
}

/**
 * haxtheweb/issues#3508: the upload limit row is a warning when the Media
 * setting allows bigger files than the server accepts (those uploads would
 * pass HAX's check and then fail), info otherwise. Same as haxcms-php
 * HAXCMSSystemStatusService::uploadLimitTone.
 */
function uploadLimitTone(mediaMaxUploadSizeMb, serverMaxUploadSizeMb) {
  if (
    typeof mediaMaxUploadSizeMb === "number" &&
    typeof serverMaxUploadSizeMb === "number" &&
    mediaMaxUploadSizeMb > serverMaxUploadSizeMb
  ) {
    return {
      tone: "warning",
      description: `Media settings allow uploads up to ${mediaMaxUploadSizeMb} MB, but the server accepts at most ${serverMaxUploadSizeMb} MB, so larger files fail. Lower the Media setting or raise HAXCMS_UPLOAD_LIMIT.`,
    };
  }
  return {
    tone: "info",
    description: "Increase upload limit via server/application settings.",
  };
}

function detectGitVersion() {
  try {
    const command = childProcess.spawnSync("git", ["--version"], {
      encoding: "utf8",
    });
    if (command && command.status === 0) {
      if (typeof command.stdout === "string" && command.stdout.trim() !== "") {
        return command.stdout.trim();
      }
      if (typeof command.stderr === "string" && command.stderr.trim() !== "") {
        return command.stderr.trim();
      }
      return "git installed";
    }
  } catch {
    // intentionally ignored
  }
  return "";
}

/**
 * Security (SEC-ROUTE): how a status answer names a folder: from the HAXcms
 * folder when it is inside it, else by its last part. An API answer never says
 * where HAXcms is installed. Same as haxcms-php SystemStatusService.
 */
function shownFolder(folder, rootPath) {
  const inside = path.relative(rootPath, folder);
  return inside !== "" && !inside.startsWith("..") && !path.isAbsolute(inside)
    ? inside.split(path.sep).join("/")
    : path.basename(folder);
}

function buildDirectoryStatusRow(directory = {}, processOwnership = {}) {
  const key = directory.key || "directory";
  const title = directory.title || "Directory";
  const required = directory.required !== false;
  const directoryPath =
    typeof directory.path === "string" ? directory.path : "";
  const shownPath =
    typeof directory.shown === "string" ? directory.shown : directoryPath;
  if (!directoryPath) {
    return {
      key,
      tone: required ? "error" : "warning",
      title,
      value: "Unavailable",
      description: "Directory path could not be determined.",
      required,
    };
  }
  let exists = false;
  try {
    exists = fs.pathExistsSync(directoryPath);
  } catch {
    exists = false;
  }
  if (!exists) {
    // archiving a site and downloading one create their folder the first time
    // they run, so a fresh install without them is complete
    if (directory.createdOnUse) {
      return {
        key,
        tone: "info",
        title,
        value: "Not created yet",
        description: `Created the first time it is needed: ${shownPath}`,
        required,
      };
    }
    return {
      key,
      tone: required ? "error" : "warning",
      title,
      value: "Missing",
      description: `Expected path: ${shownPath}`,
      required,
    };
  }
  let stats = null;
  try {
    stats = fs.statSync(directoryPath);
  } catch {
    stats = null;
  }
  if (!stats || !stats.isDirectory()) {
    return {
      key,
      tone: required ? "error" : "warning",
      title,
      value: "Invalid",
      description: `Path exists but is not a directory: ${shownPath}`,
      required,
    };
  }
  let writable = false;
  try {
    fs.accessSync(directoryPath, fs.constants.W_OK);
    writable = true;
  } catch {
    writable = false;
  }
  const ownershipComparable =
    typeof processOwnership.uid === "number" &&
    typeof processOwnership.gid === "number";
  const ownerMatchesProcess = ownershipComparable
    ? stats.uid === processOwnership.uid && stats.gid === processOwnership.gid
    : true;
  let tone = "ok";
  let value = "Writable";
  if (!writable) {
    tone = required ? "error" : "warning";
    value = "Read-only";
  } else if (!ownerMatchesProcess) {
    tone = "warning";
    value = "Writable (owner mismatch)";
  }
  return {
    key,
    tone,
    title,
    value,
    description: `Path: ${shownPath}`,
    required,
  };
}

/**
 * Latest published release tag (kept for callers that only need the version).
 */
async function fetchLatestReleaseVersion() {
  const release = await fetchLatestRelease();
  if (release && typeof release.tag_name === "string") {
    return normalizeVersion(release.tag_name);
  }
  return "";
}

/**
 * The haxcms-version status row. `update` (from platformUpdates.js) adds the
 * host-managed and checks-off states and flags a missing security fix.
 */
function buildVersionRow(
  currentVersion,
  latestVersion,
  releasePageUrl,
  update,
) {
  if (update && update.managed) {
    return {
      key: "haxcms-version",
      tone: "info",
      title: "HAXcms version",
      value: currentVersion,
      description:
        process.env.HAXCMS_TARGET === "browser"
          ? "HAXcms in the browser updates itself with each new build of the app."
          : "Updates for this install are managed by your host.",
    };
  }
  if (update && !update.checkEnabled) {
    return {
      key: "haxcms-version",
      tone: "info",
      title: "HAXcms version",
      value: currentVersion,
      description: `Current: ${currentVersion} · Update checks are turned off (updates.check in config.json).`,
      valueLink: RELEASES_LATEST_URL,
    };
  }
  let versionDescription = `Current: ${currentVersion} · Latest: ${latestVersion}`;
  if (
    currentVersion !== "unknown" &&
    latestVersion !== "unknown" &&
    currentVersion !== latestVersion
  ) {
    versionDescription += ` · Update: ${releasePageUrl}`;
  }
  const row = {
    key: "haxcms-version",
    tone:
      currentVersion !== "unknown" &&
      latestVersion !== "unknown" &&
      currentVersion === latestVersion
        ? "ok"
        : "warning",
    title: "HAXcms version",
    value: currentVersion,
    description: versionDescription,
    valueLink: RELEASES_LATEST_URL,
  };
  if (update && update.security) {
    const ids = [];
    const links = [];
    for (let i = 0; i < update.advisories.length; i++) {
      const advisory = update.advisories[i];
      const label = advisory.cve || advisory.id;
      ids.push(label);
      if (advisory.url) {
        links.push({
          url: advisory.url,
          label: advisory.severity ? `${label} (${advisory.severity})` : label,
        });
      }
    }
    row.tone = "error";
    row.description += ` · Security update available: ${ids.join(", ")}`;
    row.links = links;
  }
  return row;
}

// names the sites whose last change did not reach their history; the first
// five, so the row stays readable on an install with many sites
function historyFailureDescription(failures) {
  const named = failures.slice(0, 5).map((failure) => {
    const day = failure.since.substring(0, 10);
    return day ? `${failure.site} (since ${day})` : failure.site;
  });
  const more = failures.length - named.length;
  return (
    "Changes are saved, but these sites are not adding them to their history: " +
    named.join(", ") +
    (more > 0 ? ` and ${more} more` : "") +
    ". The server's error log has git's reason."
  );
}

function buildStatusRows(options = {}) {
  const rows = [];
  rows.push({
    key: "runtime",
    tone: "info",
    title: "Programming language runtime",
    value: options.programmingLanguage || "Node.js",
    description: "Detected runtime used by the active backend process.",
    valueLink: NODE_RELEASES_URL,
  });
  rows.push({
    key: "server",
    tone: "info",
    title: "Server version",
    value: options.serverVersion || "node-express",
    description: "Detected web server stack serving this request.",
    valueLink: EXPRESS_URL,
  });
  if (
    typeof options.configDirectory === "string" &&
    options.configDirectory !== ""
  ) {
    rows.push({
      key: "config-directory-path",
      tone: "info",
      title: "Detected config directory",
      value: options.configDirectory,
      description: "Resolved runtime configuration directory path.",
    });
  }
  rows.push({
    key: "node-memory-limit",
    tone: "info",
    title: "Node.js memory limit",
    value: options.memoryLimit || "Unknown",
    description: "V8 heap size limit available to the Node.js process.",
  });
  rows.push({
    key: "file-upload-limit",
    tone: (options.uploadLimitTone || uploadLimitTone()).tone,
    title: "File upload limit",
    value: options.uploadLimit || "Unknown",
    description: (options.uploadLimitTone || uploadLimitTone()).description,
    links: [
      {
        url: options.uploadLimitHelpUrl || UPLOAD_LIMIT_HELP_URL,
        label: "View upload limit documentation",
      },
    ],
  });
  const diskSpaceRow = buildDiskSpaceRow(options.diskSpace);
  if (diskSpaceRow) {
    rows.push(diskSpaceRow);
  }
  const gitVersion =
    typeof options.gitVersion === "string" ? options.gitVersion : "";
  const gitInstalled = gitVersion !== "";
  const historyFailures = Array.isArray(options.historyFailures)
    ? options.historyFailures
    : [];
  if (options.target === "browser") {
    rows.push({
      key: "git-installed",
      tone: "info",
      title: "Git availability",
      value: "Not in the browser",
      description:
        "HAXcms in the browser keeps sites in this browser's storage, without git history.",
    });
  } else if (gitInstalled && historyFailures.length > 0) {
    rows.push({
      key: "git-installed",
      tone: "warning",
      title: "Git availability",
      value: "Page history not recording",
      description: historyFailureDescription(historyFailures),
    });
  } else {
    rows.push({
      key: "git-installed",
      tone: gitInstalled ? "ok" : "warning",
      title: "Git availability",
      value: gitInstalled ? "Installed" : "Not detected",
      description: gitInstalled
        ? `Detected: ${gitVersion}`
        : "Git is not detected on PATH.",
    });
  }
  const processOwnership = getProcessOwnership();
  const directoryRows = [];
  let directoryErrors = 0;
  const directories = Array.isArray(options.directories)
    ? options.directories
    : [];
  for (let i = 0; i < directories.length; i++) {
    const row = buildDirectoryStatusRow(directories[i], processOwnership);
    if (row.required && row.tone === "error") {
      directoryErrors++;
    }
    delete row.required;
    directoryRows.push(row);
  }
  rows.push({
    key: "installation-state",
    tone: directoryErrors === 0 ? "ok" : "error",
    title: "Installation directories",
    value: directoryErrors === 0 ? "Installed" : "Incomplete",
    description:
      "Checks required runtime directories for existence, writability, and ownership alignment.",
  });
  for (let i = 0; i < directoryRows.length; i++) {
    rows.push(directoryRows[i]);
  }
  rows.push({
    key: "security-secrets",
    tone: options.securitySecretsLoaded ? "ok" : "error",
    title: "Security secrets",
    value: options.securitySecretsLoaded ? "Loaded" : "Missing",
    description:
      "Checks SALT, private key, and refresh key loading in runtime configuration.",
  });
  if (options.target === "browser") {
    rows.push({
      key: "jwt-security",
      tone: "info",
      title: "JWT security checks",
      value: "Single user",
      description:
        "HAXcms in the browser runs inside this tab for one person, so there are no accounts or sign-ins to check.",
    });
  } else {
    rows.push({
      key: "jwt-security",
      tone: options.jwtChecksEnabled ? "ok" : "warning",
      title: "JWT security checks",
      value: options.jwtChecksEnabled ? "Enabled" : "Disabled",
      description: options.jwtChecksEnabled
        ? "JWT validation is required for authenticated API routes."
        : "JWT validation is disabled for local development mode.",
    });
  }
  rows.push(
    buildVersionRow(
      options.haxcmsVersionCurrent || "unknown",
      options.haxcmsVersionLatest || "unknown",
      options.releasePageUrl || RELEASES_PAGE_URL,
      options.update,
    ),
  );
  rows.push({
    key: "community-support",
    tone: "info",
    title: "Community support",
    value: "Discord",
    description: "Join the HAX community for support and discussion.",
    links: [
      {
        url: options.supportUrl || DISCORD_SUPPORT_URL,
        label: "Join Discord",
      },
      {
        url: HAXTHEWEB_URL,
        label: "Visit haxtheweb.org",
      },
    ],
  });
  return rows;
}

async function buildNodeSystemStatusReport(haxcms, req) {
  let mediaMaxUploadSizeMb = null;
  try {
    mediaMaxUploadSizeMb = mediaSettings.getEffectiveMediaSettings(
      await mediaSettings.readMediaSettings(haxcms),
    ).maxUploadSizeMb;
  } catch {
    mediaMaxUploadSizeMb = null;
  }
  // where this backend runs (server, desktop, browser, cli), as the plugin
  // platform reads it
  const target = String(process.env.HAXCMS_TARGET || "server");
  const currentVersion =
    haxcms && typeof haxcms.getHAXCMSVersion === "function"
      ? normalizeVersion(await haxcms.getHAXCMSVersion())
      : "";
  const update = await buildPlatformUpdateInfo(haxcms, currentVersion);
  const latestVersion =
    (update.latest !== "unknown" ? update.latest : "") ||
    currentVersion ||
    "unknown";
  const rootPath =
    haxcms && typeof haxcms.HAXCMS_ROOT === "string"
      ? haxcms.HAXCMS_ROOT
      : process.cwd();
  const configDirectory =
    haxcms && typeof haxcms.configDirectory === "string"
      ? haxcms.configDirectory
      : path.join(rootPath, "_config");
  const sitesDirectoryName =
    haxcms && typeof haxcms.sitesDirectory === "string"
      ? haxcms.sitesDirectory
      : "_sites";
  const publishedDirectoryName =
    haxcms && typeof haxcms.publishedDirectory === "string"
      ? haxcms.publishedDirectory
      : "_published";
  const archivedDirectoryName =
    haxcms && typeof haxcms.archivedDirectory === "string"
      ? haxcms.archivedDirectory
      : "_archived";
  const directories = [
    {
      key: "config-directory",
      title: "Configuration directory",
      path: configDirectory,
      required: true,
    },
    {
      key: "sites-directory",
      title: "Sites directory",
      path: path.join(rootPath, sitesDirectoryName),
      required: true,
    },
    {
      key: "published-directory",
      createdOnUse: true,
      title: "Published directory",
      path: path.join(rootPath, publishedDirectoryName),
      required: true,
    },
    {
      key: "archived-directory",
      createdOnUse: true,
      title: "Archived directory",
      path: path.join(rootPath, archivedDirectoryName),
      required: true,
    },
    {
      key: "user-files-directory",
      title: "User files directory",
      path: path.join(configDirectory, "user", "files"),
      required: true,
    },
  ].map((directory) => ({
    ...directory,
    shown: shownFolder(directory.path, rootPath),
  }));
  const rows = buildStatusRows({
    programmingLanguage: getRuntimeVersionLabel(),
    serverVersion: getServerVersionLabel(req),
    haxcmsVersionCurrent: currentVersion || "unknown",
    haxcmsVersionLatest: latestVersion,
    configDirectory: shownFolder(configDirectory, rootPath),
    memoryLimit: getNodeMemoryLimitLabel(),
    uploadLimit: getNodeUploadLimitLabel(),
    uploadLimitTone: uploadLimitTone(
      mediaMaxUploadSizeMb,
      mediaSettings.serverUploadLimitMb(),
    ),
    uploadLimitHelpUrl: UPLOAD_LIMIT_HELP_URL,
    // a host-managed install shares its disk with other people's sites, so
    // its size is the host's business; the browser has no disk to report
    diskSpace: update.managed
      ? null
      : readDiskSpace(path.join(rootPath, sitesDirectoryName)),
    gitVersion: target === "browser" ? "" : detectGitVersion(),
    historyFailures:
      target === "browser"
        ? []
        : gitHistory.listFailures(
            configDirectory,
            path.join(rootPath, sitesDirectoryName),
          ),
    target,
    releasePageUrl: RELEASES_PAGE_URL,
    supportUrl: DISCORD_SUPPORT_URL,
    directories,
    securitySecretsLoaded: !!(
      haxcms &&
      haxcms.salt &&
      haxcms.privateKey &&
      haxcms.refreshPrivateKey
    ),
    jwtChecksEnabled: !(haxcms && haxcms.HAXCMS_DISABLE_JWT_CHECKS),
    update,
  });
  return {
    summary: {
      programmingLanguage: getRuntimeVersionLabel(),
      serverVersion: getServerVersionLabel(req),
      haxcmsVersionCurrent: currentVersion || "unknown",
      haxcmsVersionLatest: latestVersion,
      configDirectory: shownFolder(configDirectory, rootPath),
    },
    rows,
    update,
  };
}

module.exports = {
  getRuntimeVersionLabel,
  buildStatusRows,
  uploadLimitTone,
  buildDiskSpaceRow,
  readDiskSpace,
  buildVersionRow,
  buildNodeSystemStatusReport,
  shownFolder,
  fetchLatestReleaseVersion,
};
