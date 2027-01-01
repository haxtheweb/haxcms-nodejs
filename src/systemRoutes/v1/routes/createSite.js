const { HAXCMS, sanitizeGitCommitMessage } = require("../../../lib/HAXCMS.js");
const { refuseSecondSite } = require("../../../lib/singleSite.js");
const GitPlus = require("../../../lib/GitPlus.js");
const { formatCommitMessage } = require("../../../lib/commitContext.js");
const JSONOutlineSchemaItem = require("../../../lib/JSONOutlineSchemaItem.js");
const HAXCMSFile = require("../../../lib/HAXCMSFile.js");
const fs = require("fs-extra");
const path = require("path");
const { safeFetch } = require("../../../lib/safeFetch.js");
const { siteZipImportEnabled } = require("../../../lib/siteZip.js");
const {
  getBulkImportStagingRoot,
  createOfflineHosts,
  stageRemoteFile,
} = require("../../../lib/stageRemoteFile.js");
const EntityRegistry = require("../../../lib/EntityRegistry.js");
const {
  toPlainText,
  isBlankPageTitle,
} = require("../../../lib/sanitizePageMetadata.js");
const FileStorage = require("../../../lib/FileStorage.js");
const FileContentScanner = require("../../../lib/FileContentScanner.js");
const { applySkeletonChoices } = require("../../../lib/skeletonChoices.js");
const { applyKitConfig } = require("../../../lib/kitConfig.js");
const kitPlugins = require("../../../lib/kitPlugins.js");
const { describePageImages } = require("../../../lib/pageImageInfo.js");
const publishing = require("../../../lib/publishing.js");
const lineageLib = require("../../../lib/lineage.js");
const {
  getLicenseCodes,
  normalizeLicenseValue,
} = require("../../../lib/licenses.js");

const {
  SAFE_UPLOAD_EXTENSION_REGEX,
  isUploadFormatAccepted,
  readMediaSettings,
} = require("../../../lib/mediaSettings.js");
// build.files takes the same allowlist as any upload (one list, in mediaSettings)
const SAFE_BULK_IMPORT_EXTENSION_REGEX = SAFE_UPLOAD_EXTENSION_REGEX;
const DEFAULT_CREATE_SITE_THEME_ICON = "icons:record-voice-over";
const DEFAULT_CREATE_SITE_THEME_CSS_VARIABLE =
  "--simple-colors-default-theme-light-blue-7";
// Security (SEC-UPLOAD): build.siteFiles only writes a site's custom/ build
// assets (imported from another HAXcms instance), and only extensions on this
// allowlist, so nothing executable (php/phtml/phar/cgi/...) and no
// browser-renderable markup (html/htm/xhtml/xml/svg) is ever fetched from a
// remote URL into the web-served site tree. theme/ is not a siteFiles target:
// it left the site boilerplate (haxtheweb/issues#3337). Same list and path
// rule as the PHP Operations::$safeSiteFileExtensionPattern.
const SAFE_SITE_FILE_EXTENSION_REGEX =
  /\.(css|js|json|md|txt|png|jpe?g|gif|webp|webm|mp4|mp3|mov|vtt|woff2?|ttf|eot|csv|pdf)$/i;
const SAFE_SITE_FILE_TEXT_EXTENSIONS = [
  "css",
  "js",
  "json",
  "md",
  "txt",
  "vtt",
  "csv",
];

// Security (SEC-UPLOAD): a .js file under custom/ is the site's own
// JavaScript: it runs for everyone who opens the site and for its editors on
// this origin. One rule decides whether it is written, wherever it comes from
// (a site zip's staged file or a URL): only while the operator has site zip
// import on (siteZipImportEnabled). Same rule as the PHP
// HAXCMSSiteZip::isSiteScript. Node only: the hax CLI keeps it, because
// whoever runs `hax site --import-site` already owns the files.
function isSiteScriptPath(normalizedPath) {
  return /\.js$/i.test(String(normalizedPath || ""));
}
function siteScriptImportAllowed() {
  return HAXCMS.isCLI() || siteZipImportEnabled();
}

function normalizeSiteFilePath(relativePath) {
  if (typeof relativePath !== "string") {
    return null;
  }
  const normalized = relativePath.trim().replace(/\\/g, "/");
  if (
    normalized === "" ||
    normalized.indexOf("\0") !== -1 ||
    normalized.includes("..") ||
    normalized.startsWith("/") ||
    !normalized.startsWith("custom/")
  ) {
    return null;
  }
  const parts = normalized.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") {
      return null;
    }
  }
  // gate the file extension before any remote fetch / write so executable
  // extensions can never reach the web-served site directory
  if (!SAFE_SITE_FILE_EXTENSION_REGEX.test(normalized)) {
    return null;
  }
  return normalized;
}

// A site's own theme lives in its custom build. A theme the registry does not
// have is accepted only when the request carries that build in
// build.siteFiles, and it stays selected only if the build is written; it is
// stored the way `hax site --theme <custom-theme>` stores it. Same rule as
// the PHP Operations::createSite.
const CUSTOM_THEME_BUILD_PATH = "custom/build/custom.es6.js";
// a valid custom element name: lowercase, starts with a letter, has a dash
const CUSTOM_THEME_ELEMENT_REGEX = /^[a-z][a-z0-9_.]*-[a-z0-9_.-]*$/;

/**
 * The build.siteFiles key that carries the site's custom build, or null.
 */
function findCustomThemeBuildKey(siteFiles) {
  if (!siteFiles || typeof siteFiles !== "object") {
    return null;
  }
  for (const relativePath in siteFiles) {
    if (
      normalizeSiteFilePath(relativePath) === CUSTOM_THEME_BUILD_PATH &&
      typeof siteFiles[relativePath] === "string" &&
      siteFiles[relativePath] !== ""
    ) {
      return relativePath;
    }
  }
  return null;
}

/**
 * The theme entry for a custom theme (element in the site's custom build),
 * or null when the element is not a valid custom element name.
 */
function customThemeEntry(element) {
  if (
    typeof element !== "string" ||
    element.length > 100 ||
    !CUSTOM_THEME_ELEMENT_REGEX.test(element)
  ) {
    return null;
  }
  // name: the CLI's dashToCamel (custom-geo-theme -> CustomGeoTheme)
  const camel = element.replace(/-([a-z0-9])/g, (m, c) => c.toUpperCase());
  return {
    element: element,
    path: "./" + CUSTOM_THEME_BUILD_PATH,
    name: camel.charAt(0).toUpperCase() + camel.slice(1),
  };
}

// Verify a fetched siteFile response is consistent with its target extension
// (CWE-434 defense): reject when a server returns a Content-Type that does not
// match the extension's expected MIME. Absent headers are allowed because the
// SSRF IP validation in safeFetch already confirmed a public target; some
// legitimate servers omit Content-Type for static assets. text/plain is
// accepted for text-type extensions since misconfigured servers commonly
// serve css/js/json as text/plain.
function siteFileContentTypeAcceptable(response, normalizedPath) {
  const ext = path.extname(normalizedPath).replace(".", "").toLowerCase();
  const allowedMimes = HAXCMSFile.ALLOWED_MIME_BY_EXTENSION[ext];
  if (!allowedMimes || !allowedMimes.length) {
    return true;
  }
  const contentTypeHeader =
    response && response.headers && typeof response.headers.get === "function"
      ? response.headers.get("content-type")
      : "";
  const contentType = String(contentTypeHeader || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (contentType === "") {
    return true;
  }
  if (HAXCMSFile.mimeMatchesAllowed(contentType, allowedMimes)) {
    return true;
  }
  if (
    contentType === "text/plain" &&
    SAFE_SITE_FILE_TEXT_EXTENSIONS.indexOf(ext) !== -1
  ) {
    return true;
  }
  return false;
}
const DEFAULT_SUPPORTED_SITE_LICENSES = getLicenseCodes();

function normalizeBulkImportName(locationName) {
  if (typeof locationName !== "string") {
    return null;
  }
  let normalized = locationName
    .trim()
    .replace(/\\/g, "/")
    .replace(/^files\//, "");
  if (
    normalized === "" ||
    normalized.indexOf("\0") !== -1 ||
    normalized.startsWith("/") ||
    normalized.includes("..")
  ) {
    return null;
  }
  const parts = normalized.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") {
      return null;
    }
  }
  return normalized;
}

function normalizeSkeletonMachineName(value) {
  if (typeof value !== "string") {
    return "";
  }
  return value
    .replace(/\.json$/i, "")
    .trim()
    .toLowerCase();
}

function getSupportedSiteLicenseCodes() {
  let supported = [...DEFAULT_SUPPORTED_SITE_LICENSES];
  if (HAXCMS && typeof HAXCMS.getLicenseData === "function") {
    const options = HAXCMS.getLicenseData("select");
    if (options && typeof options === "object") {
      const keys = Object.keys(options)
        .map((key) =>
          typeof key === "string"
            ? key.trim().toLowerCase().replace(/_/g, "-")
            : "",
        )
        .filter((key) => key !== "");
      if (keys.length > 0) {
        supported = keys;
      }
    }
  }
  return [...new Set(supported)];
}

function normalizeSiteLicenseValue(rawValue, supportedLicenses = []) {
  return normalizeLicenseValue(rawValue, supportedLicenses);
}

async function resolveSkeletonBuildByMachineName(machineName) {
  const normalizedTarget = normalizeSkeletonMachineName(machineName);
  if (normalizedTarget === "") {
    return null;
  }
  const dirs = [
    path.join(HAXCMS.configDirectory, "user", "skeletons"),
    path.join(HAXCMS.configDirectory, "skeletons"),
    path.join(HAXCMS.coreConfigPath, "skeletons"),
  ];
  for (const dir of dirs) {
    if (!(await fs.pathExists(dir))) {
      continue;
    }
    const files = await fs.readdir(dir);
    for (const file of files) {
      if (path.extname(file).toLowerCase() !== ".json") {
        continue;
      }
      const filePath = path.join(dir, file);
      let skeleton;
      try {
        skeleton = JSON.parse(await fs.readFile(filePath, "utf8"));
      } catch {
        continue;
      }
      const normalizedFileName = normalizeSkeletonMachineName(
        path.basename(file, ".json"),
      );
      const normalizedMetaMachineName = normalizeSkeletonMachineName(
        skeleton &&
          skeleton.meta &&
          typeof skeleton.meta.machineName === "string"
          ? skeleton.meta.machineName
          : "",
      );
      const normalizedMetaName = normalizeSkeletonMachineName(
        skeleton && skeleton.meta && typeof skeleton.meta.name === "string"
          ? skeleton.meta.name
          : "",
      );
      if (
        normalizedTarget === normalizedFileName ||
        normalizedTarget === normalizedMetaMachineName ||
        normalizedTarget === normalizedMetaName
      ) {
        return {
          filePath,
          skeleton,
        };
      }
    }
  }
  return null;
}

async function resolveSkeletonBuildByThemeMachineName(machineName) {
  const normalizedTarget = normalizeSkeletonMachineName(machineName);
  if (normalizedTarget === "") {
    return null;
  }
  const themesAry = HAXCMS.getThemes();
  if (!isObjectLike(themesAry)) {
    return null;
  }
  let matchedThemeKey = null;
  for (const key of Object.keys(themesAry)) {
    const themeObj = themesAry[key];
    const normalizedKey = normalizeSkeletonMachineName(key);
    const normalizedElement = normalizeSkeletonMachineName(
      isObjectLike(themeObj) && typeof themeObj.element === "string"
        ? themeObj.element
        : "",
    );
    if (
      normalizedTarget === normalizedKey ||
      (normalizedElement !== "" && normalizedTarget === normalizedElement)
    ) {
      matchedThemeKey = key;
      break;
    }
  }
  if (!matchedThemeKey) {
    return null;
  }
  const fallbackSkeleton =
    await resolveSkeletonBuildByMachineName("default-starter");
  let trustedSkeleton = null;
  let trustedSkeletonFilePath = null;
  if (fallbackSkeleton && isObjectLike(fallbackSkeleton.skeleton)) {
    trustedSkeleton = cloneJsonValue(fallbackSkeleton.skeleton, {});
    trustedSkeletonFilePath = fallbackSkeleton.filePath;
  }
  if (!isObjectLike(trustedSkeleton)) {
    trustedSkeleton = {
      meta: {},
      site: {},
      build: {
        type: "skeleton",
        structure: "from-skeleton",
        items: [],
        files: [],
      },
    };
    trustedSkeletonFilePath = "generated:theme-fallback";
  }
  if (!isObjectLike(trustedSkeleton.meta)) {
    trustedSkeleton.meta = {};
  }
  trustedSkeleton.meta.machineName = matchedThemeKey;
  trustedSkeleton.meta.name = matchedThemeKey;
  if (!isObjectLike(trustedSkeleton.site)) {
    trustedSkeleton.site = {};
  }
  trustedSkeleton.site.theme = matchedThemeKey;
  if (
    isObjectLike(trustedSkeleton._skeleton) &&
    Object.prototype.hasOwnProperty.call(
      trustedSkeleton._skeleton,
      "fullThemeConfig",
    )
  ) {
    delete trustedSkeleton._skeleton.fullThemeConfig;
  }
  return {
    filePath: trustedSkeletonFilePath,
    skeleton: trustedSkeleton,
  };
}

function buildItemsSignature(items) {
  if (!Array.isArray(items) || items.length === 0) {
    return null;
  }
  const ids = [];
  for (const item of items) {
    if (item && typeof item === "object" && typeof item.id === "string") {
      ids.push(item.id);
    }
    if (ids.length >= 5) {
      break;
    }
  }
  if (ids.length === 0) {
    return null;
  }
  return items.length + ":" + ids.join("|");
}

async function resolveSkeletonByBuildItems(items) {
  const targetSignature = buildItemsSignature(items);
  if (targetSignature === null) {
    return null;
  }
  const dirs = [
    path.join(HAXCMS.configDirectory, "user", "skeletons"),
    path.join(HAXCMS.configDirectory, "skeletons"),
    path.join(HAXCMS.coreConfigPath, "skeletons"),
  ];
  for (const dir of dirs) {
    if (!(await fs.pathExists(dir))) {
      continue;
    }
    const files = await fs.readdir(dir);
    for (const file of files) {
      const filePath = path.join(dir, file);
      let stat;
      try {
        stat = await fs.stat(filePath);
      } catch {
        continue;
      }
      if (!stat.isFile() || path.extname(file).toLowerCase() !== ".json") {
        continue;
      }
      let skeleton;
      try {
        skeleton = JSON.parse(await fs.readFile(filePath, "utf8"));
      } catch {
        continue;
      }
      if (!isObjectLike(skeleton) || !isObjectLike(skeleton.build)) {
        continue;
      }
      const skeletonBuildItems = Array.isArray(skeleton.build.items)
        ? skeleton.build.items
        : [];
      const skeletonSignature = buildItemsSignature(skeletonBuildItems);
      if (skeletonSignature !== null && skeletonSignature === targetSignature) {
        return {
          filePath,
          skeleton,
          build: skeleton.build,
        };
      }
    }
  }
  return null;
}

function isObjectLike(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function cloneJsonValue(value, fallback = null) {
  if (typeof value === "undefined" || value === null) {
    return fallback;
  }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return fallback;
  }
}

function getTrustedSkeletonSettings(skeleton) {
  if (!isObjectLike(skeleton)) {
    return null;
  }
  if (isObjectLike(skeleton.site) && isObjectLike(skeleton.site.settings)) {
    return cloneJsonValue(skeleton.site.settings, null);
  }
  if (
    isObjectLike(skeleton._skeleton) &&
    isObjectLike(skeleton._skeleton.originalSettings)
  ) {
    return cloneJsonValue(skeleton._skeleton.originalSettings, null);
  }
  if (
    isObjectLike(skeleton._skeleton) &&
    isObjectLike(skeleton._skeleton.originalMetadata) &&
    isObjectLike(skeleton._skeleton.originalMetadata.site) &&
    isObjectLike(skeleton._skeleton.originalMetadata.site.settings)
  ) {
    return cloneJsonValue(
      skeleton._skeleton.originalMetadata.site.settings,
      null,
    );
  }
  return null;
}

function getTrustedSkeletonPlatform(skeleton) {
  if (!isObjectLike(skeleton)) {
    return null;
  }
  if (isObjectLike(skeleton.site) && isObjectLike(skeleton.site.platform)) {
    return cloneJsonValue(skeleton.site.platform, null);
  }
  if (
    isObjectLike(skeleton._skeleton) &&
    isObjectLike(skeleton._skeleton.originalMetadata) &&
    isObjectLike(skeleton._skeleton.originalMetadata.platform)
  ) {
    return cloneJsonValue(skeleton._skeleton.originalMetadata.platform, null);
  }
  return null;
}

function getTrustedSkeletonTheme(skeleton, themesAry = {}) {
  if (!isObjectLike(skeleton)) {
    return null;
  }
  let theme = null;
  if (
    isObjectLike(skeleton._skeleton) &&
    isObjectLike(skeleton._skeleton.fullThemeConfig)
  ) {
    const fullThemeConfig = skeleton._skeleton.fullThemeConfig;
    let themeBase = {};
    if (isObjectLike(fullThemeConfig.settings)) {
      themeBase = cloneJsonValue(fullThemeConfig.settings, {});
    } else if (isObjectLike(skeleton.theme)) {
      // Trimmed skeletons drop fullThemeConfig.settings; fall back to the
      // top-level theme object (registry defaults) so we keep path, name,
      // thumbnail, regions, etc.
      themeBase = cloneJsonValue(skeleton.theme, {});
    }
    if (
      typeof fullThemeConfig.element === "string" &&
      fullThemeConfig.element !== ""
    ) {
      themeBase.element = fullThemeConfig.element;
    }
    if (isObjectLike(fullThemeConfig.variables)) {
      themeBase.variables = cloneJsonValue(fullThemeConfig.variables, {});
    }
    theme = themeBase;
  }
  const skeletonThemeElement =
    isObjectLike(skeleton.site) &&
    typeof skeleton.site.theme === "string" &&
    skeleton.site.theme !== ""
      ? skeleton.site.theme
      : "";
  if (
    (!isObjectLike(theme) || Object.keys(theme).length === 0) &&
    skeletonThemeElement &&
    isObjectLike(themesAry[skeletonThemeElement])
  ) {
    theme = cloneJsonValue(themesAry[skeletonThemeElement], {});
  }
  if (
    (!isObjectLike(theme) || Object.keys(theme).length === 0) &&
    isObjectLike(skeleton.theme)
  ) {
    theme = cloneJsonValue(skeleton.theme, {});
  }
  if (!isObjectLike(theme) || Object.keys(theme).length === 0) {
    return null;
  }
  if (!theme.element && skeletonThemeElement) {
    theme.element = skeletonThemeElement;
  }
  if (!theme.element && typeof theme.path === "string" && theme.path !== "") {
    const inferredElement = path.basename(theme.path, ".js");
    if (inferredElement) {
      theme.element = inferredElement;
    }
  }
  if (!isObjectLike(theme.variables)) {
    theme.variables = {};
  }
  return theme;
}
// eslint-disable-next-line no-unused-vars -- unused; kept until the owner confirms it is dead
function isSystemV1Request(req) {
  const requestPath =
    req && typeof req.originalUrl === "string" && req.originalUrl !== ""
      ? req.originalUrl
      : req && typeof req.url === "string" && req.url !== ""
        ? req.url
        : "";
  return requestPath.indexOf("/system/api/v1/") !== -1;
}
function hasValidCreateSiteRequestToken(_req) {
  // v1 routes are already JWT-gated in app.js before this handler runs
  return true;
}
function hasValidCreateSiteUserToken(_req) {
  // v1 routes are already JWT-gated in app.js before this handler runs
  return true;
}

/**
 * @OA\Post(
 *    path="/createSite",
 *    tags={"cms","authenticated","site"},
 *    @OA\Parameter(
 *         name="user_token",
 *         description="User validation token",
 *         in="query",
 *         required=true,
 *         @OA\Schema(type="string")
 *    ),
 *     @OA\RequestBody(
 *        @OA\MediaType(
 *             mediaType="application/json",
 *             @OA\Schema(
 *                 @OA\Property(
 *                     property="site",
 *                     type="object"
 *                 ),
 *                 @OA\Property(
 *                     property="build",
 *                     type="object"
 *                 ),
 *                 @OA\Property(
 *                     property="token",
 *                     type="string"
 *                 ),
 *                 required={"site","token"},
 *                 example={
 *                    "site": {
 *                      "name": "mynewsite",
 *                      "description": "The description",
 *                      "theme": "learn-two-theme"
 *                    },
 *                    "build": {
 *                      "type": "course",
 *                      "structure": "docx import"
 *                    },
 *                    "token": "request-token"
 *                 }
 *             )
 *         )
 *    ),
 *    @OA\Response(
 *        response="200",
 *        description="Create a new site"
 *   )
 * )
 */
async function createSite(req, res) {
  if (hasValidCreateSiteRequestToken(req) && hasValidCreateSiteUserToken(req)) {
    if (refuseSecondSite(HAXCMS, res)) {
      return;
    }
    // the site to make is an object, and build, when sent, is one too: any
    // other shape is answered 400 before anything is made (same in
    // haxcms-php createSite)
    if (!req.body || !isObjectLike(req.body["site"])) {
      return res
        .status(400)
        .json({ status: 400, data: { message: "Invalid site payload" } });
    }
    if (
      req.body["build"] !== undefined &&
      req.body["build"] !== null &&
      !isObjectLike(req.body["build"])
    ) {
      return res
        .status(400)
        .json({ status: 400, data: { message: "Invalid build payload" } });
    }
    // build.plugins (haxtheweb/issues#3521): the Kit plugins the person kept
    // checked; an array of ids or nothing (same in haxcms-php createSite)
    if (
      isObjectLike(req.body["build"]) &&
      !kitPlugins.validRequest(req.body["build"]["plugins"])
    ) {
      return res
        .status(400)
        .json({ status: 400, data: { message: "Invalid build payload" } });
    }
    let domain = null;
    // woohoo we can edit this thing!
    if (
      req.body["site"]["domain"] &&
      req.body["site"]["domain"] != null &&
      req.body["site"]["domain"] != ""
    ) {
      domain = req.body["site"]["domain"];
    }
    // null in the event we get hits that don't have this
    let build = null;
    let filesToDownload = null;
    let trustedSkeleton = null;
    let kitConfig = null;
    // support for build info. the details used to actually create this site originally
    if (req.body["build"]) {
      build = {};
      // the platform version is intentionally not recorded: site.json is
      // public and the running version must not be shown to visitors
      // course, website, portfolio, etc
      build.structure = req.body["build"]["structure"];
      // TYPE of structure we are creating
      build.type = req.body["build"]["type"];
      if (
        build.type == "docx import" ||
        build.structure == "import" ||
        build.structure == "from-skeleton"
      ) {
        // JSONOutlineSchemaItem Array
        build.items = req.body["build"]["items"];
      }
      if (req.body["build"]["files"]) {
        filesToDownload = req.body["build"]["files"];
      }
      const isFromSkeleton = build && build.structure === "from-skeleton";
      if (isFromSkeleton) {
        const skeletonMachineName =
          req.body["build"]["skeletonMachineName"] &&
          typeof req.body["build"]["skeletonMachineName"] === "string"
            ? req.body["build"]["skeletonMachineName"]
            : "";
        let resolvedSkeleton = null;
        if (skeletonMachineName !== "") {
          resolvedSkeleton =
            await resolveSkeletonBuildByMachineName(skeletonMachineName);
          if (!resolvedSkeleton || !resolvedSkeleton.skeleton) {
            resolvedSkeleton =
              await resolveSkeletonBuildByThemeMachineName(skeletonMachineName);
          }
        }
        if (
          (!resolvedSkeleton || !resolvedSkeleton.skeleton) &&
          Array.isArray(build.items) &&
          build.items.length > 0
        ) {
          resolvedSkeleton = await resolveSkeletonByBuildItems(build.items);
        }
        if (
          skeletonMachineName !== "" &&
          (!resolvedSkeleton || !resolvedSkeleton.skeleton)
        ) {
          return res.status(400).json({
            status: 400,
            data: {
              message:
                "Unable to resolve skeletonMachineName for from-skeleton build",
              skeletonMachineName: skeletonMachineName,
            },
          });
        }
        if (resolvedSkeleton && resolvedSkeleton.skeleton) {
          trustedSkeleton = resolvedSkeleton.skeleton;
          // Kit answers (haxtheweb/issues#3434): fill the skeleton's
          // {{choices.<id>}}, drop unpicked pages, apply a theme answer.
          // A refused answer stops here, before anything is written.
          const installedThemes = isObjectLike(HAXCMS.getThemes())
            ? Object.keys(HAXCMS.getThemes())
            : [];
          const answered = applySkeletonChoices(
            trustedSkeleton,
            req.body["build"]["choices"],
            installedThemes,
          );
          if (!answered.ok) {
            const failure = { message: answered.message };
            if (answered.choice) {
              failure.choice = answered.choice;
            }
            return res.status(400).json({ status: 400, data: failure });
          }
          trustedSkeleton = answered.skeleton;
          const trustedBuild = isObjectLike(trustedSkeleton.build)
            ? trustedSkeleton.build
            : {};
          if (
            typeof trustedBuild.structure === "string" &&
            trustedBuild.structure !== ""
          ) {
            build.structure = trustedBuild.structure;
          }
          if (
            typeof trustedBuild.type === "string" &&
            trustedBuild.type !== ""
          ) {
            build.type = trustedBuild.type;
          }
          build.items = Array.isArray(trustedBuild.items)
            ? trustedBuild.items
            : [];
          if (trustedBuild.files && typeof trustedBuild.files === "object") {
            filesToDownload = trustedBuild.files;
          }
          // the site config the Kit carries (regions, templates, theme
          // settings); only ever from a Kit resolved here, never the request
          if (isObjectLike(trustedBuild.config)) {
            kitConfig = trustedBuild.config;
          }
        }
      }
    }
    const useTrustedSkeleton =
      build &&
      build.structure === "from-skeleton" &&
      isObjectLike(trustedSkeleton);
    // An imported site brings back its own site config and lineage (what a
    // site zip's _config held; json-outline-schema ENTITIES.md, "Importing a
    // site zip carries its site config"). The person is making their own
    // site from their own upload, so this is the same as saving each record
    // through the routes afterwards, and it goes through the same entity
    // layer checks. Never alongside a Kit: a Kit's config comes only from
    // the Kit resolved here.
    let importConfig = null;
    let importLineage = null;
    if (build && build.structure === "import" && !useTrustedSkeleton) {
      if (isObjectLike(req.body["build"]["config"])) {
        importConfig = req.body["build"]["config"];
      }
      if (Array.isArray(req.body["build"]["lineage"])) {
        importLineage = req.body["build"]["lineage"];
      }
    }
    // sanitize name
    let name = HAXCMS.generateMachineName(req.body["site"]["name"]);
    // DRAFT plugin platform: site.before.create on the system engine (the site does not exist yet); a veto
    // refuses the request before a folder is made
    const pluginSystem = require("../../../lib/plugins/pluginSystem.js");
    const pluginOpts = {
      user: pluginSystem.userRecord(HAXCMS.getActiveUserName()),
    };
    const pluginPre = await pluginSystem.event(
      null,
      "site.before.create",
      {
        id: null,
        name: name.toLowerCase(),
        title:
          typeof req.body["site"]["title"] === "string"
            ? req.body["site"]["title"]
            : name,
        path: null,
        theme: null,
        owner: HAXCMS.getActiveUserName() || null,
      },
      pluginOpts,
    );
    if (pluginPre.veto) {
      const vetoStatus = pluginPre.veto.status || 409;
      return res.status(vetoStatus).json({
        status: vetoStatus,
        data: {
          message: pluginPre.veto.message,
          plugin: pluginPre.veto.plugin,
        },
      });
    }
    let site = await HAXCMS.loadSite(name.toLowerCase(), true, domain, build);
    // Security (SEC-PATH), PHP parity: newSite returns false when the boilerplate
    // copy is refused (traversal / escaping destination); answer with an
    // error envelope instead of dereferencing a missing site.
    if (!site || !site.manifest) {
      return res.status(500).json({
        status: 500,
        data: { message: "Unable to create site" },
      });
    }
    const supportedSiteLicenses = getSupportedSiteLicenseCodes();
    const requestedLicense =
      req.body &&
      req.body["site"] &&
      typeof req.body["site"]["license"] === "string"
        ? req.body["site"]["license"]
        : null;
    let normalizedSiteLicense = normalizeSiteLicenseValue(
      requestedLicense,
      supportedSiteLicenses,
    );
    if (
      !normalizedSiteLicense &&
      useTrustedSkeleton &&
      trustedSkeleton &&
      trustedSkeleton.site &&
      typeof trustedSkeleton.site.license === "string"
    ) {
      normalizedSiteLicense = normalizeSiteLicenseValue(
        trustedSkeleton.site.license,
        supportedSiteLicenses,
      );
    }
    if (normalizedSiteLicense) {
      site.manifest.license = normalizedSiteLicense;
    }
    // now get a new item to reference this into the top level sites listing
    let schema = new JSONOutlineSchemaItem();
    schema.id = site.manifest.id;
    schema.title = name;
    schema.location =
      HAXCMS.basePath +
      HAXCMS.sitesDirectory +
      "/" +
      site.manifest.metadata.site.name +
      "/index.html";
    schema.slug = schema.location;
    schema.metadata = {
      site: {},
      theme: {},
    };
    if (useTrustedSkeleton) {
      const trustedPlatform = getTrustedSkeletonPlatform(trustedSkeleton);
      if (isObjectLike(trustedPlatform)) {
        schema.metadata.platform = trustedPlatform;
      }
    }
    if (!isObjectLike(schema.metadata.platform)) {
      // platform settings scaffold (prevents front-end null handling)
      schema.metadata.platform = {
        audience: "expert",
        features: {},
        allowedBlocks: [],
      };
    }
    // store build provenance (structure/type) in case we need it
    // down the road. NOTE: build.items is intentionally NOT retained here.
    // Its only purpose was to create the pages/files on disk (via
    // HAXCMS.newSite()/addPage() above); once the site exists, the
    // manifest's own `items` array is the source of truth for the outline,
    // so keeping a second, redundant copy (with full page HTML in a
    // `contents`/`content` field for imports like WordPress) would only
    // bloat site.json on every page load.
    if (build && !useTrustedSkeleton) {
      const { items: _items, ...buildProvenance } = build;
      schema.metadata.build = buildProvenance;
    }
    schema.metadata.site.name = site.manifest.metadata.site.name;
    if (normalizedSiteLicense) {
      schema.metadata.site.license = normalizedSiteLicense;
    }
    let theme = HAXCMS.HAXCMS_DEFAULT_THEME;
    if (
      useTrustedSkeleton &&
      trustedSkeleton &&
      trustedSkeleton.site &&
      typeof trustedSkeleton.site.theme === "string" &&
      trustedSkeleton.site.theme !== ""
    ) {
      theme = trustedSkeleton.site.theme;
    } else if (
      req.body["site"]["theme"] &&
      typeof req.body["site"]["theme"] === "string"
    ) {
      theme = req.body["site"]["theme"];
    }
    if (typeof theme === "string") {
      theme = theme.trim().toLowerCase();
    }
    let themesAry = HAXCMS.getThemes();
    if (useTrustedSkeleton) {
      const trustedTheme = getTrustedSkeletonTheme(trustedSkeleton, themesAry);
      if (isObjectLike(trustedTheme)) {
        schema.metadata.theme = trustedTheme;
      }
    }
    // set when the theme is the site's own (custom build in build.siteFiles)
    let customThemeBuildKey = null;
    // look for a match so we can set the correct data
    if (
      !isObjectLike(schema.metadata.theme) ||
      Object.keys(schema.metadata.theme).length === 0
    ) {
      const requestSiteFiles =
        req.body["build"] && req.body["build"]["siteFiles"]
          ? req.body["build"]["siteFiles"]
          : null;
      const requestedCustomTheme =
        !useTrustedSkeleton && findCustomThemeBuildKey(requestSiteFiles)
          ? customThemeEntry(theme)
          : null;
      if (isObjectLike(themesAry) && isObjectLike(themesAry[theme])) {
        schema.metadata.theme = cloneJsonValue(
          themesAry[theme],
          themesAry[theme],
        );
      } else if (requestedCustomTheme) {
        // checked again once siteFiles are written (below)
        schema.metadata.theme = requestedCustomTheme;
        customThemeBuildKey = findCustomThemeBuildKey(requestSiteFiles);
      } else {
        return res.status(400).json({
          status: 400,
          data: {
            message: "Invalid theme supplied for site creation",
          },
        });
      }
    }
    if (!isObjectLike(schema.metadata.theme)) {
      schema.metadata.theme = {};
    }
    if (!isObjectLike(schema.metadata.theme.variables)) {
      schema.metadata.theme.variables = {};
    }
    // description for an overview if desired
    if (
      req.body["site"]["description"] &&
      req.body["site"]["description"] != "" &&
      req.body["site"]["description"] != null
    ) {
      schema.description = req.body["site"]["description"].replace(
        /<\/?[^>]+(>|$)/g,
        "",
      );
    } else if (
      useTrustedSkeleton &&
      trustedSkeleton &&
      trustedSkeleton.site &&
      trustedSkeleton.site.description &&
      typeof trustedSkeleton.site.description === "string"
    ) {
      schema.description = trustedSkeleton.site.description.replace(
        /<\/?[^>]+(>|$)/g,
        "",
      );
    }
    // site title: the machine name unless the request names one. Plain text
    // only; a title that is blank once markup is stripped keeps the name.
    const requestedTitle =
      typeof req.body["site"]["title"] === "string"
        ? toPlainText(req.body["site"]["title"]).trim()
        : "";
    if (!isBlankPageTitle(requestedTitle)) {
      schema.title = requestedTitle;
      site.manifest.title = requestedTitle;
    }
    // site logo (request does not control this): a skeleton's own logo,
    // else the Future Traveler as he looks today (hax:future-traveler)
    if (
      useTrustedSkeleton &&
      trustedSkeleton &&
      trustedSkeleton.site &&
      trustedSkeleton.site.logo &&
      typeof trustedSkeleton.site.logo === "string"
    ) {
      schema.metadata.site.logo = trustedSkeleton.site.logo;
    } else {
      schema.metadata.site.logo = "assets/future-traveler.png";
    }
    let icon = DEFAULT_CREATE_SITE_THEME_ICON;
    if (
      schema.metadata.theme.variables.icon &&
      typeof schema.metadata.theme.variables.icon === "string" &&
      schema.metadata.theme.variables.icon !== ""
    ) {
      icon = schema.metadata.theme.variables.icon;
    }
    schema.metadata.theme.variables.icon = icon;
    let hex = HAXCMS.HAXCMS_FALLBACK_HEX;
    if (
      schema.metadata.theme.variables.hexCode &&
      typeof schema.metadata.theme.variables.hexCode === "string" &&
      schema.metadata.theme.variables.hexCode !== ""
    ) {
      hex = schema.metadata.theme.variables.hexCode;
    }
    schema.metadata.theme.variables.hexCode = hex;
    let cssvar = DEFAULT_CREATE_SITE_THEME_CSS_VARIABLE;
    if (
      schema.metadata.theme.variables.cssVariable &&
      typeof schema.metadata.theme.variables.cssVariable === "string" &&
      schema.metadata.theme.variables.cssVariable !== ""
    ) {
      cssvar = schema.metadata.theme.variables.cssVariable;
    }
    schema.metadata.theme.variables.cssVariable = cssvar;
    let trustedSettings = null;
    if (useTrustedSkeleton) {
      trustedSettings = getTrustedSkeletonSettings(trustedSkeleton);
    }
    if (isObjectLike(trustedSettings)) {
      schema.metadata.site.settings = trustedSettings;
    } else {
      schema.metadata.site.settings = {};
    }
    if (!schema.metadata.site.settings.lang) {
      var systemDefaultLang =
        (HAXCMS.config.localization &&
          HAXCMS.config.localization.defaultLanguage) ||
        "en-US";
      schema.metadata.site.settings.lang = systemDefaultLang;
    }
    if (typeof schema.metadata.site.settings.publishPagesOn === "undefined") {
      schema.metadata.site.settings.publishPagesOn = true;
    }
    if (typeof schema.metadata.site.settings.canonical === "undefined") {
      schema.metadata.site.settings.canonical = true;
    }
    if (typeof schema.metadata.site.settings.pathauto === "undefined") {
      schema.metadata.site.settings.pathauto = true;
    }
    schema.metadata.site.created = Math.floor(Date.now() / 1000);
    schema.metadata.site.updated = Math.floor(Date.now() / 1000);
    // check for publishing settings being set globally in HAXCMS
    // this would allow them to fork off to different locations down stream
    schema.metadata.site.git = {};
    if (HAXCMS.config.site.git.vendor) {
      // shallow clone: schema.metadata.site.git is later deleted (below, once
      // the response schema no longer needs it) so that it isn't exposed in
      // the API response. site.manifest.metadata.site.git is mirrored from
      // this same object a few lines down (the `for (var key in
      // schema.metadata)` loop) and is still needed afterward to decide
      // whether to create the configured git branches. Without the clone,
      // both mirrors pointed at the SAME object, so deleting schema's copy
      // also wiped site.manifest's copy and the branch-creation checks below
      // always saw `undefined`, silently skipping git.createBranch().
      schema.metadata.site.git = { ...HAXCMS.config.site.git };
      delete schema.metadata.site.git.keySet;
      delete schema.metadata.site.git.email;
      delete schema.metadata.site.git.user;
    }
    // mirror the metadata information into the site's info
    // this means that this info is available to the full site listing
    // as well as this individual site. saves on performance / calls
    // later on if we only need to hit 1 file each time to get all the
    // data we need.
    for (var key in schema.metadata) {
      site.manifest.metadata[key] = schema.metadata[key];
    }
    site.manifest.metadata.node = {};
    site.manifest.metadata.node.fields = {};
    site.manifest.description = schema.description;
    // save the outline into the new site
    await site.manifest.save(false);
    // walk through files if any came across and save each of them. build.files
    // is best-effort: a single bad/undownloadable entry must not fail the whole
    // site, so skipped entries are collected into schema.warnings (returned as
    // data.warnings) and the site is still created. The SSRF/extension/path
    // guards inside importBuildFile still refuse to fetch or write anything
    // unsafe; they just no longer abort the request.
    if (filesToDownload && typeof filesToDownload === "object") {
      let fileIndex = 0;
      const fileWarnings = [];
      const offline = createOfflineHosts();
      for (var locationName in filesToDownload) {
        await importBuildFile(
          site,
          locationName,
          filesToDownload[locationName],
          fileIndex++,
          fileWarnings,
          offline,
        );
      }
      if (fileWarnings.length > 0) {
        schema.warnings = fileWarnings;
      }
      if (Object.keys(filesToDownload).length > 0) {
        await linkImportedPageFiles(site);
        // the files are in: page images get their size and small copy
        // (haxtheweb/issues#3578)
        if (
          (await describePageImages(site.siteDirectory, site.manifest.items)) >
          0
        ) {
          await site.manifest.save(false);
        }
      }
    }
    // download user-customized theme and custom files (imported from another instance)
    const siteFiles =
      req.body["build"] && req.body["build"]["siteFiles"]
        ? req.body["build"]["siteFiles"]
        : null;
    // the custom theme stays selected only if its build was written
    let customThemeBuildWritten = false;
    if (siteFiles && typeof siteFiles === "object") {
      for (const relativePath in siteFiles) {
        const normalizedPath = normalizeSiteFilePath(relativePath);
        if (!normalizedPath) {
          continue;
        }
        const downloadUrl = siteFiles[relativePath];
        if (typeof downloadUrl !== "string" || downloadUrl === "") {
          continue;
        }
        // a file staged by a site zip import (haxtheweb/issues#3405): written
        // only while site zip import is on, only from the bulk-import staging
        // root, and removed from there once used
        if (!/^https?:\/\//i.test(downloadUrl)) {
          if (
            siteZipImportEnabled() &&
            HAXCMSFile.isValidBulkImportStagedPath(downloadUrl)
          ) {
            try {
              const content = await fs.readFile(downloadUrl, "utf8");
              const targetPath = path.join(site.siteDirectory, normalizedPath);
              await fs.ensureDir(path.dirname(targetPath));
              await fs.writeFile(targetPath, content);
              if (relativePath === customThemeBuildKey) {
                customThemeBuildWritten = true;
              }
            } catch {
              // intentionally ignored, like a remote siteFile that fails
            }
            await fs.remove(downloadUrl).catch(() => {});
          }
          continue;
        }
        // Security (SEC-UPLOAD): the site's own JavaScript from a URL takes
        // the same rule as one from a site zip, and is refused before any
        // fetch (see isSiteScriptPath)
        if (isSiteScriptPath(normalizedPath) && !siteScriptImportAllowed()) {
          continue;
        }
        try {
          // SSRF guard: reject private/loopback/link-local/metadata targets
          // before fetching, matching the build.files baseline (GHSA-q862-gcgq-5m6g)
          const response = await safeFetch(downloadUrl);
          if (
            response.ok &&
            siteFileContentTypeAcceptable(response, normalizedPath)
          ) {
            const content = await response.text();
            const targetPath = path.join(site.siteDirectory, normalizedPath);
            await fs.ensureDir(path.dirname(targetPath));
            await fs.writeFile(targetPath, content);
            if (relativePath === customThemeBuildKey) {
              customThemeBuildWritten = true;
            }
          }
        } catch {
          // intentionally ignored
        }
      }
    }
    if (customThemeBuildKey && !customThemeBuildWritten) {
      // the build did not land (refused, unreachable, or site zip import
      // off): the site gets the default theme instead of one that can't load
      const defaultTheme =
        isObjectLike(themesAry) &&
        isObjectLike(themesAry[HAXCMS.HAXCMS_DEFAULT_THEME])
          ? cloneJsonValue(
              themesAry[HAXCMS.HAXCMS_DEFAULT_THEME],
              themesAry[HAXCMS.HAXCMS_DEFAULT_THEME],
            )
          : {};
      // the theme's own variables, the create defaults filling any gaps
      defaultTheme.variables = Object.assign(
        {},
        schema.metadata.theme.variables,
        isObjectLike(defaultTheme.variables) ? defaultTheme.variables : {},
      );
      schema.metadata.theme = defaultTheme;
      site.manifest.metadata.theme = defaultTheme;
      await site.manifest.save(false);
    }
    // a Kit's site config, once the pages exist and the theme is set; what
    // the entity layer refuses is skipped and reported, the site still made
    const siteConfig = useTrustedSkeleton ? kitConfig : importConfig;
    if (siteConfig) {
      const kitWarnings = await applyKitConfig(site, siteConfig, {
        systemDirectory: HAXCMS.configDirectory,
        haxcms: HAXCMS,
      });
      if (kitWarnings.length > 0) {
        schema.warnings = (
          Array.isArray(schema.warnings) ? schema.warnings : []
        ).concat(kitWarnings);
      }
    }
    // the lineage it was remixed from, checked like a PUT to the lineage
    // route; a refused lineage is reported and the site still made
    if (importLineage) {
      try {
        await lineageLib.save(site, importLineage);
      } catch (e) {
        if (!e || typeof e.code !== "string" || e.code === "site-locked") {
          throw e;
        }
        schema.warnings = (
          Array.isArray(schema.warnings) ? schema.warnings : []
        ).concat([{ type: "lineage", id: "lineage", reason: e.code }]);
      }
    }
    // the plugins the Kit turns on (haxtheweb/issues#3521), once its pages,
    // theme and config are in place and before the first commit, so what
    // the plugins set up is part of it; only a Kit resolved here names them,
    // except for an import, where only the ones the person kept are turned on
    if (useTrustedSkeleton) {
      const kitResult = await kitPlugins.enableKitPlugins(
        site,
        trustedSkeleton,
        isObjectLike(req.body["build"]) ? req.body["build"]["plugins"] : null,
        { user: pluginOpts.user },
      );
      if (kitResult) {
        schema.plugins = kitResult;
      }
    } else if (build && build.structure === "import") {
      const importResult = await kitPlugins.enableImportPlugins(
        site,
        req.body["build"]["plugins"],
        { user: pluginOpts.user },
      );
      if (importResult) {
        schema.plugins = importResult;
      }
    }
    // the Waypoints this install sets up for every site (haxtheweb/issues#3422),
    // written on the install side; the record is private, outside the site
    // folder. A name left out is reported and the site still made
    const lockWarnings = await publishing.applyInstallLocks(site, HAXCMS);
    if (lockWarnings.length > 0) {
      schema.warnings = (
        Array.isArray(schema.warnings) ? schema.warnings : []
      ).concat(lockWarnings);
    }
    // main site schema doesn't care about publishing settings. NOTE:
    // site.manifest.metadata.site is the SAME object as schema.metadata.site
    // (aliased a few lines up by the `for (var key in schema.metadata)` mirror
    // loop), so this delete also strips .git off site.manifest.metadata.site.
    // Capture the branch names we still need for git.createBranch() below
    // BEFORE deleting, instead of re-reading them from the now-stale object.
    const configuredStaticBranch =
      schema.metadata.site.git && schema.metadata.site.git.staticBranch;
    const configuredBranch =
      schema.metadata.site.git && schema.metadata.site.git.branch;
    delete schema.metadata.site.git;

    try {
      const git = new GitPlus({
        dir: site.siteDirectory,
        cliVersion: await HAXCMS.gitTest(),
      });
      git.setDir(site.siteDirectory);
      await git.init();
      await git.add();
      // haxtheweb/issues#3191: sanitize the user-supplied title like every
      // other commit, and prefix with the request's op (createSite or the
      // importer that called it)
      await git.commit(
        formatCommitMessage(
          sanitizeGitCommitMessage(
            "A new journey begins: " +
              site.manifest.title +
              " (" +
              site.manifest.id +
              ")",
          ),
        ),
      );
      // make a branch but dont use it
      if (configuredStaticBranch) {
        await git.createBranch(configuredStaticBranch);
      }
      if (configuredBranch) {
        await git.createBranch(configuredBranch);
      }
    } catch {
      // intentionally ignored
    }
    await pluginSystem.event(
      null,
      "site.after.create",
      pluginSystem.siteSummary(site),
      pluginOpts,
    );
    // Security (SEC-SESSION): the new site's token, so the caller can use its
    // site API without another request. Bound to the person who made this
    // request, as connectionSettings binds it; on the answer only, never in
    // the site or its listing record.
    const siteToken = HAXCMS.getRequestToken(
      (HAXCMS.getRequestAuthenticatedUserName(req) ||
        HAXCMS.getActiveUserName()) +
        ":" +
        site.manifest.metadata.site.name,
    );
    res.send({
      status: 200,
      data: Object.assign({}, schema, { siteToken }),
      id: schema.id,
      slug: schema.slug,
      link:
        HAXCMS.basePath +
        HAXCMS.sitesDirectory +
        "/" +
        site.manifest.metadata.site.name +
        "/",
    });
  } else {
    res
      .status(403)
      .json({ status: 403, data: { message: "Authentication required" } });
  }
}
/**
 * #3060: bring one build.files entry into the site. Importers hand over
 * remote files as http(s) URLs, so a URL is fetched through safeFetch (the
 * SSRF baseline siteFiles uses) into the bulk-import staging root. From there
 * every entry takes the same path: the staged-path check, then a bulk-import
 * HAXCMSFile.save that validates the content and records the file entity in
 * files.json. Ingestion is best-effort: any entry that is unsafe or cannot be
 * fetched/saved is skipped rather than failing the site.
 *
 * Returns false for an invalid entry (unsafe name, disallowed extension, or a
 * source that is neither an http(s) URL nor a valid staged path) and true
 * otherwise (including a URL that could not be fetched or a file HAXCMSFile.save
 * rejected internally, where no entity is created). This boolean contract is
 * exercised directly by the unit suite, so it must not change shape.
 *
 * When an optional `warnings` array is passed, every skip is recorded as
 * {file, reason} so createSite can surface data.warnings on its 200 response
 * instead of aborting with 400. The collector is intentionally optional so the
 * boolean-only call path used by tests behaves exactly as before.
 */
async function importBuildFile(
  site,
  locationName,
  downloadLocation,
  index,
  warnings,
  offline = null,
) {
  const normalizedImportName = normalizeBulkImportName(locationName);
  if (!normalizedImportName) {
    if (warnings) {
      warnings.push({
        file: locationName,
        reason: "Invalid file name in build.files",
      });
    }
    return false;
  }
  if (!SAFE_BULK_IMPORT_EXTENSION_REGEX.test(normalizedImportName)) {
    if (warnings) {
      warnings.push({
        file: locationName,
        reason: "Disallowed file extension in build.files",
      });
    }
    return false;
  }
  // haxtheweb/issues#3054: a format turned off in Media settings is skipped
  // before anything is downloaded, and says why (the save would refuse it)
  if (
    !isUploadFormatAccepted(
      await readMediaSettings(HAXCMS),
      path.extname(normalizedImportName),
    )
  ) {
    if (warnings) {
      warnings.push({
        file: locationName,
        reason: "File format turned off in Media settings",
      });
    }
    return false;
  }
  let downloaded = null;
  if (
    typeof downloadLocation === "string" &&
    /^https?:\/\//i.test(downloadLocation)
  ) {
    const skipped = offline && offline.gaveUpOn(downloadLocation);
    downloaded = await stageRemoteFile(
      downloadLocation,
      getBulkImportStagingRoot(),
      index,
      normalizedImportName,
      offline,
    );
    if (!downloaded) {
      if (warnings) {
        warnings.push({
          file: locationName,
          reason: skipped
            ? "Not downloaded: its website stopped answering"
            : "Remote file could not be downloaded",
        });
      }
      return true;
    }
    downloadLocation = downloaded;
  }
  const valid = HAXCMSFile.isValidBulkImportStagedPath(downloadLocation);
  if (!valid) {
    if (warnings) {
      warnings.push({
        file: locationName,
        reason: "Invalid bulk import source path in build.files",
      });
    }
    return false;
  }
  const upload = {
    name: normalizedImportName,
    tmp_name: downloadLocation,
    path: downloadLocation,
    "bulk-import": true,
  };
  if (downloaded) {
    // a download carries its size so the site's maxUploadSizeMb applies (SEC-UPLOAD)
    upload.size = fs.statSync(downloaded).size;
  }
  // check for a file upload; we block a few formats by design. save() can still
  // reject the content (MIME/extension mismatch, over the size limit, symlink
  // TOCTOU, etc.) after the staged-path check passed; surface that reason too
  // so the caller knows why no entity was created.
  const saveResult = await new HAXCMSFile().save(upload, site);
  if (warnings && saveResult && saveResult.status !== 200) {
    const reason =
      saveResult.data &&
      typeof saveResult.data.message === "string" &&
      saveResult.data.message
        ? saveResult.data.message
        : "File rejected during build.files import";
    warnings.push({ file: locationName, reason: reason });
  }
  // save moves an accepted file into the site; a download it rejected is dropped
  if (downloaded) {
    fs.removeSync(downloaded);
  }
  return true;
}

/**
 * #3043: point each page at the file entities its content references, once
 * the imported files exist. createSite writes the pages before it ingests
 * build.files, so page.metadata.files cannot be set as each page is written.
 * Identity comes from files.json through the Entity API, as it does for the
 * docx import and for page saves; the FileStorage is created after the ingest
 * so it reads the records the ingest just wrote. Returns the pages linked.
 */
async function linkImportedPageFiles(site) {
  const fileStorage = FileStorage.registerOn(new EntityRegistry(site));
  let linked = 0;
  for (const page of site.manifest.items) {
    const content = await site.getPageContent(page);
    const uuids = [];
    for (const reference of FileContentScanner.extractFileReferences(content)) {
      const uuid = await fileStorage
        .getDataStore()
        .resolveUuidByPath(reference);
      const entity = uuid ? fileStorage.load(uuid) : null;
      if (entity && uuids.indexOf(entity.getUuid()) === -1) {
        uuids.push(entity.getUuid());
      }
    }
    if (uuids.length > 0) {
      if (!page.metadata || typeof page.metadata !== "object") {
        page.metadata = {};
      }
      page.metadata.files = uuids;
      linked++;
    }
  }
  if (linked > 0) {
    await site.manifest.save(false);
  }
  return linked;
}

module.exports = createSite;
// exported for direct unit testing
module.exports.importBuildFile = importBuildFile;
module.exports.normalizeSiteFilePath = normalizeSiteFilePath;
module.exports.linkImportedPageFiles = linkImportedPageFiles;
module.exports.getSupportedSiteLicenseCodes = getSupportedSiteLicenseCodes;
module.exports.normalizeSiteLicenseValue = normalizeSiteLicenseValue;
