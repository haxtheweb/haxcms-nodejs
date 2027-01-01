const fs = require("fs-extra");
const path = require("path");
const crypto = require("crypto");
const JWT = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const { stripTags } = require("./phpStrings.js");
const { bootImportsMarkup } = require("./bootImports.js");
const { viewTransitionsMarkup } = require("./viewTransitions.js");
const GitPlus = require("./GitPlus.js");
const { formatCommitMessage, getCommitContext } = require("./commitContext.js");
const JSONOutlineSchema = require("./JSONOutlineSchema.js");
const {
  getLicenseMap,
  applyLicenseOptions,
  isAllRightsReserved,
} = require("./licenses.js");
const {
  discoverConfigPath,
  createdOnTheFly: configCreatedOnTheFly,
} = require("./discoverConfigPath.js");
const {
  applyManagedPolicy,
  getManagedFilePolicy,
  getSecurityTxtExpires,
} = require("./managedFiles.js");
const { resolveContainedPath, hasTraversal } = require("./pathConfinement.js");
const contentDerivedCache = require("./contentDerivedCache.js");
const { installAccount } = require("./installAccount.js");

// site directory => { tail, waiting }: the git pushes queued for that site
// (haxtheweb/issues#3293). Invariant: pushes to one site run one after
// another; a push asked for while another is still waiting to start is
// covered by that one, which pushes whatever the branch holds when it runs.
// A push that fails is left for the next commit's push, as before.
const sitePushes = new Map();
function queueSitePush(siteDirectory, push) {
  const state = sitePushes.get(siteDirectory) || {
    tail: Promise.resolve(),
    waiting: null,
  };
  if (state.waiting) {
    return state.waiting;
  }
  const run = state.tail.then(async () => {
    state.waiting = null;
    try {
      await push();
    } catch {
      // intentionally ignored, as a failed push always was
    }
  });
  state.waiting = run;
  state.tail = run;
  sitePushes.set(siteDirectory, state);
  run.then(() => {
    if (sitePushes.get(siteDirectory) === state && state.tail === run) {
      sitePushes.delete(siteDirectory);
    }
  });
  return run;
}
const {
  cleanTitleRule,
  generateSlugRule,
  joinSlugSegments,
  reserveSlugRoutes,
} = require("./slugRules.js");
const {
  trimTrailingSlashes,
  trimSlashes,
  stripAngleTags,
  removeBackslashesBeforeQuote,
  closingCustomElementNames,
  findPageBreakSections,
  matchAttributes,
} = require("./linearText.js");
// may need to change as we get into CLI integration
// The root always ends with a separator: much of this file builds paths as
// HAXCMS_ROOT + "<name>", so a HAXCMS_ROOT set without one ("/srv/hax") would
// put the sites folder beside the root ("/srv/hax_sites"), where the static
// routes never look.
function withTrailingSeparator(value) {
  const root = String(value);
  return /[\\/]$/.test(root) ? root : root + path.sep;
}
const HAXCMS_ROOT = withTrailingSeparator(
  process.env.HAXCMS_ROOT || path.join(process.cwd(), "/"),
);
const { syncIndentToDepth } = require("./outlineUpkeep.js");
const siteRedirects = require("./siteRedirects.js");
const HAXCMS_DEFAULT_THEME = "clean-two";
const HAXCMS_FALLBACK_HEX = "#3f51b5";
// Scoped .htaccess written into every site's .well-known/agent-skills/ dir.
// CORS open so browser-based agents on other origins can fetch the index +
// skills; script-execution hardening so a slipped-through script file can never
// run server-side. The discovery index only ships .md/.json/.txt; this is
// defense in depth. Harmless on Node/static-hosted sites (ignored).
const HAXCMS_AGENT_SKILLS_HTACCESS = `# HAXcms Agent Skills discovery (agentskills.io v0.2.0)
# CORS: open so browser-based agents on other origins can fetch the index + skills.
<IfModule mod_headers.c>
  Header set Access-Control-Allow-Origin "*"
  Header set Vary "Origin"
</IfModule>
# Defense in depth: the discovery index only ships .md/.json/.txt, but harden
# so a slipped-through script file can never execute server-side here.
<FilesMatch "\\.(php|phtml|php[3-7]|phps|pht|sh|cgi|pl|py)$">
  RemoveHandler .php .phtml .php3 .php4 .php5 .php7
  SetHandler text/plain
  ForceType text/plain
</FilesMatch>
`;
/**
 * The site-relative location of a page's HTML when it is safe to emit as a
 * preload hint, else "". Only plain relative paths are allowed: no scheme,
 * no leading slash or backslash, no parent-directory segments, no query.
 * Mirrors HAXCMSSite::getPreloadablePageLocation in haxcms-php.
 */
// DDD's Latin Roboto face, under build/es6/node_modules; preloaded by
// getSiteMetadata for sites that render on DDD's fonts
const DDD_FONT_PRELOAD =
  "@haxtheweb/d-d-d/lib/fonts/roboto/roboto-latin-wght-normal.woff2";
function getPreloadablePageLocation(page) {
  if (!page || typeof page.location !== "string") {
    return "";
  }
  const location = page.location.trim();
  if (
    location === "" ||
    location === "hax-internal-route.html" ||
    location.indexOf("://") !== -1 ||
    location.charAt(0) === "/" ||
    location.indexOf("\\") !== -1 ||
    location.indexOf("?") !== -1 ||
    location.indexOf("#") !== -1 ||
    hasTraversal(location) ||
    !/\.html$/i.test(location)
  ) {
    return "";
  }
  return location;
}
// Full HAX agent skill catalog (agentskills.io index) maintained in PRAW.
// Linked from every site's llms.txt for skills the site does not ship.
const HAX_SKILL_CATALOG_URL =
  "https://raw.githubusercontent.com/haxtheweb/praw/stable/skills/index.json";
// the static copy's description of its readable files (getStaticOpenApi)
const STATIC_OPENAPI_FILE = "openapi.json";
// haxtheweb/issues#3131: agents stop reading an llms.txt past 100,000
// characters, so the page list keeps to a budget (bytes of UTF-8, the same
// count haxcms-php makes; never fewer than characters), leaving room for the
// rest of the file and anything a build appends. Mirrors PHP
// HAXCMSSite::LLMS_PAGES_BUDGET / llmsPageLines.
const LLMS_PAGES_BUDGET = 75000;
// the line that tells agents where the rest is, when the list was trimmed
const LLMS_TRIMMED_NOTE =
  "): This site is too large to list in full here; llms-full.txt has every page and sitemap.xml every address.";

/**
 * Each item's depth in the outline (0 for top level), by id, following
 * parent links; a missing parent or a loop ends the walk.
 * @param {Array} items site.json items
 * @returns {Map<string, number>}
 */
function llmsOutlineDepths(items) {
  const parentOf = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (item && item.id != null) {
      parentOf.set(
        String(item.id),
        item.parent != null && item.parent !== "" ? String(item.parent) : "",
      );
    }
  }
  const depths = new Map();
  for (const id of parentOf.keys()) {
    let depth = 0;
    let at = parentOf.get(id);
    const seen = new Set([id]);
    while (at !== "" && parentOf.has(at) && !seen.has(at)) {
      seen.add(at);
      depth++;
      at = parentOf.get(at);
    }
    depths.set(id, depth);
  }
  return depths;
}

/**
 * The page list llms.txt carries: every page with its summary when that
 * fits LLMS_PAGES_BUDGET; else every page by title alone; else the
 * outline's top levels by title (as many whole levels as fit); else the
 * first pages in outline order that fit. complete is false when anything
 * (a summary or a page) was left out.
 * @param {Array<{full: string, short: string, depth: number}>} entries
 * @returns {{lines: string[], complete: boolean}}
 */
function llmsPageLines(entries) {
  const size = (list) =>
    list.reduce(
      (total, line) => total + Buffer.byteLength(line, "utf8") + 1,
      0,
    );
  const full = entries.map((entry) => entry.full);
  if (size(full) <= LLMS_PAGES_BUDGET) {
    return { lines: full, complete: true };
  }
  const short = entries.map((entry) => entry.short);
  if (size(short) <= LLMS_PAGES_BUDGET) {
    return { lines: short, complete: false };
  }
  const deepest = entries.reduce((max, entry) => Math.max(max, entry.depth), 0);
  for (let depth = deepest - 1; depth >= 0; depth--) {
    const kept = entries
      .filter((entry) => entry.depth <= depth)
      .map((entry) => entry.short);
    if (size(kept) <= LLMS_PAGES_BUDGET) {
      return { lines: kept, complete: false };
    }
  }
  const first = [];
  let total = 0;
  for (const entry of entries) {
    const add = Buffer.byteLength(entry.short, "utf8") + 1;
    if (total + add > LLMS_PAGES_BUDGET) {
      break;
    }
    first.push(entry.short);
    total += add;
  }
  return { lines: first, complete: false };
}

// Minimal HTML entity decoding for llms.txt summaries (mirrors PHP
// html_entity_decode for the entities authored content commonly contains).
function decodeLLMSEntities(text = "") {
  const named = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    "#39": "'",
  };
  return String(text).replace(
    /&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi,
    (match, entity) => {
      const key = entity.toLowerCase();
      if (key.startsWith("#x")) {
        return String.fromCodePoint(parseInt(key.slice(2), 16));
      }
      if (key.startsWith("#")) {
        return String.fromCodePoint(parseInt(key.slice(1), 10));
      }
      return Object.prototype.hasOwnProperty.call(named, key)
        ? named[key]
        : match;
    },
  );
}
const SITE_FILE_NAME = "site.json";
// Security (SEC-SESSION): grace window in seconds during which the immediately
// previous refresh-token jti is still accepted, so concurrent multi-tab
// refreshes don't mutually invalidate. Mirrors PHP HAXCMS_REFRESH_GRACE_SECONDS.
const HAXCMS_REFRESH_GRACE_SECONDS = 30;
// Security (SEC-DEPLOY): one-time file (mode 0600, config dir) that receives
// the seeded admin password instead of printing it to non-interactive stderr.
const SEEDED_PASSWORD_FILENAME = ".initial-admin-password";

// Refresh-token lifetime (24h). Also bounds how long revocation tombstones are
// kept: no token of a revoked family can outlive this (+60s clock tolerance).
const REFRESH_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;
// Safeguard config.json loading (haxtheweb/issues#2967): the config.json
// read/boot path must NEVER write, copy, or overwrite anything on disk. A
// missing file, an empty file, and a corrupt/unparseable file are all just
// different triggers for the exact same in-memory-only fallback.
//
// Load config.json from configDirectory as a pure read (never writes, never
// creates, never copies anything to disk). Missing / empty / corrupt files
// are all normalized to the same in-memory-only fallback: read the shipped
// boilerplate config.json fresh from disk (read-only) and, if that also
// fails, fall back to a minimal hand-built object. The real cause is logged
// server-side via console.error only — never leaked to any HTTP response, and
// this function never throws.
function loadConfigJson(configDirectory) {
  const configPath = path.join(configDirectory, "config.json");
  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, { encoding: "utf8", flag: "r" });
      return JSON.parse(raw);
    } catch (e) {
      console.error(
        "[HAXCMS] config.json exists but failed to parse; falling back to an in-memory default (no files were modified). Parse error: " +
          e.message,
      );
    }
  } else {
    console.error(
      "[HAXCMS] config.json was not found; falling back to an in-memory default (no files were created).",
    );
  }
  // in-memory-only fallback shared by the missing and corrupt/empty cases.
  // Read the boilerplate config.json fresh each time — read-only, never
  // written anywhere.
  try {
    const boilerplateConfigPath = path.join(
      __dirname,
      "/../boilerplate/systemsetup/config.json",
    );
    const raw = fs.readFileSync(boilerplateConfigPath, {
      encoding: "utf8",
      flag: "r",
    });
    return JSON.parse(raw);
  } catch (e) {
    console.error(
      "[HAXCMS] boilerplate config.json could not be read/parsed either; using a minimal built-in fallback. Cause: " +
        e.message,
    );
    return {
      themes: {},
      security: {},
      site: { settings: {}, git: {}, static: {}, publishers: {} },
      mcp: { enabled: false, readOnly: true },
      deploymentProfile: "single-site",
    };
  }
}
// HAXCMSSite which overlaps heavily and is referenced here often
// a short search word that is kept: it has a digit, or it is written in a
// script that does not put spaces between words
// (from the fixed Unicode tables, so it does not depend on the runtime's
// Unicode version; haxtheweb/issues#3394)
const unicodeTables = require("./unicodeTables.js");
const { currentRequest } = require("./requestContext.js");
const SEARCH_WORD_KEPT_SHORT = unicodeTables.searchKeepShort;
const SEARCH_WORD_BREAK = unicodeTables.notLetterOrNumberRun();
const {
  rebuildAlternateFormatsLogged,
} = require("./rebuildAlternateFormatsLogged.js");
const JSONOutlineSchemaItem = require("./JSONOutlineSchemaItem.js");
const FeedMe = require("./RSS.js");
const TurndownService = require("turndown");
const canonicalFormat = require("./canonicalFormat.js");
const sharp = require("sharp");
const util = require("node:util");
const child_process = require("child_process");
const {
  sanitizeHTMLForStorage,
  sanitizeURLValue,
  escapeHTMLAttribute,
  escapeXMLValue,
} = require("./sanitizeContent.js");
const { materializeInlineImages } = require("./materializeInlineImages.js");
const { rebuildPageMedia } = require("./pageMedia.js");
const { cutPageImages, rebuildPageImages } = require("./pageImageCuts.js");
const { describePageImage, describePageImages } = require("./pageImageInfo.js");
const {
  applyPageMetadata,
  applyNewPageFlags,
  pageTimestamps,
  toPlainText,
  isBlankPageTitle,
  DEFAULT_PAGE_TITLE,
} = require("./sanitizePageMetadata.js");
const { readDefaultStarterItems } = require("./skeletonSettings.js");
const { normalizeSameAsList } = require("./sameAs.js");
const siteDiscovery = require("./siteDiscovery.js");
const traceRecorder = require("./plugins/traceRecorder.js");
/**
 * Whether a describe.before result is still a schema.org graph core can
 * write: a list of plain objects that each have an @type (spec/06)
 * @param {*} graph
 * @returns {boolean}
 */
function isDescribedGraph(graph) {
  return (
    Array.isArray(graph) &&
    graph.every(
      (node) =>
        node !== null &&
        typeof node === "object" &&
        !Array.isArray(node) &&
        typeof node["@type"] === "string" &&
        node["@type"] !== "",
    )
  );
}
// Security (SEC-EXEC): argument-array git calls (no shell string)
const execFile = util.promisify(child_process.execFile);
// scrypt parameters for stored password hashes (hashPassword / verify*)
const SCRYPT_PASSWORD_OPTIONS = {
  N: 16384,
  r: 8,
  p: 1,
  maxmem: 32 * 1024 * 1024,
};
const scryptAsync = util.promisify(crypto.scrypt);
const turndownService = new TurndownService();
turndownService.keep(function (node) {
  return node && node.nodeName && String(node.nodeName).indexOf("-") !== -1;
});
// Twig PHP-constant function (ported from PHP HAXcms). The service-worker.js
// boilerplate template uses {{ swhash|json_encode(constant('JSON_PRETTY_PRINT'))|raw }},
// but Twig.js has no built-in `constant` function (PHP Twig does). Without this
// registration, rebuildManagedFiles() throws while rendering service-worker.js
// and the catch swallows the error, leaving the raw boilerplate (unrendered
// {{ swhash... }} / {% if cdnRegex %}) on disk. Register a static allowlist
// of the PHP JSON_* constants the templates reference; return null for anything
// else so no env/global leaks (mirrors create CLI's ensureTwigConstantFunction).
const Twig = require("twig");
const managedFilesStamp = require("./managedFilesStamp.js");
const TWIG_PHP_CONSTANTS = {
  JSON_PRETTY_PRINT: 128,
  JSON_HEX_TAG: 1,
  JSON_HEX_AMP: 2,
  JSON_HEX_APOS: 4,
  JSON_HEX_QUOT: 8,
  JSON_FORCE_OBJECT: 16,
  JSON_NUMERIC_CHECK: 32,
  JSON_UNESCAPED_SLASHES: 64,
  JSON_UNESCAPED_UNICODE: 256,
};
Twig.extendFunction("constant", function constantLookup(name) {
  if (typeof name !== "string") {
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(TWIG_PHP_CONSTANTS, name)) {
    return TWIG_PHP_CONSTANTS[name];
  }
  return null;
});
/**
 * Security (SEC-EXEC): sanitize a git commit message to a
 * conservative form before it reaches git-interface, which string-splits the
 * command and only escapes single quotes. Shared by gitCommit() and the
 * initial newSite() commit so site titles cannot inject git arguments.
 */
function sanitizeGitCommitMessage(msg) {
  // haxtheweb/issues#3191: whitespace (tabs, newlines) becomes one space
  // first so words are not glued together when control chars are dropped
  var safeMsg = String(msg || "Committed changes")
    .replace(/\s+/g, " ")
    .replace(/[\x00-\x1f\x7f'"\\]/g, "")
    .trim()
    .substring(0, 200);
  if (safeMsg === "") {
    safeMsg = "Committed changes";
  }
  return safeMsg;
}
// Security (SEC-EXEC): branch names must start alphanumeric (no leading `-` so
// they can never be read as a git option) and use only safe characters.
const GIT_BRANCH_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._\-/]*$/;
/**
 * Security (SEC-EXEC): a git remote URL is only accepted when it is https:// or
 * scp-style git@host:path, contains no whitespace / quotes / backslashes /
 * control characters (git-interface splits commands on whitespace), and does
 * not use the ext:: transport (arbitrary command execution) anywhere.
 */
function isSafeGitRemoteUrl(url) {
  if (typeof url !== "string" || url === "") {
    return false;
  }
  if (!/^(https:\/\/|git@)/.test(url)) {
    return false;
  }
  if (/[\s'"\\\x00-\x1f\x7f]/.test(url)) {
    return false;
  }
  if (/ext::/i.test(url) || url.indexOf("--") === 0) {
    return false;
  }
  return true;
}
/**
 * Process-wide cache of parsed JSON build artifacts (wc-registry.json,
 * wc-registry-graph.json) keyed by absolute path. An entry is reused only
 * while the file's mtime and size are unchanged, so a rebuilt registry is
 * picked up on the next request. Page views look the registry up once per
 * custom tag, so this replaces a read + JSON.parse per lookup with one stat.
 * Callers must treat the returned object as read-only (all current ones do).
 * Parse errors are not cached; they throw so the caller's fallback applies.
 */
const parsedJsonFileCache = new Map();
function readJsonFileCached(filePath) {
  const stat = fs.statSync(filePath);
  const cached = parsedJsonFileCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.data;
  }
  const data = JSON.parse(
    fs.readFileSync(filePath, { encoding: "utf8", flag: "r" }),
  );
  parsedJsonFileCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    data: data,
  });
  return data;
}
/**
 * index.html files already checked by maybeUpgradeLegacyBootstrap() and found
 * to be modern, keyed by path, with the mtime and size seen at the check. A
 * changed file is read again, so a legacy bootstrap copied in later is still
 * upgraded. Only the "not legacy" answer is remembered.
 */
const modernBootstrapIndexCache = new Map();
/**
 * Managed-files fingerprint of this install (managedFilesStamp.js), kept with
 * the stat signature it was hashed at so the templates are hashed again only
 * when one changes on disk.
 */
let managedFilesFingerprintMemo = null;
/**
 * Site folders already found current for a fingerprint in this process, so a
 * loaded site reads its stamp once, not on every request.
 */
const managedFilesCurrentCache = new Map();
/**
 * `git --version` output, looked up once per process instead of once per
 * commit. Failures are not cached, so git installed later is still found.
 */
let cachedGitVersion = null;
async function gitVersionCached() {
  if (cachedGitVersion !== null) {
    return cachedGitVersion;
  }
  try {
    const { stdout } = await execFile("git", ["--version"]);
    cachedGitVersion = stdout;
    return stdout;
  } catch {
    return null;
  }
}
/**
 * haxtheweb/issues#3201: where a site's version control lives, from its folder.
 *   "own"    the site folder is a git work tree root (a .git folder, or a
 *            .git file for worktrees and submodules)
 *   "parent" no .git of its own, but an enclosing folder has one. That repo
 *            owns versioning (a HAXsite kept inside a larger repo), so HAXcms
 *            must not commit, revert, push or set remotes there.
 *   "none"   not inside any repo. gitCommit() makes the site its own repo
 *            first, as haxcms-php's Git::open($dir, true) does.
 * Mirrors HAXCMSSite::gitScope() in haxcms-php.
 */
function siteGitScope(dir) {
  if (typeof dir !== "string" || dir === "") {
    return "none";
  }
  var current = path.resolve(dir);
  if (fs.existsSync(path.join(current, ".git"))) {
    return "own";
  }
  var parent = path.dirname(current);
  while (parent !== current) {
    if (fs.existsSync(path.join(parent, ".git"))) {
      return "parent";
    }
    current = parent;
    parent = path.dirname(current);
  }
  return "none";
}
/**
 * Security (SEC-SANITIZE): managed templates that embed the site title/description,
 * and the per-format escaping applied to those two values (same in PHP).
 * Twig autoescape stays off for all of them; the values are pre-escaped for
 * their context instead, so `Tom's R&D` stays literal in JSON/markdown:
 *  - json: escaped as JSON string contents (JSON.stringify(v).slice(1, -1))
 *  - xml:  escapeXMLValue (&, <, >, ", ')
 *  - text: no escaping (control-char/backslash rule only)
 *  - html: escapeHTMLAttribute (&, <, >, ", '), the same output as PHP Twig's
 *          html autoescape; index.html also escapes the other values it
 *          prints (see MANAGED_HTML_TEMPLATE_KEYS)
 */
const MANAGED_TEMPLATE_TEXT_FORMATS = {
  "manifest.json": "json",
  "package.json": "json",
  "imsmanifest.xml": "xml",
  "llms.txt": "text",
  "index.html": "html",
  "ghpages.html": "html",
};
// Security (SEC-SANITIZE): every value an html managed template prints is
// escaped, matching PHP where Twig's html autoescape covers all of them
const MANAGED_HTML_TEMPLATE_KEYS = [
  "lang",
  "hexCode",
  "metaDescription",
  "socialImage",
];
// Security (SEC-SANITIZE): managed templates that are not HTML pages. Every
// other string value they print (short name, theme color, icon paths, lang,
// domain, base path) is HTML-escaped, the output PHP Twig's autoescape gives
// those same values, so a quote or angle bracket in site settings cannot
// close the JSON string or XML node it is printed in.
const MANAGED_ESCAPE_ALL_TEMPLATES = [
  "manifest.json",
  "package.json",
  "imsmanifest.xml",
  "browserconfig.xml",
  "robots.txt",
  "llms.txt",
];
/**
 * Security (SEC-SANITIZE): parity contract with PHP: before rendering managed
 * JSON/XML, title/description have CR, LF and TAB replaced by a space and every
 * other control character (U+0000-U+001F, U+007F) and every backslash
 * dropped. html autoescape does not touch these, and a raw newline or `\`
 * inside a JSON string makes manifest.json / package.json unparseable.
 * Non-string values are returned unchanged.
 */
function sanitizeManagedTemplateText(value) {
  if (typeof value !== "string") {
    return value;
  }
  return value.replace(/[\r\n\t]/g, " ").replace(/[\x00-\x1f\x7f\\]/g, "");
}
/**
 * Security (SEC-SANITIZE): escape an already rule-sanitized title/description for
 * the managed template format ('json' | 'xml' | 'text').
 */
function escapeManagedTemplateText(value, format) {
  if (value === null || value === undefined) {
    return "";
  }
  const text = sanitizeManagedTemplateText(String(value));
  if (format === "json") {
    return JSON.stringify(text).slice(1, -1);
  }
  if (format === "xml") {
    return escapeXMLValue(text);
  }
  if (format === "html") {
    return escapeHTMLAttribute(text);
  }
  return text;
}
/**
 * Security (SEC-SANITIZE): template variables for one managed file: title and
 * description escaped for that file's format, everything else unchanged.
 */
function managedTemplateVarsFor(fileName, templateVars) {
  const format = Object.prototype.hasOwnProperty.call(
    MANAGED_TEMPLATE_TEXT_FORMATS,
    fileName,
  )
    ? MANAGED_TEMPLATE_TEXT_FORMATS[fileName]
    : null;
  const escapeAll = MANAGED_ESCAPE_ALL_TEMPLATES.indexOf(fileName) !== -1;
  if (!format && !escapeAll) {
    return templateVars;
  }
  const vars = Object.assign({}, templateVars);
  if (escapeAll) {
    Object.keys(vars).forEach((key) => {
      if (typeof vars[key] === "string") {
        vars[key] = escapeHTMLAttribute(vars[key]);
      }
    });
  }
  if (format) {
    vars.title = escapeManagedTemplateText(templateVars.title, format);
    vars.description = escapeManagedTemplateText(
      templateVars.description,
      format,
    );
  }
  if (format === "html") {
    MANAGED_HTML_TEMPLATE_KEYS.forEach((key) => {
      vars[key] = escapeManagedTemplateText(templateVars[key], format);
    });
  }
  return vars;
}
// a site object
// The boilerplate ships assets/icon-<n>x<n>.png at 48 to 512; the 16 and
// 32 pixel sizes (favicon) are the 32x32 assets/favicon.png, so pages never
// link an icon that does not exist.
function defaultIconPath(height, width) {
  if (String(height) === "16" || String(height) === "32") {
    return "assets/favicon.png";
  }
  return "assets/icon-" + height + "x" + width + ".png";
}

// the no-git-identity warning is printed once per process
let gitFallbackIdentityWarned = false;
class HAXCMSSite {
  constructor() {
    this.name;
    this.manifest;
    this.directory;
    this.basePath = "/";
    this.language = "en-us";
    this.siteDirectory;
  }
  /**
   * Load a site based on directory and name. Assumes multi-site mode
   */
  async load(directory, siteBasePath, name) {
    this.name = name;
    let tmpname = decodeURIComponent(name);
    tmpname = HAXCMS.cleanTitle(tmpname, false);
    this.basePath = siteBasePath;
    this.directory = directory;
    // Security (SEC-PATH): the site name comes from
    // the request; prove the site folder resolves strictly inside the sites
    // directory before any file system access (cleanTitle already strips
    // "..", this makes the containment explicit and verifiable)
    const sitesRoot = path.resolve(directory);
    // join (not resolve) first so a leading "/" stays relative, as before
    const siteRoot = path.resolve(path.join(sitesRoot, tmpname));
    if (!siteRoot.startsWith(sitesRoot + path.sep)) {
      throw new Error("Site name resolves outside the sites directory");
    }
    this.manifest = new JSONOutlineSchema();
    this.manifest.onPagesMoved((before, after) =>
      siteRedirects.remember(this, before, after),
    );
    await this.manifest.load(path.join(siteRoot, "site.json"));
    this.siteDirectory = siteRoot;
  }
  /**
   * Load a single site from a directory directly. Assumes single-site mode
   */
  async loadSingle(directory) {
    this.name = path.basename(directory);
    this.basePath = "/";
    this.directory = directory;
    this.manifest = new JSONOutlineSchema();
    this.manifest.onPagesMoved((before, after) =>
      siteRedirects.remember(this, before, after),
    );
    await this.manifest.load(path.join(directory, SITE_FILE_NAME));
    // set additional value to ensure things requiring root find it since it is the root
    this.siteDirectory = path.dirname(path.join(directory, SITE_FILE_NAME));
  }
  /**
   * Initialize a new site with a single page to start the outline
   * @var directory string file system path
   * @var siteBasePath string web based url / base_path
   * @var name string name of the site
   * @var gitDetails git details
   * @var domain domain information
   *
   * @return HAXCMSSite object
   */
  async newSite(
    directory,
    siteBasePath,
    name,
    gitDetails = null,
    domain = null,
    build = null,
  ) {
    // calls must set basePath internally to avoid page association issues
    this.basePath = siteBasePath;
    this.directory = directory;
    this.name = name;
    // clean up name so it can be in a URL / published
    let tmpname = decodeURIComponent(name);
    tmpname = HAXCMS.cleanTitle(tmpname, false);
    let loop = 0;
    let newName = tmpname;
    if (fs.existsSync(directory + "/" + newName)) {
      while (fs.existsSync(directory + "/" + newName)) {
        loop++;
        newName = tmpname + "-" + loop;
      }
    }
    tmpname = newName;
    // Security (SEC-PATH): the new site folder must
    // resolve strictly inside the sites directory (see load())
    const sitesRoot = path.resolve(directory);
    // join (not resolve) first so a leading "/" stays relative, as before
    const siteRoot = path.resolve(path.join(sitesRoot, tmpname));
    if (!siteRoot.startsWith(sitesRoot + path.sep)) {
      return false;
    }
    // siteDirectory set so we can discover this and work with it while it's being built
    this.siteDirectory = siteRoot;
    // attempt to shift it on the file system
    // Security (SEC-PATH), PHP parity: recurseCopy refuses traversal / escaping
    // destinations; treat a refusal as a failed site creation (createSite
    // already returns false when newSite does). The sites directory is the
    // containment base, so make sure it exists (copySync used to create it
    // implicitly) unless it is itself a traversal attempt.
    if (!hasTraversal(directory)) {
      fs.ensureDirSync(directory);
    }
    const copied = await HAXCMS.recurseCopy(
      HAXCMS.boilerplatePath + "site",
      directory + "/" + tmpname,
      [],
      directory,
    );
    if (copied === false) {
      return false;
    }
    try {
      // create symlink to make it easier to resolve things to single built asset buckets
      await fs.symlink("../../build", directory + "/" + tmpname + "/build");
      // symlink to do local development if needed
      await fs.symlink("../../dist", directory + "/" + tmpname + "/dist");
      // symlink to do project development if needed
      if (
        fs.pathExistsSync(HAXCMS.HAXCMS_ROOT + "node_modules") &&
        (fs.lstatSync(HAXCMS.HAXCMS_ROOT + "node_modules").isSymbolicLink() ||
          fs.lstatSync(HAXCMS.HAXCMS_ROOT + "node_modules").isDirectory())
      ) {
        await fs.symlink(
          "../../node_modules",
          directory + "/" + tmpname + "/node_modules",
        );
      }
      // the element registry the install's build/ was made with
      await fs.symlink(
        "../../wc-registry.json",
        directory + "/" + tmpname + "/wc-registry.json",
      );
      // default support is for gh-pages
      if (domain == null && gitDetails != null && gitDetails.user) {
        domain = "https://" + gitDetails.user + ".github.io/" + tmpname;
      } else if (domain != null) {
        // put domain into CNAME not the github.io address if that exists
        await fs.writeFileSync(directory + "/" + tmpname + "/CNAME", domain);
      }
    } catch {
      // intentionally ignored
    }
    // load what we just created
    this.manifest = new JSONOutlineSchema();
    // where to save it to
    this.manifest.file = directory + "/" + tmpname + "/site.json";
    // start updating the schema to match this new item we got
    this.manifest.title = name;
    this.manifest.location = this.basePath + tmpname + "/index.html";
    this.manifest.metadata = {};
    this.manifest.metadata.author = {};
    this.manifest.metadata.site = {};
    this.manifest.metadata.site.settings = {};
    this.manifest.metadata.site.settings.lang = "en";
    this.manifest.metadata.site.settings.canonical = true;
    this.manifest.metadata.site.settings.pathauto = true;
    this.manifest.metadata.site.name = tmpname;
    this.manifest.metadata.site.domain = domain;
    this.manifest.metadata.site.created = Math.floor(Date.now() / 1000);
    this.manifest.metadata.site.updated = Math.floor(Date.now() / 1000);
    this.manifest.metadata.theme = {};
    this.manifest.metadata.theme.variables = {};
    this.manifest.metadata.node = {};
    this.manifest.metadata.node.fields = {};
    this.manifest.items = [];
    // create an initial page to make sense of what's there
    // this will double as saving our location and other updated data
    // accept a schema which can generate an array of pages to start
    // no build: the site starts with the default-starter skeleton's pages,
    // the same first page the dashboard gives a new site. Only when there is
    // no usable default-starter does it fall back to a "Welcome" page.
    if (build == null) {
      const starterItems = readDefaultStarterItems(HAXCMS);
      if (starterItems) {
        build = { structure: "from-skeleton", items: starterItems };
      }
    }
    if (build == null) {
      await this.addPage(null, "Welcome", "init", "welcome");
    } else {
      let pageSchema = [];
      switch (build.structure) {
        case "from-skeleton":
        case "import":
          // implies we had a backend service process much of what we are to build for an import
          // from-skeleton uses same structure as import but comes from skeleton files
          if (build.items) {
            for (let i = 0; i < build.items.length; i++) {
              pageSchema.push({
                parent: build.items[i]["parent"],
                title: build.items[i]["title"],
                template: "html",
                slug: build.items[i]["slug"],
                id: build.items[i]["id"],
                indent: build.items[i]["indent"],
                contents:
                  build.items[i]["content"] || build.items[i]["contents"] || "",
                order: build.items[i]["order"],
                metadata: build.items[i]["metadata"]
                  ? build.items[i]["metadata"]
                  : null,
                // a Kit's pages can start with their description
                description: build.items[i]["description"],
                // where visitors found an imported page before
                oldAddresses:
                  build.structure === "import"
                    ? build.items[i]["oldAddresses"]
                    : undefined,
              });
            }
          }
          await this.addPagesFromSchema(pageSchema);
          break;
        case "course":
          pageSchema = [
            {
              parent: null,
              title: "Welcome to " + name,
              template: "course",
              slug: "welcome",
            },
          ];
          switch (build.type) {
            case "docx import":
              // ensure we have items
              if (build.items) {
                for (let i = 0; i < build.items.length; i++) {
                  pageSchema.push({
                    parent: build.items[i]["parent"],
                    title: build.items[i]["title"],
                    template: "html",
                    slug: build.items[i]["slug"],
                    id: build.items[i]["id"],
                    indent: build.items[i]["indent"],
                    contents: build.items[i]["contents"],
                    order: build.items[i]["order"],
                    metadata: build.items[i]["metadata"]
                      ? build.items[i]["metadata"]
                      : null,
                  });
                }
              }
              break;
            case "6w":
              for (let i = 0; i < 6; i++) {
                pageSchema.push({
                  parent: null,
                  title: "Lesson " + (i + 1),
                  template: "lesson",
                  slug: "lesson-" + (i + 1),
                });
              }
              break;
            case "15w":
              for (let i = 0; i < 15; i++) {
                pageSchema.push({
                  parent: null,
                  title: "Lesson " + (i + 1),
                  template: "lesson",
                  slug: "lesson-" + (i + 1),
                });
              }
              break;
            default:
              /*pageSchema.push({
                  "parent" : null,
                  "title" : "Lessons",
                  "template" : "default",
                  "slug" : "lessons"
                });*/
              break;
          }
          /*pageSchema.push({
              "parent" : null,
              "title" : "Glossary",
              "template" : "glossary",
              "slug" : "glossary"
            });*/
          await this.addPagesFromSchema(pageSchema);
          break;
        case "blog":
          await this.addPage(null, "Article 1", "init", "article-1");
          await this.addPage(null, "Article 2", "init", "article-2");
          await this.addPage(
            null,
            "Meet the author",
            "init",
            "meet-the-author",
          );
          break;
        case "website":
          switch (build.type) {
            default:
              await this.addPage(null, "Home", "init", "home");
              break;
          }
          break;
        case "collection":
          await this.addPage(null, "Home", "collection", "home");
          break;
        case "training":
          await this.addPage(null, "Start", "init", "start");
          break;
        case "portfolio":
          switch (build.type) {
            case "art":
              await this.addPage(null, "Gallery 1", "init", "gallery-1");
              await this.addPage(null, "Gallery 2", "init", "gallery-2");
              await this.addPage(
                null,
                "Meet the artist",
                "init",
                "meet-the-artist",
              );
              break;
            case "business":
            case "technology":
            default:
              await this.addPage(null, "Article 1", "init", "article-1");
              await this.addPage(null, "Article 2", "init", "article-2");
              await this.addPage(
                null,
                "Meet the author",
                "init",
                "meet-the-author",
              );
              break;
          }
          break;
      }
    }
    try {
      // write the managed files to ensure we get happy copies
      await this.rebuildManagedFiles();
      await this.rebuildPluginFiles();
    } catch {
      // intentionally ignored
    }
    try {
      // put this in version control :) :) :)
      const git = new GitPlus({
        dir: directory + "/" + tmpname,
        cliVersion: await this.gitTest(),
      });
      // initalize git repo
      await git.init();
      await git.add();
      // haxtheweb/issues#3116: fresh containers / CI often have no git identity,
      // which made this commit fail with a stack trace and no initial commit
      const gitIdentity = await this.gitFallbackIdentity(
        directory + "/" + tmpname,
      );
      // Security (SEC-EXEC): the site title is user input; run it through the
      // same sanitizer gitCommit() uses before it reaches git-interface.
      // haxtheweb/issues#3191: op-code prefix; a request that creates the
      // site (createSite, an importer) keeps its own op, otherwise siteCreate
      const createContext = getCommitContext();
      await git.commit(
        formatCommitMessage(
          sanitizeGitCommitMessage(
            "A new journey begins: " +
              this.manifest.title +
              " (" +
              this.manifest.id +
              ")",
          ),
          createContext && createContext.op ? "" : "siteCreate",
        ),
        false,
        gitIdentity,
      );
      if (
        !(
          this.manifest.metadata.site &&
          this.manifest.metadata.site.git &&
          this.manifest.metadata.site.git.url
        ) &&
        gitDetails != null &&
        gitDetails.url
      ) {
        await this.gitSetRemote(gitDetails);
      }
    } catch (e) {
      // one line instead of a stack trace; site creation itself succeeded
      console.warn(
        "HAXcms: initial git commit skipped: " +
          String((e && e.message) || e).split("\n")[0],
      );
    }
    return this;
  }
  /**
   * Return the forceUpgrade status which is whether to force end users to upgrade their browser
   * @return string status of forced upgrade, string as boolean since it'll get written into a JS file
   */
  getForceUpgrade() {
    if (
      this.manifest.metadata.site.settings &&
      this.manifest.metadata.site.settings.forceUpgrade
    ) {
      return "true";
    }
    return "false";
  }
  /**
   * Return the sw status
   * @return string status of forced upgrade, string as boolean since it'll get written into a JS file
   */
  getServiceWorkerStatus() {
    if (
      this.manifest.metadata.site.settings &&
      this.manifest.metadata.site.settings.sw &&
      this.manifest.metadata.site.settings.sw
    ) {
      return true;
    }
    return false;
  }
  async gitTest() {
    return await gitVersionCached();
  }
  /**
   * Whether the placeholder-identity notice is due for this site: true the
   * first time, for the site's repository, across processes. A marker file
   * in the repository's git directory (never committed, not git config)
   * records it was said. If the git directory can't be found or written,
   * the notice is said once per process instead. Mirrors
   * HAXCMSSite::gitFallbackIdentityFirstNotice in haxcms-php.
   */
  async gitFallbackIdentityFirstNotice(dir) {
    let gitDir = "";
    try {
      // Security (SEC-EXEC): execFile with an argument array, no shell
      const { stdout } = await execFile("git", ["rev-parse", "--git-dir"], {
        cwd: dir,
      });
      gitDir = path.resolve(dir, stdout.trim());
    } catch {
      gitDir = "";
    }
    if (gitDir === "") {
      if (gitFallbackIdentityWarned) {
        return false;
      }
      gitFallbackIdentityWarned = true;
      return true;
    }
    const marker = path.join(gitDir, "haxcms-identity-notice");
    if (fs.existsSync(marker)) {
      return false;
    }
    try {
      fs.writeFileSync(marker, "placeholder git identity notice shown\n");
    } catch {
      if (gitFallbackIdentityWarned) {
        return false;
      }
      gitFallbackIdentityWarned = true;
    }
    return true;
  }
  /**
   * When no git identity is configured (config or env), the placeholder
   * identity for one commit: the GIT_AUTHOR_* / GIT_COMMITTER_* values to
   * pass to that git process only ({} when an identity is configured).
   * Never writes git config and never changes process.env: the environment is
   * shared by every request in this process, so a placeholder set there
   * reached other sites' commits (overriding an identity they had) and was
   * cleared under a commit still waiting for it. Each haxcms-php request has
   * its own process, so the two backends commit with the same identity.
   */
  async gitFallbackIdentity(dir) {
    const gitConfigValue = async (key) => {
      try {
        // Security (SEC-EXEC): execFile with an argument array, matching
        // revisions.js, so no shell ever parses the key.
        const { stdout } = await execFile("git", ["config", key], { cwd: dir });
        return stdout.trim();
      } catch {
        return "";
      }
    };
    const hasEmail =
      (process.env.GIT_AUTHOR_EMAIL && process.env.GIT_COMMITTER_EMAIL) ||
      process.env.EMAIL ||
      (await gitConfigValue("user.email"));
    const hasName =
      (process.env.GIT_AUTHOR_NAME && process.env.GIT_COMMITTER_NAME) ||
      (await gitConfigValue("user.name"));
    let fallback = {};
    if (!hasName) {
      fallback.GIT_AUTHOR_NAME = "HAXcms";
      fallback.GIT_COMMITTER_NAME = "HAXcms";
    }
    if (!hasEmail) {
      fallback.GIT_AUTHOR_EMAIL = "haxcms@localhost";
      fallback.GIT_COMMITTER_EMAIL = "haxcms@localhost";
    }
    if (Object.keys(fallback).length === 0) {
      return {};
    }
    // said once per site: every commit uses this when there is no identity,
    // and each CLI command is its own process
    if (await this.gitFallbackIdentityFirstNotice(dir)) {
      console.warn(
        'HAXcms: no git identity configured; committing as "HAXcms <haxcms@localhost>". Set git config user.name and user.email to use your own.',
      );
    }
    return fallback;
  }
  /**
   * Return an array of files we care about rebuilding on managed file operations
   * @return array keyed array of files we wish to pull from the boilerplate and keep in sync
   */
  getManagedTemplateFiles() {
    return {
      // HAX core / application / PWA requirements
      htaccess: ".htaccess",
      build: "build.js",
      buildhaxcms: "build-haxcms.js",
      outdated: "assets/upgrade-browser.html",
      index: "index.html", // static published fallback
      ghpages: "ghpages.html", // github pages publishing for custom theme work
      404: "404.html", // github / static published redirect appropriately
      // seo / performance
      push: "push-manifest.json",
      robots: "robots.txt",
      // llms.txt is generated by writeAlternateFormats("llms"), not copied
      securitytxt: ".well-known/security.txt",
      apicatalog: ".well-known/api-catalog",
      // pwa related files
      msbc: "browserconfig.xml",
      manifest: "manifest.json",
      sw: "service-worker.js",
      offline: "offline.html", // pwa offline page
      // local development tooling
      webdevserverhaxcmsconfigcjs: "web-dev-server.haxcms.config.cjs",
      package: "package.json",
      // SCORM 1.2
      imsmdrootv1p2p1: "imsmd_rootv1p2p1.xsd",
      imscprootv1p1p2: "imscp_rootv1p1p2.xsd",
      adlcprootv1p2: "adlcp_rootv1p2.xsd",
      imsxml: "ims_xml.xsd",
      imsmanifest: "imsmanifest.xml",
      // files directory execution hardening
      fileshtaccess: "files/.htaccess",
      // agent guidance: only the managed block is HAXcms-owned
      agents: "AGENTS.md",
    };
  }
  /**
   * Build the default public base path for this site without protocol/host.
   */
  getDefaultSiteBasePath() {
    let basePath = "/";
    if (typeof this.basePath === "string" && this.basePath !== "") {
      basePath = this.basePath;
    }
    if (basePath.substring(0, 1) !== "/") {
      basePath = "/" + basePath;
    }
    if (basePath.substring(basePath.length - 1) !== "/") {
      basePath += "/";
    }
    return basePath + this.manifest.metadata.site.name + "/";
  }
  /**
   * Compute the PWA scope / start_url path for this site.
   * When a vanity domain is set (manifest.metadata.site.domain non-empty)
   * the site is served from the domain root, so the PWA scope is '/'.
   * Otherwise fall back to the internal multisite basePath + site.name.
   */
  getPWAScopePath() {
    if (
      this.manifest &&
      this.manifest.metadata &&
      this.manifest.metadata.site &&
      this.manifest.metadata.site.domain &&
      String(this.manifest.metadata.site.domain).trim() !== ""
    ) {
      return "/";
    }
    return this.getDefaultSiteBasePath();
  }
  /**
   * The folder the page being answered lives in, for its <base> and service
   * worker scope. getPWAScopePath() is where the site is meant to live; with a
   * Domain set the site can still be opened at its address on this install
   * (that is where people edit it), and there "/" is the wrong folder
   * (haxtheweb/issues#3596). Outside a request it is getPWAScopePath(). Same
   * in haxcms-php (isServingFromConfiguredDomain).
   */
  getServedBasePath(req = currentRequest()) {
    const installPath = this.getDefaultSiteBasePath();
    const asked = String((req && (req.originalUrl || req.url)) || "");
    return asked.split("?")[0].startsWith(installPath)
      ? installPath
      : this.getPWAScopePath();
  }
  /**
   * Detect a legacy (@lrnwebcomponents) bootstrap in index.html and rebuild
   * managed files once to upgrade it. Self-extinguishing: the rebuild copies
   * in the modern (@haxtheweb) boilerplate so the tell is gone next load.
   */
  async maybeUpgradeLegacyBootstrap() {
    try {
      const indexPath = this.siteDirectory + "/index.html";
      if (!fs.pathExistsSync(indexPath)) {
        return;
      }
      const indexStat = fs.statSync(indexPath);
      const seen = modernBootstrapIndexCache.get(indexPath);
      if (
        seen &&
        seen.mtimeMs === indexStat.mtimeMs &&
        seen.size === indexStat.size
      ) {
        return;
      }
      const indexHtml = fs.readFileSync(indexPath, "utf8");
      if (!indexHtml || indexHtml.indexOf("@lrnwebcomponents") === -1) {
        modernBootstrapIndexCache.set(indexPath, {
          mtimeMs: indexStat.mtimeMs,
          size: indexStat.size,
        });
        return;
      }
      await this.rebuildManagedFiles({ onLoad: true });
      await this.rebuildPluginFiles();
      await this.gitCommit(
        "Managed files upgraded: legacy bootstrap",
        "upgradeManagedFiles",
      );
    } catch {
      // intentionally ignored
    }
  }
  /**
   * The managed-files fingerprint of this install: what the rebuild would
   * render, as managedFilesStamp.js defines it. Null when it cannot be made.
   */
  async getManagedFilesFingerprint() {
    try {
      const templates = Object.values(this.getManagedTemplateFiles());
      templates.push("index.php", "config.php");
      const boilerplateSiteDir = path.join(HAXCMS.boilerplatePath, "site");
      const codeFiles = [path.join(__dirname, "managedFiles.js")];
      const version = await HAXCMS.getHAXCMSVersion();
      const signature = managedFilesStamp.statSignature(
        boilerplateSiteDir,
        templates,
        version,
        codeFiles,
      );
      if (
        managedFilesFingerprintMemo &&
        managedFilesFingerprintMemo.signature === signature
      ) {
        return managedFilesFingerprintMemo.fingerprint;
      }
      const fingerprint = managedFilesStamp.computeFingerprint(
        boilerplateSiteDir,
        templates,
        version,
        codeFiles,
      );
      managedFilesFingerprintMemo = { signature, fingerprint };
      return fingerprint;
    } catch {
      return null;
    }
  }
  /**
   * Rebuild this site's managed files once when the stamp in the config
   * cascade names another fingerprint than this install's (or there is no
   * stamp yet). See managedFilesStamp.js for the invariants, including why
   * a failed rebuild is not retried and why no stamp means no rebuild.
   *
   * @return {Promise<boolean>} true when a rebuild ran
   */
  async maybeRefreshManagedFiles() {
    try {
      const siteUuid = this.manifest && this.manifest.id;
      const configDirectory = HAXCMS.configDirectory;
      if (!managedFilesStamp.recordPath(configDirectory, siteUuid)) {
        return false;
      }
      const fingerprint = await this.getManagedFilesFingerprint();
      if (!fingerprint) {
        return false;
      }
      const cacheKey = this.siteDirectory + "\n" + siteUuid;
      if (managedFilesCurrentCache.get(cacheKey) === fingerprint) {
        return false;
      }
      const record = managedFilesStamp.readRecord(configDirectory, siteUuid);
      if (managedFilesStamp.isCurrent(record, fingerprint)) {
        managedFilesCurrentCache.set(cacheKey, fingerprint);
        return false;
      }
      // stamp first: a refresh that fails or is cut short is never retried
      // for this fingerprint, and a stamp that cannot be written means no
      // rebuild at all (otherwise every load would rebuild)
      if (
        !managedFilesStamp.writeRecord(
          configDirectory,
          siteUuid,
          fingerprint,
          "started",
        )
      ) {
        return false;
      }
      managedFilesCurrentCache.set(cacheKey, fingerprint);
      // rebuildManagedFiles() stamps "done" when it completes
      await this.rebuildManagedFiles({ onLoad: true });
      await this.rebuildPluginFiles();
      await this.gitCommit("Managed files refreshed", "upgradeManagedFiles");
      return true;
    } catch {
      return false;
    }
  }
  /**
   * The full address this site's managed files already carry (the API catalog's
   * anchor, else the sitemap line in robots.txt), or "" when there is none
   * that ends in this site's own path.
   */
  getManagedFilesAddress() {
    const candidates = [];
    try {
      const catalog = JSON.parse(
        fs.readFileSync(
          path.join(this.siteDirectory, ".well-known", "api-catalog"),
          "utf8",
        ),
      );
      candidates.push(catalog.linkset[0].anchor);
    } catch {
      // no catalog yet, or one that is not ours to read
    }
    try {
      const robots = fs.readFileSync(
        path.join(this.siteDirectory, "robots.txt"),
        "utf8",
      );
      const line = robots
        .split("\n")
        .find((l) => l.startsWith("Sitemap: ") && l.includes("sitemap.xml"));
      if (line) {
        candidates.push(new URL("./", line.substring(9).trim()).href);
      }
    } catch {
      // no robots.txt, or no full address in it
    }
    for (const candidate of candidates) {
      try {
        const address = new URL(candidate);
        if (
          (address.protocol === "https:" || address.protocol === "http:") &&
          address.username === "" &&
          address.password === "" &&
          address.pathname === this.getDefaultSiteBasePath()
        ) {
          return address.origin + address.pathname;
        }
      } catch {
        // a path, not a full address
      }
    }
    return "";
  }
  /**
   * The address of this site for the files HAXcms writes into it (feeds, the
   * sitemap, robots.txt, llms.txt, .well-known): its Domain setting, else the
   * host of the request that saves it, else its path on this install.
   *
   * @param {object} options
   * @param {boolean} options.onLoad a page view started this, not a save
   * @returns {string}
   */
  getGeneratedFilesAddress(options = {}) {
    if (this.manifest.metadata.site.domain) {
      return this.manifest.metadata.site.domain;
    }
    const siteBasePath = this.getDefaultSiteBasePath();
    // Security (SEC-HEADERS): anyone can view a page and choose the Host they
    // send, so files a page view rebuilds never take their address from it.
    // They keep the one they have, unless allowedHosts vouches for the Host.
    if (options.onLoad === true && HAXCMS.getAllowedHosts().length === 0) {
      return this.getManagedFilesAddress() || siteBasePath;
    }
    let fallbackDomain = HAXCMS.getDomain();
    if (!fallbackDomain) {
      return siteBasePath;
    }
    fallbackDomain = fallbackDomain.replace("iam.", "oer.");
    if (!/^https?:\/\//.test(fallbackDomain)) {
      fallbackDomain = "https://" + fallbackDomain;
    }
    return (
      fallbackDomain.replace(/\/$/, "") + "/" + siteBasePath.replace(/^\//, "")
    );
  }
  /**
   * Reprocess the files that twig helps set in their static
   * form that the user is not in control of. For options see
   * getGeneratedFilesAddress().
   */
  async rebuildManagedFiles(options = {}) {
    let templates = this.getManagedTemplateFiles();
    // this can't be there by default since it's a dynamic file and we only
    // want to update this when we are refreshing the managed files directly
    // not the case w/ non php backends but still fine for consistency
    templates["indexphp"] = "index.php";
    // config.php is what index.php loads on a PHP host; haxcms-php rebuilds
    // the pair together, so a site kept by this backend must not fall behind
    templates["configphp"] = "config.php";
    // haxtheweb/issues#3186: files are no longer copied over the site's copy
    // up front. Each one is rendered in memory below, merged with the site's
    // copy per its policy (see managedFiles.js) and written only if changed.
    // null prototype: page locations from site.json are looked up here, and
    // a location such as "constructor" must never resolve to a prototype value
    const managedSourcePaths = Object.create(null);
    for (let key in templates) {
      const sourcePath = HAXCMS.boilerplatePath + "/site/" + templates[key];
      if (fs.pathExistsSync(sourcePath)) {
        managedSourcePaths[templates[key]] = sourcePath;
      }
    }
    // agent-skills discovery index + curated skill files (agentskills.io v0.2.0).
    // Pre-curated by ubiquity into the boilerplate; explicit per-file copy with
    // sha256 verification, no filtering, no site.json reads. Best-effort.
    try {
      await this.rebuildAgentSkills();
    } catch {
      // intentionally ignored
    }
    let licenseData = this.getLicenseData("all");
    let licenseLink = "";
    let licenseName = "";
    if (this.manifest.license && licenseData[this.manifest.license]) {
      licenseLink = licenseData[this.manifest.license]["link"];
      licenseName = "License: " + licenseData[this.manifest.license]["name"];
    }
    let domain = this.getGeneratedFilesAddress(options);
    if (domain.substring(domain.length - 1) != "/") {
      domain += "/";
    }
    let templateVars = {
      hexCode: HAXCMS.HAXCMS_FALLBACK_HEX,
      basePath: this.getPWAScopePath(),
      domain: domain,
      // Security (SEC-SANITIZE): see sanitizeManagedTemplateText
      title: sanitizeManagedTemplateText(this.manifest.title),
      short: this.manifest.metadata.site.name,
      privateSite:
        this.manifest.metadata.site.settings &&
        this.manifest.metadata.site.settings.private
          ? this.manifest.metadata.site.settings.private
          : false,
      reservedSite: isAllRightsReserved(this.manifest.license),
      description: sanitizeManagedTemplateText(this.manifest.description),
      // static index.html (haxtheweb/issues#3327): the site description,
      // else the site title, so a static publish always has one
      metaDescription: sanitizeManagedTemplateText(
        this.manifest.description || this.manifest.title || "",
      ),
      socialImage: this.getSiteSocialShareImage(
        await this.getLogoSize("512", "512"),
      ),
      forceUpgrade: this.getForceUpgrade(),
      swhash: [],
      ghPagesURLParamCount: 0,
      licenseLink: licenseLink,
      licenseName: licenseName,
      // reused while far from expiry so security.txt is stable across saves
      securityTxtExpires: getSecurityTxtExpires(
        this.readManagedFileIfExists(".well-known/security.txt"),
      ),
      serviceWorkerScript: this.getServiceWorkerScript(this.getPWAScopePath()),
      bodyAttrs: this.getSitePageAttributes(),
      metadata: await this.getSiteMetadata(),
      // the page's <html lang> (index.html, ghpages.html), which is also what
      // the front end translates into, and manifest.json "lang"
      // (haxtheweb/issues#3394); the same in haxcms-php
      lang: this.getLanguage(),
      logo512x512: await this.getLogoSize("512", "512"),
      logo256x256: await this.getLogoSize("256", "256"),
      logo192x192: await this.getLogoSize("192", "192"),
      logo144x144: await this.getLogoSize("144", "144"),
      logo96x96: await this.getLogoSize("96", "96"),
      logo72x72: await this.getLogoSize("72", "72"),
      logo48x48: await this.getLogoSize("48", "48"),
      favicon: await this.getLogoSize("32", "32"),
    };
    // the service worker precaches only this small shell; pages, uploads and
    // build modules are cached as visitors use them (service-worker.js). Each
    // entry is versioned by a hash of its content, so any edit (not just one
    // that changes the file size) gives visitors a fresh shell.
    const shellFiles = [
      "index.html",
      "site.json",
      "manifest.json",
      "offline.html",
      await this.getLogoSize("192", "192"),
    ];
    // haxtheweb/issues#3322: one precache entry per location, so a logo size
    // that resolves to a file already listed is not added again
    const hashedLocations = new Set();
    for (const location of shellFiles) {
      if (hashedLocations.has(location)) {
        continue;
      }
      hashedLocations.add(location);
      // managed files are hashed from the boilerplate source, matching the
      // old copy-then-render flow (the site copy may be one rebuild behind)
      let filePath = managedSourcePaths[location];
      if (
        !filePath &&
        // Security (SEC-PATH), PHP parity: only read locations contained in the site
        this.validatePageLocation(location) &&
        fs.pathExistsSync(this.resolvePageLocationRealPath(location)) &&
        fs.lstatSync(this.resolvePageLocationRealPath(location)).isFile()
      ) {
        filePath = this.resolvePageLocationRealPath(location);
      }
      if (!filePath) {
        continue;
      }
      const contentHash = crypto
        .createHash("sha256")
        .update(fs.readFileSync(filePath))
        .digest("hex");
      templateVars["swhash"].push([
        location,
        // PHP: strtr($hash, ['+' => '', '/' => '', '=' => '', '-' => ''])
        HAXCMS.hmacBase64(location + contentHash, "haxcmsswhash").replace(
          /[+/=-]/g,
          "",
        ),
      ]);
    }
    // the shell file list as the canonical pretty JSON both backends write
    // into service-worker.js (canonicalFormat.js)
    templateVars["swhashJson"] = canonicalFormat.prettyJson(
      templateVars["swhash"],
    );
    if (
      this.manifest.metadata.theme &&
      this.manifest.metadata.theme.variables &&
      this.manifest.metadata.theme.variables.hexCode
    ) {
      templateVars["hexCode"] = this.manifest.metadata.theme.variables.hexCode;
    }
    // render each managed file in memory, merge it with the site's copy per
    // its policy, and write only when the result differs from what is on
    // disk; best-effort per file so one bad template never fails a save
    var Twig = require("twig");
    for (let key in templates) {
      const sourcePath = HAXCMS.boilerplatePath + "/site/" + templates[key];
      const destinationPath = this.siteDirectory + "/" + templates[key];
      if (!fs.pathExistsSync(sourcePath)) {
        continue;
      }
      try {
        const policy = getManagedFilePolicy(key);
        let output = fs.readFileSync(sourcePath, "utf8");
        if (policy.render) {
          let template = Twig.twig({ data: output, async: false });
          // Security (SEC-SANITIZE): title/description pre-escaped per format
          // (JSON string / XML / plain text) for the managed files that
          // embed them, and every other value escaped in the non-HTML ones;
          // see MANAGED_TEMPLATE_TEXT_FORMATS and MANAGED_ESCAPE_ALL_TEMPLATES.
          output = template.render(
            managedTemplateVarsFor(templates[key], templateVars),
          );
        }
        // never write through a symlink (it could point outside the site)
        if (
          fs.pathExistsSync(destinationPath) &&
          fs.lstatSync(destinationPath).isSymbolicLink()
        ) {
          continue;
        }
        const existing = this.readManagedFileIfExists(templates[key]);
        // owner content that is not valid UTF-8 cannot be merged without
        // altering it, so leave such a file alone unless it is fully managed
        if (
          existing !== null &&
          policy.policy !== "replace" &&
          existing.indexOf("\uFFFD") !== -1 &&
          !Buffer.from(existing, "utf8").equals(
            fs.readFileSync(destinationPath),
          )
        ) {
          continue;
        }
        const next = applyManagedPolicy(key, existing, output);
        if (next !== existing) {
          fs.mkdirpSync(path.dirname(destinationPath));
          fs.writeFileSync(destinationPath, next);
        }
      } catch {
        // keep the site's copy; only seed a missing file from the boilerplate
        try {
          if (!fs.pathExistsSync(destinationPath)) {
            fs.mkdirpSync(path.dirname(destinationPath));
            fs.copySync(sourcePath, destinationPath);
          }
        } catch {
          // intentionally ignored
        }
      }
    }
    try {
      await this.writeAlternateFormats("llms", options);
    } catch {
      // intentionally ignored
    }
    // any full rebuild (site creation, a settings save, a refresh on load)
    // leaves the site current, so the next load does not rebuild it again
    await this.stampManagedFilesCurrent();
  }
  /**
   * Record that this site's managed files match this install
   * (managedFilesStamp.js). Best-effort: a stamp that cannot be written only
   * means the next load tries once more.
   */
  async stampManagedFilesCurrent() {
    try {
      const siteUuid = this.manifest && this.manifest.id;
      const fingerprint = await this.getManagedFilesFingerprint();
      if (
        fingerprint &&
        managedFilesStamp.writeRecord(
          HAXCMS.configDirectory,
          siteUuid,
          fingerprint,
          "done",
        )
      ) {
        managedFilesCurrentCache.set(
          this.siteDirectory + "\n" + siteUuid,
          fingerprint,
        );
      }
    } catch {
      // intentionally ignored
    }
  }
  /**
   * Read a managed file from the site directory, or null when it is absent
   * or unreadable. Used to merge and to skip unchanged writes.
   */
  readManagedFileIfExists(relativePath) {
    try {
      const filePath = this.siteDirectory + "/" + relativePath;
      if (fs.pathExistsSync(filePath) && fs.lstatSync(filePath).isFile()) {
        return fs.readFileSync(filePath, "utf8");
      }
    } catch {
      // intentionally ignored
    }
    return null;
  }
  /**
   * Make the ddd-hero framing cuts and simple-img variants every page's
   * stored content asks for (site:rebuild). Pages written before createNode
   * and addPage cut, and photos copied into files/ by hand, get their files
   * here. Best effort; files already there are kept. Returns
   * { pages, framings, variants, described }, the last being how many pages
   * had their image's size or small copy updated (haxtheweb/issues#3578);
   * site.json is saved when any did. Mirrors haxcms-php
   * HAXCMSSite::rebuildPageImages (haxtheweb/issues#3439).
   */
  async rebuildPageImages() {
    const result = await rebuildPageImages(this);
    result.described = await describePageImages(
      this.siteDirectory,
      this.manifest.items,
    );
    if (result.described > 0) {
      await this.manifest.save(false);
    }
    return result;
  }
  /**
   * Copy the boilerplate .well-known/agent-skills/ directory into the site.
   * The boilerplate dir is pre-curated by ubiquity (site set only), so this
   * does NO filtering and reads NO site.json. For each skill in the boilerplate
   * index.json, copy SKILL.md + every files[] entry individually (flat copy,
   * no recursion) with sha256 verification against the declared digest. Only
   * .md / .json / .txt extensions are copied (defense in depth). Best-effort:
   * a digest mismatch or missing file warns and continues; agent-skills never
   * blocks a site save. Silent no-op if the boilerplate agent-skills index is
   * absent (e.g. before ubiquity has populated it). Also writes a scoped
   * .htaccess (CORS + script-execution hardening) for Apache-hosted sites.
   */
  async rebuildAgentSkills() {
    let boilerAS = HAXCMS.boilerplatePath + "/site/.well-known/agent-skills";
    let boilerIndex = boilerAS + "/index.json";
    if (!fs.pathExistsSync(boilerIndex)) {
      // ubiquity hasn't populated agent-skills yet; nothing to do
      return;
    }
    let index;
    try {
      index = JSON.parse(fs.readFileSync(boilerIndex, "utf8"));
    } catch {
      return;
    }
    if (!index || !Array.isArray(index.skills)) {
      return;
    }
    let siteAS = this.siteDirectory + "/.well-known/agent-skills";
    // clean the site agent-skills dir so removed skills don't linger
    try {
      fs.removeSync(siteAS);
    } catch {
      // intentionally ignored
    }
    fs.mkdirpSync(siteAS);
    // scoped .htaccess: CORS + script-execution hardening (harmless on Node/static)
    fs.writeFileSync(siteAS + "/.htaccess", HAXCMS_AGENT_SKILLS_HTACCESS);
    // copy the index through verbatim
    try {
      fs.copySync(boilerIndex, siteAS + "/index.json");
    } catch {
      // intentionally ignored
    }
    let allowedAuxExt = { md: true, json: true, txt: true };
    for (let i = 0; i < index.skills.length; i++) {
      let skill = index.skills[i];
      if (!skill || !skill.name || !skill.url) {
        continue;
      }
      // skill.url is relative, e.g. "hax-site-structure/SKILL.md"
      let skillMdBoiler = resolveContainedPath(boilerAS, String(skill.url));
      let skillMdSite = resolveContainedPath(siteAS, String(skill.url));
      if (
        skillMdBoiler !== false &&
        skillMdSite !== false &&
        fs.pathExistsSync(skillMdBoiler)
      ) {
        let bytes = fs.readFileSync(skillMdBoiler);
        let hash =
          "sha256:" + crypto.createHash("sha256").update(bytes).digest("hex");
        if (skill.digest && hash === skill.digest) {
          fs.mkdirpSync(path.dirname(skillMdSite));
          fs.writeFileSync(skillMdSite, bytes);
        } else {
          console.warn(
            "agent-skills: digest mismatch for " + skill.url + ", skipping",
          );
        }
      }
      if (Array.isArray(skill.files)) {
        for (let j = 0; j < skill.files.length; j++) {
          let f = skill.files[j];
          if (!f || !f.path) {
            continue;
          }
          let ext = String(f.path).split(".").pop().toLowerCase();
          if (!allowedAuxExt[ext]) {
            continue;
          }
          let fBoiler = resolveContainedPath(
            boilerAS,
            String(skill.name) + "/" + String(f.path),
          );
          let fSite = resolveContainedPath(
            siteAS,
            String(skill.name) + "/" + String(f.path),
          );
          if (
            fBoiler !== false &&
            fSite !== false &&
            fs.pathExistsSync(fBoiler)
          ) {
            let bytes = fs.readFileSync(fBoiler);
            let hash =
              "sha256:" +
              crypto.createHash("sha256").update(bytes).digest("hex");
            if (f.digest && hash === f.digest) {
              fs.mkdirpSync(path.dirname(fSite));
              fs.writeFileSync(fSite, bytes);
            } else {
              console.warn(
                "agent-skills: digest mismatch for " +
                  skill.name +
                  "/" +
                  f.path +
                  ", skipping",
              );
            }
          }
        }
      }
    }
  }
  /**
   * Rename a page from one location to another
   * This ensures that folders are moved but not the final index.html involved
   * It also helps secure the sites by ensuring movement is only within
   * their folder tree
   */
  async renamePageLocation(oldItem, newItem) {
    // reject any `..` segment / NUL / non-string rather than string-stripping
    if (hasTraversal(oldItem) || hasTraversal(newItem)) {
      return false;
    }
    oldItem = oldItem.replace(/^\.\//, "").replace(/^\/+/, "");
    newItem = newItem.replace(/^\.\//, "").replace(/^\/+/, "");
    if (
      resolveContainedPath(this.siteDirectory, oldItem) === false ||
      resolveContainedPath(this.siteDirectory, newItem) === false
    ) {
      return false;
    }
    // ensure the path to the new folder is valid
    if (
      (await fs.pathExistsSync(this.siteDirectory + "/" + oldItem)) &&
      (await fs.lstatSync(this.siteDirectory + "/" + oldItem).isFile())
    ) {
      await fs.moveSync(
        this.siteDirectory + "/" + oldItem.replace("/index.html", ""),
        this.siteDirectory + "/" + newItem.replace("/index.html", ""),
      );
      await fs.unlinkSync(this.siteDirectory + "/" + oldItem);
    }
  }
  /**
   * Basic wrapper to commit current changes to version control of the site.
   *
   * haxtheweb/issues#3191: the message is prefixed with the actor and the
   * OpenAPI operationId of the request that made it, e.g.
   * "[H/outline updateSiteOutline k3f9] Outline updated in bulk".
   * Pass op to override the operation for this one commit.
   */
  async gitCommit(msg = "Committed changes", op = "") {
    try {
      const gitHistory = require("./gitHistory.js");
      // Security (SEC-EXEC): sanitize the commit message to a conservative
      // allowlist before it reaches git-interface, which string-splits the
      // command (git-interface/dist/index.js:26) and only escapes single
      // quotes. A message containing a quote/control char could break the
      // quoted token and inject git arguments. This is defense-in-depth;
      // callers should also avoid passing user input (files.js uses the
      // server-generated sanitized filename, not upload.originalname).
      var safeMsg = formatCommitMessage(sanitizeGitCommitMessage(msg), op);
      const scope = siteGitScope(this.siteDirectory);
      // a site inside a larger repo leaves versioning to that repo; running
      // git here would commit the parent repo's whole work tree
      if (scope === "parent") {
        return true;
      }
      // DRAFT plugin platform: git.before.commit / git.after.commit (spec/06). A veto leaves the work tree
      // uncommitted; the message a hook returns is not used, so plugin text never reaches git.
      const pluginSystem = require("./plugins/pluginSystem.js");
      const pluginCommit = {
        siteId: this.manifest && this.manifest.id ? this.manifest.id : null,
        message: safeMsg,
        files: [],
        author: null,
      };
      const pluginPre = await pluginSystem.event(
        this,
        "git.before.commit",
        pluginCommit,
      );
      if (pluginPre.veto) {
        return true;
      }
      const git = new GitPlus({
        dir: this.siteDirectory,
        cliVersion: await this.gitTest(),
      });
      // make this a git repo if it currently isn't (haxcms-php does the same)
      if (scope === "none") {
        await git.init();
      }
      gitHistory.clearStaleIndexLock(this.siteDirectory);
      // a machine with no git identity (a fresh container, CI, a server
      // account) gets the same placeholder site creation uses, for this
      // commit only; without it every change after the first commit failed
      // quietly and never reached the site's history
      const gitIdentity = await this.gitFallbackIdentity(this.siteDirectory);
      try {
        await git.add();
        await git.commit(safeMsg, false, gitIdentity);
      } catch (e) {
        // git also exits with an error when nothing changed; only changes
        // left uncommitted mean the site's history was not recorded
        if (await gitHistory.hasUncommittedChanges(this.siteDirectory)) {
          gitHistory.recordFailure(this, e);
        }
        return true;
      }
      gitHistory.clearFailure(this);
      await pluginSystem.event(this, "git.after.commit", pluginCommit);
      // commit should execute the automatic push flag if it's on
      if (
        this.manifest.metadata.site.git.autoPush &&
        this.manifest.metadata.site.git.autoPush &&
        this.manifest.metadata.site.git.branch
      ) {
        // Security (SEC-EXEC): validate the branch name against a strict
        // pattern before checkout to prevent git argument injection via a
        // configured branch name containing shell/arg metacharacters.
        // Security (SEC-EXEC): must start alphanumeric so a leading `-` can
        // never be parsed as a git option.
        var branch = String(this.manifest.metadata.site.git.branch);
        if (GIT_BRANCH_PATTERN.test(branch)) {
          await git.checkout(branch);
          // haxtheweb/issues#3293: the push to the remote runs once the site
          // write lock is released, so a slow remote never holds up the next
          // save to this site; pushes to one site run one at a time
          const { afterRelease } = require("./siteWriteLock.js");
          await afterRelease(() =>
            queueSitePush(this.siteDirectory, () => git.push()),
          );
        }
      }
    } catch {
      // intentionally ignored
    }
    return true;
  }
  /**
   * Basic wrapper to revert top commit of the site
   */
  async gitRevert(count = 1) {
    // only ever reset the site's own repo: in a "parent" scope this ran
    // `git reset --hard` on the enclosing repo, and in "none" there is
    // nothing to revert
    if (siteGitScope(this.siteDirectory) !== "own") {
      return true;
    }
    try {
      const git = new GitPlus({
        dir: this.siteDirectory,
        cliVersion: await this.gitTest(),
      });
      await git.revert(count);
    } catch {
      // intentionally ignored
    }
    return true;
  }
  /**
   * Basic wrapper to commit current changes to version control of the site
   */
  async gitPush() {
    const scope = siteGitScope(this.siteDirectory);
    if (scope === "parent") {
      return true;
    }
    try {
      const git = new GitPlus({
        dir: this.siteDirectory,
        cliVersion: await this.gitTest(),
      });
      if (scope === "none") {
        await git.init();
      }
      await git.add();
      await git.commit(formatCommitMessage("commit forced"));
      await git.push();
    } catch {
      // intentionally ignored
    }
    return true;
  }

  /**
   * Basic wrapper to commit current changes to version control of the site
   *
   * @var git a stdClass containing repo details
   */
  async gitSetRemote(gitDetails) {
    // Security (SEC-EXEC): validate the URL before it reaches
    // git-interface (which splits the command on whitespace) and use the
    // GitPlus instance. Mirrors PHP set_remote (`git remote add origin`),
    // falling back to `remote set-url` when origin already exists.
    const url =
      gitDetails && typeof gitDetails.url === "string"
        ? gitDetails.url.trim()
        : "";
    if (!isSafeGitRemoteUrl(url)) {
      console.warn(
        "HAXcms: refusing to set git remote: URL must start with https:// or git@ and contain no whitespace, quotes or ext:: transport",
      );
      return false;
    }
    const scope = siteGitScope(this.siteDirectory);
    // never repoint the remote of a repo the site merely lives inside
    if (scope === "parent") {
      return false;
    }
    try {
      const git = new GitPlus({
        dir: this.siteDirectory,
        cliVersion: await this.gitTest(),
      });
      if (scope === "none") {
        await git.init();
      }
      try {
        await git.addRemote("origin", url);
      } catch {
        await git.setRemote("origin", url);
      }
    } catch {
      return false;
    }
    return true;
  }
  /**
   * Add a page to the site's file system and reflect it in the outine schema.
   *
   * @var parent JSONOutlineSchemaItem representing a parent to add this page under
   * @var title title of the new page to create
   * @var template string which boilerplate page template / directory to load
   *
   * @return page repesented as JSONOutlineSchemaItem
   */
  async addPage(
    parent = null,
    title = "New page",
    template = "default",
    slug = "welcome",
    id = null,
    indent = null,
    html = "<p></p>",
    order = null,
    metadata = null,
    bulk = null,
  ) {
    // bulk: { createdFolders: [] } when the caller adds many pages in one
    // request. site.json is then written, and the generated files rebuilt,
    // once by the caller (finishBulkAddPages) instead of once per page,
    // which made building an N-page site cost O(N^2). The caller removes
    // the folders listed in createdFolders if that one write fails.
    // draft an outline schema item
    let page = new JSONOutlineSchemaItem();
    // ids are strings: an import / skeleton item with integer ids (id 7,
    // parent 7) keeps its parent link, the same as a site.json load
    id = JSONOutlineSchema.normalizeOutlineId(id);
    parent = JSONOutlineSchema.normalizeOutlineId(parent);
    // support direct ID setting, useful for parent associations calculated ahead of time
    if (id) {
      // Security (SEC-PATH), PHP parity: sanitize caller-supplied id before it is
      // used to build the on-disk page location (same defense as
      // itemFromParams / PHP HAXCMSSite::addPage), so a crafted id such as
      // `../../othersite` cannot escape the site pages directory.
      page.id = HAXCMS.generateMachineName(id);
    }
    // set a crappy default title
    // Security (SEC-SANITIZE): title can come straight from a request
    // (createNode items[]); store plain text like saveOutline / PHP
    // a title that is blank, only markup, or the text "null" gets the default
    // stored without leading or trailing white space (same in PHP and the CLI)
    title = toPlainText(title).trim();
    if (isBlankPageTitle(title)) {
      title = DEFAULT_PAGE_TITLE;
    }
    page.title = title;
    if (parent == null) {
      page.parent = null;
      page.indent = 0;
    } else if (typeof parent === "string" || parent instanceof String) {
      // set to the parent id
      page.parent = parent;
      // move it one indentation below the parent; this can be changed later if desired
      page.indent = indent;
    } else {
      // set to the parent id
      page.parent = parent.id;
      // move it one indentation below the parent; this can be changed later if desired
      page.indent = parent.indent + 1;
    }
    // set order to the page's count for default add to end ordering
    if (order || order === 0) {
      page.order = order;
    } else {
      page.order = this.manifest.items.length;
    }
    // location is the html file we just copied and renamed
    page.location = "pages/" + page.id + "/index.html";
    // sanitize slug but dont trust it was anything
    if (slug == "") {
      slug = title;
    }
    page.slug = this.getUniqueSlugName(HAXCMS.cleanTitle(slug));
    // support presetting multiple metadata attributes like tags, pageType, etc
    // Security (SEC-SANITIZE): metadata can come straight from a request
    // (createNode items[]); apply saveNode's per-field rules
    if (metadata) {
      applyPageMetadata(page, metadata, { themes: HAXCMS.getThemes() });
    }
    // an image already in the site gets its size and small copy; a Kit's or
    // import's arrive later and createSite describes them then. What the
    // request says about its size is never kept.
    await describePageImage(this.siteDirectory, page.metadata);
    // published, locked and hideInMenu are always written for a new page
    applyNewPageFlags(page);
    // an imported page keeps its own created / updated times
    const times = pageTimestamps(metadata, Math.floor(Date.now() / 1000));
    page.metadata.created = times.created;
    page.metadata.updated = times.updated;
    let location = path.join(this.siteDirectory, "pages", page.id);
    const folderExisted = fs.existsSync(location);
    // copy the page we use for simplicity (or later complexity if we want)
    switch (template) {
      case "course":
      case "glossary":
      case "collection":
      case "init":
      case "lesson":
      case "default":
        await HAXCMS.recurseCopy(
          HAXCMS.boilerplatePath + "page/" + template,
          location,
          [],
          this.siteDirectory,
        );
        break;
      // didn't understand it, just go default
      default:
        await HAXCMS.recurseCopy(
          HAXCMS.boilerplatePath + "page/default",
          location,
          [],
          this.siteDirectory,
        );
        break;
    }
    this.manifest.addItem(page);
    this.manifest.metadata.site.updated = Math.floor(Date.now() / 1000);
    if (bulk) {
      if (!folderExisted) {
        bulk.createdFolders.push(location);
      }
    } else {
      try {
        await this.manifest.save();
      } catch (e) {
        // no page folder without its outline entry
        if (!folderExisted) {
          this.removeCreatedPageFolder(location);
        }
        throw e;
      }
    }
    // support direct HTML setting
    let alternateContent = "";
    if (template == "html") {
      // now this should exist if it didn't a minute ago
      const { html: rewritten, uuids } = await materializeInlineImages(
        html,
        this,
        {
          pageTitle: title,
        },
      );
      alternateContent = sanitizeHTMLForStorage(rewritten);
      page.writeLocation(alternateContent, this.siteDirectory);
      // the framing cuts and simple-img variants the content asks for, the
      // same as saveNode makes, so imported, skeleton and CLI pages don't
      // ask for files that aren't there (haxtheweb/issues#3439); best effort
      await cutPageImages(this.siteDirectory, alternateContent);
      // #3043: imported files are referenced by their FileEntity uuid
      // (the same source saveNode uses), sourced directly from the
      // Entity API by materializeInlineImages. Set page.metadata.files
      // from those uuids rather than re-scanning the content: mammoth
      // docx output carries images as data URIs (which the helper just
      // saved), not pre-existing files/ refs, so the entity uuids are
      // the complete set. Pre-existing files/ refs in imported HTML are
      // reconciled by saveNode's content scan on the next edit.
      // Only a page that brought files gets the list. An empty list used
      // to be set here too, and whether it reached site.json depended on a
      // later save happening, so the same page differed between backends.
      // Readers treat a missing list as no files.
      if (uuids.length > 0) {
        if (!page.metadata) {
          page.metadata = {};
        }
        page.metadata.files = uuids;
      }
      const mediaChanged = rebuildPageMedia(page, alternateContent);
      if (!bulk && (mediaChanged || uuids.length > 0)) {
        await this.manifest.save();
      }
    }
    this.writePageAlternateFormats(page, alternateContent);
    if (!bulk) {
      await rebuildAlternateFormatsLogged(this, "addPage");
    }
    return page;
  }
  /**
   * Add the pages of a site's starting structure (an import, a skeleton, a
   * course outline) in order. haxtheweb/issues#3293: site.json is written
   * and the generated files rebuilt once for all of them (addPage's bulk
   * argument), not once per page, which made an N-page import cost O(N^2).
   * If a page fails part way, the pages added before it are kept, as the
   * per-page writes kept them, and the error is thrown.
   */
  async addPagesFromSchema(pageSchema) {
    const bulk = { createdFolders: [] };
    const brought = [];
    let added = 0;
    try {
      for (let i = 0; i < pageSchema.length; i++) {
        if (pageSchema[i]["template"] == "html") {
          const addedPage = await this.addPage(
            pageSchema[i]["parent"],
            pageSchema[i]["title"],
            pageSchema[i]["template"],
            pageSchema[i]["slug"],
            pageSchema[i]["id"],
            pageSchema[i]["indent"],
            pageSchema[i]["contents"],
            pageSchema[i]["order"],
            pageSchema[i]["metadata"],
            bulk,
          );
          if (addedPage && pageSchema[i]["oldAddresses"]) {
            brought.push({
              item: String(addedPage.id),
              addresses: pageSchema[i]["oldAddresses"],
            });
          }
          // a starting page's description, as plain text (the same rule as
          // the setDescription page operation); haxcms-php does the same
          const description = pageSchema[i]["description"];
          if (addedPage && typeof description === "string") {
            // the outline holds its own copy of the page (validateItem)
            const stored = this.manifest.items.find(
              (item) => item && item.id === addedPage.id,
            );
            if (stored) {
              stored.description = stripTags(description)
                .replace(/\s+/g, " ")
                .trim()
                .substring(0, 500);
              // the page's generated files (.json, .md, .yaml) carry its
              // details too, and page history compares against them: write
              // them again so the site's first commit has the description
              await this.writePageAlternateFormats(stored);
            }
          }
        } else {
          // undefined keeps addPage's own defaults, as the four-argument
          // call this replaces did
          await this.addPage(
            pageSchema[i]["parent"],
            pageSchema[i]["title"],
            pageSchema[i]["template"],
            pageSchema[i]["slug"],
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            bulk,
          );
        }
        added++;
      }
    } catch (e) {
      if (added > 0 || bulk.createdFolders.length > 0) {
        await this.finishBulkAddPages(bulk);
      }
      throw e;
    }
    if (added > 0) {
      await this.finishBulkAddPages(bulk);
    }
    // the old addresses keep working (haxtheweb/issues#3580)
    if (brought.length > 0) {
      await siteRedirects.rememberImported(this, brought);
    }
  }
  /**
   * End a bulk add (see addPage's bulk argument): write site.json once and
   * rebuild the generated files once. If the write fails, the page folders
   * this bulk created are removed (no page folder without its outline
   * entry) and the error is thrown.
   */
  async finishBulkAddPages(bulk) {
    // indent is a page's depth, whatever the import counted it from
    syncIndentToDepth(this.manifest.items);
    try {
      await this.manifest.save();
    } catch (e) {
      for (let i = 0; i < bulk.createdFolders.length; i++) {
        this.removeCreatedPageFolder(bulk.createdFolders[i]);
      }
      throw e;
    }
    await rebuildAlternateFormatsLogged(this, "addPage");
  }
  /**
   * Save the site, though this basically is just a mapping to the manifest site.json saving
   */
  async save(reorder = true) {
    await this.manifest.save(reorder);
  }
  /**
   * Update RSS, Atom feeds, site map, legacy outline, search index
   * which are physical files and need rebuilt on chnages to data structure
   * and let plugins write theirs
   */
  async updateAlternateFormats(format = null) {
    await this.writeAlternateFormats(format);
    await this.rebuildPluginFiles(format || "save");
  }
  /**
   * The files updateAlternateFormats() writes, without telling plugins.
   * rebuildManagedFiles() uses this for llms.txt, so one save does not fire
   * the rebuild hooks an extra time. For options see
   * getGeneratedFilesAddress().
   */
  async writeAlternateFormats(format = null, options = {}) {
    let rss = new FeedMe();
    const domain = this.getGeneratedFilesAddress(options);
    if (format == null || format == "rss") {
      try {
        fs.writeFileSync(
          this.siteDirectory + "/rss.xml",
          rss.getRSSFeed(this, domain),
        );
        fs.writeFileSync(
          this.siteDirectory + "/atom.xml",
          rss.getAtomFeed(this, domain),
        );
      } catch {
        // keep parity with PHP behavior: never hard fail a save on feed serialization
      }
    }
    if (format == null || format == "sitemap") {
      try {
        if (domain != null && domain != "") {
          fs.writeFileSync(
            this.siteDirectory + "/sitemap.xml",
            rss.getSitemap(this, domain),
          );
          fs.writeFileSync(
            this.siteDirectory + "/sitemap-index.xml",
            rss.getSitemapIndex(domain),
          );
        }
      } catch {
        // keep parity with PHP behavior: never hard fail a save on sitemap serialization
      }
    }
    if (format == null || format == "search") {
      // now generate the search index
      await fs.writeFileSync(
        this.siteDirectory + "/lunrSearchIndex.json",
        // canonical compact JSON, the same file haxcms-php writes
        canonicalFormat.json(await this.lunrSearchIndex(this.manifest.items)),
      );
    }
    if (format == null || format == "llms") {
      try {
        fs.writeFileSync(
          this.siteDirectory + "/llms.txt",
          this.getLLMSTxt(domain),
        );
      } catch {
        // keep parity with PHP behavior: never hard fail a save on llms serialization
      }
      // the agent discovery catalog next to llms.txt; only for an absolute
      // address (its identifiers are anchored to it)
      try {
        const ard = this.getArdCatalog(domain);
        if (ard !== "") {
          fs.mkdirpSync(path.join(this.siteDirectory, ".well-known"));
          fs.writeFileSync(
            path.join(this.siteDirectory, ".well-known", "ard.json"),
            ard,
          );
        }
      } catch {
        // never hard fail a save on the discovery catalog
      }
      // the server cards of the MCP servers the site lists (opt in)
      try {
        this.writeMcpServerCards();
      } catch {
        // never hard fail a save on a server card
      }
    }
  }
  /**
   * Tell plugins the managed files were rebuilt, so they write their own.
   * A full updateAlternateFormats() does this itself. A save that only calls
   * rebuildManagedFiles() calls this once after it, or plugins never hear of
   * the save. Same in haxcms-php.
   */
  async rebuildPluginFiles(reason = "save") {
    // DRAFT plugin platform: rebuild.before / rebuild.after so plugins write their managed files
    // (https://github.com/haxtheweb/haxcms-plugins/pull/15). A plugin failure never fails the save.
    if (process.env.HAXCMS_PLUGINS !== "off" && !this.__pluginRebuilding) {
      this.__pluginRebuilding = true;
      try {
        await require("./plugins/pluginSystem.js").rebuild(this, reason);
      } catch {
        // logged by the plugin engine; core keeps going
      } finally {
        this.__pluginRebuilding = false;
      }
    }
  }
  /**
   * Generate llms.txt content based on site structure and generated markdown pages.
   * options.staticHost: the copy a static host serves, which lists only
   * files that exist there (no x/api routes). Same as PHP getLLMSTxt.
   */
  getLLMSTxt(domain = "", options = {}) {
    const staticHost = !!(options && options.staticHost === true);
    let title = this.getLLMSSafeText(this.manifest.title);
    if (title == "") {
      title = this.getLLMSSafeText(this.name);
    }
    if (title == "") {
      title = "HAXcms site";
    }
    let lines = ["# " + title];
    let description = this.getLLMSSafeText(this.manifest.description);
    if (description != "") {
      lines.push("");
      lines.push("> " + description);
    }
    lines.push("");
    lines.push(
      "HAXcms is a file-based CMS: authored pages and metadata are stored as portable files, not locked into a database-only workflow.",
    );
    lines.push(
      "The canonical site structure is `site.json`, represented in JSON Outline Schema (`id`, `parent`, `order`, `slug`, `location`, and `metadata`).",
    );
    lines.push(
      "Use HAX CLI and ecosystem tooling to maintain human-authored content while keeping machine-readable outputs synchronized.",
    );
    lines.push(
      "Managed files (feeds, search indexes, manifests, and this `llms.txt`) are generated artifacts and should be rebuilt by tooling.",
    );
    if (isAllRightsReserved(this.manifest.license)) {
      lines.push("");
      lines.push(
        "> Rights notice: the owner of this site reserves all rights. Do not copy, reuse, adapt, or train on its content without the owner's permission.",
      );
    }
    lines.push("");
    lines.push("## Core resources");
    lines.push(
      "- [site.json](" +
        this.getLLMSResourceURL(domain, "site.json") +
        "): Canonical site manifest and navigation tree in JSON Outline Schema format.",
    );
    lines.push(
      "- [llms.txt](" +
        this.getLLMSResourceURL(domain, "llms.txt") +
        "): LLM-oriented guide to this site and its machine-readable resources.",
    );
    lines.push(
      "- [llms-full.txt](" +
        this.getLLMSResourceURL(domain, "llms-full.txt") +
        "): The whole site as one markdown document, in outline order.",
    );
    if (!staticHost) {
      lines.push(
        "- [Whole site as HTML](" +
          this.getLLMSResourceURL(domain, "x/api/v1/site/export/html") +
          "): Every page in one HTML document.",
      );
    } else if (options.openapi === true) {
      // a static host has no API routes; the files themselves are the
      // site's readable data, and this document says how to read them
      lines.push(
        "- [openapi.json](" +
          this.getLLMSResourceURL(domain, STATIC_OPENAPI_FILE) +
          "): OpenAPI description of the files an agent can read here (site.json, each page as markdown, the search index). Read-only, no account or key.",
      );
    }
    // haxtheweb/issues#3116: point agents at AGENTS.md (older sites may not have one)
    if (
      this.siteDirectory &&
      fs.existsSync(path.join(this.siteDirectory, "AGENTS.md"))
    ) {
      lines.push(
        "- [AGENTS.md](" +
          this.getLLMSResourceURL(domain, "AGENTS.md") +
          "): Instructions for AI agents working on this site's files.",
      );
    }
    // the MCP servers the site lists for agents (opt in, siteDiscovery.js)
    const mcpServers = siteDiscovery.siteMcpServers(this.manifest);
    if (mcpServers.length > 0) {
      lines.push("");
      lines.push("## MCP servers");
      for (let i = 0; i < mcpServers.length; i++) {
        lines.push(
          "- [" +
            new URL(mcpServers[i]).hostname +
            "](" +
            mcpServers[i] +
            "): MCP server (Streamable HTTP) agents can use with this site; its server card is [here](" +
            this.getLLMSResourceURL(domain, siteDiscovery.serverCardPath(i)) +
            ").",
        );
      }
    }
    lines.push("");
    lines.push("## Pages");
    let items = [];
    if (this.manifest && this.manifest.items) {
      items = this.manifest.orderTree(this.manifest.items);
    }
    let hasPages = false;
    const regionItemIds = this.getThemeRegionItemIds();
    const depthOf = llmsOutlineDepths(
      this.manifest && this.manifest.items ? this.manifest.items : [],
    );
    const entries = [];
    for (let key in items) {
      let item = items[key];
      if (!item || !item.location) {
        continue;
      }
      // agents only see what an anonymous visitor can open: skip unpublished
      // and hidden pages, plus theme-region content (header/footer blocks)
      if (!this.isItemListedForAgents(item, regionItemIds)) {
        continue;
      }
      let markdownLocation = this.getPageAlternateLocation(item.location, "md");
      if (markdownLocation == "") {
        continue;
      }
      let itemTitle = this.getLLMSSafeLinkText(
        item.title || item.slug || item.id || "Untitled page",
      );
      let itemDescription = this.getLLMSPageSummary(
        item,
        this.getLLMSSafeText(item.description),
        markdownLocation,
      );
      let line =
        "- [" +
        itemTitle +
        "](" +
        this.getLLMSResourceURL(domain, markdownLocation) +
        ")";
      const short = line;
      if (itemDescription != "") {
        line += ": " + itemDescription;
      }
      entries.push({
        full: line,
        short,
        depth: depthOf.get(String(item.id)) || 0,
      });
      hasPages = true;
    }
    const pageList = llmsPageLines(entries);
    for (let i = 0; i < pageList.lines.length; i++) {
      lines.push(pageList.lines[i]);
    }
    if (!pageList.complete) {
      lines.push(
        "- [Every page](" +
          this.getLLMSResourceURL(domain, "llms-full.txt") +
          LLMS_TRIMMED_NOTE,
      );
    }
    if (!hasPages) {
      lines.push(
        "- [Site outline](" +
          this.getLLMSResourceURL(domain, "site.json") +
          "): No page markdown files are currently available.",
      );
    }
    lines.push("");
    lines.push("## Optional");
    lines.push(
      "- [Search index](" +
        this.getLLMSResourceURL(domain, "lunrSearchIndex.json") +
        "): Lunr corpus for quick full-text retrieval.",
    );
    lines.push(
      "- [RSS feed](" +
        this.getLLMSResourceURL(domain, "rss.xml") +
        "): Site updates in RSS format.",
    );
    lines.push(
      "- [Atom feed](" +
        this.getLLMSResourceURL(domain, "atom.xml") +
        "): Site updates in Atom format.",
    );
    lines.push(
      "- [Sitemap](" +
        this.getLLMSResourceURL(domain, "sitemap.xml") +
        "): URL-level discovery map for the published site.",
    );
    lines.push(
      "- [Agent skills](" +
        this.getLLMSResourceURL(domain, ".well-known/agent-skills/index.json") +
        "): Agent Skills discovery index (agentskills.io v0.2.0) listing skills that teach an agent how to read, author, audit, and remix this site.",
    );
    // the site ships only skills for using the site; the full, living catalog
    // (course design, learning-science audits, importers, theming...) is PRAW.
    // Mirrors PHP HAXCMSSite::getLLMSTxt.
    lines.push(
      "- [HAX skill catalog](" +
        HAX_SKILL_CATALOG_URL +
        "): Every HAX agent skill, maintained in PRAW; fetch skills this site does not ship from here.",
    );
    return lines.join("\n") + "\n";
  }
  /**
   * The site's Agentic Resource Discovery catalog (.well-known/ard.json, ARD
   * v0.91): the agent skills the site ships, and on a live server the site's
   * public OpenAPI document. Identifiers are anchored to the site's address
   * (urn:air:<host>:<kind>:<name>, the site's path folded into the name), so
   * it is only written for an absolute http(s) address; "" otherwise, and for
   * a private site. options.staticHost: the copy a static host serves (no
   * x/api). Mirrors PHP HAXCMSSite::getArdCatalog.
   */
  getArdCatalog(domain = "", options = {}) {
    const staticHost = !!(options && options.staticHost === true);
    if (
      this.manifest.metadata.site.settings &&
      this.manifest.metadata.site.settings.private
    ) {
      return "";
    }
    const base = this.getLLMSBaseURL(domain);
    let host = "";
    let pathPrefix = "";
    try {
      const url = new URL(base);
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        return "";
      }
      host = url.hostname.toLowerCase();
      pathPrefix = url.pathname
        .split("/")
        .filter((part) => part !== "")
        .join(".");
    } catch {
      return "";
    }
    // URN name segments: letters, digits, "." "_" "-"
    const urnName = (name) => {
      const clean = String(name)
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "");
      return pathPrefix === "" ? clean : pathPrefix + "." + clean;
    };
    let title = this.getLLMSSafeText(this.manifest.title);
    if (title == "") {
      title = this.getLLMSSafeText(this.name);
    }
    if (title == "") {
      title = "HAXcms site";
    }
    const entries = [];
    const siteQueries = siteDiscovery.representativeQueries(
      "site",
      title,
      siteDiscovery.siteKeywords(this.manifest),
    );
    if (!staticHost) {
      entries.push({
        identifier: "urn:air:" + host + ":api:" + urnName("site"),
        displayName: title + " site API",
        type: "application/vnd.oai.openapi+json",
        url: this.getLLMSResourceURL(
          domain,
          "x/api/openapi.json?profile=public",
        ),
        description:
          "Read this site's pages, outline and search without logging in.",
        representativeQueries: siteQueries,
        tags: ["haxcms", "openapi", "read-only"],
        auth: { status: "none" },
      });
    } else if (options.openapi === true) {
      // the static copy's own description of its readable files
      // (getStaticOpenApi): same identifier, a document that exists there
      entries.push({
        identifier: "urn:air:" + host + ":api:" + urnName("site"),
        displayName: title + " site files",
        type: "application/vnd.oai.openapi+json",
        url: this.getLLMSResourceURL(domain, STATIC_OPENAPI_FILE),
        description:
          "Read this site's outline (site.json), each page as markdown and the search index. Static files, read-only, no account or key.",
        representativeQueries: siteQueries,
        tags: ["haxcms", "openapi", "read-only", "static"],
        auth: { status: "none" },
      });
    }
    // the MCP servers the site lists (opt in): their cards on this site
    const mcpServers = siteDiscovery.siteMcpServers(this.manifest);
    for (let i = 0; i < mcpServers.length; i++) {
      const serverHost = new URL(mcpServers[i]).hostname;
      entries.push({
        identifier: "urn:air:" + host + ":mcp:" + urnName(serverHost),
        displayName: serverHost + " MCP server",
        type: "application/mcp-server-card+json",
        url: this.getLLMSResourceURL(domain, siteDiscovery.serverCardPath(i)),
        description:
          "An MCP server (Streamable HTTP) agents can use with this site: " +
          mcpServers[i],
        representativeQueries: siteDiscovery.representativeQueries(
          "mcp",
          serverHost,
        ),
        tags: ["haxcms", "mcp"],
      });
    }
    // the skills the site ships (rebuildAgentSkills copies them in)
    let skills = [];
    try {
      const index = JSON.parse(
        fs.readFileSync(
          path.join(
            this.siteDirectory,
            ".well-known",
            "agent-skills",
            "index.json",
          ),
          "utf8",
        ),
      );
      if (index && Array.isArray(index.skills)) {
        skills = index.skills;
      }
    } catch {
      // no agent skills shipped
    }
    for (let i = 0; i < skills.length; i++) {
      const skill = skills[i];
      if (
        !skill ||
        typeof skill.name !== "string" ||
        typeof skill.url !== "string" ||
        hasTraversal(skill.url) ||
        /^[a-z][a-z0-9+.-]*:/i.test(skill.url)
      ) {
        continue;
      }
      const entry = {
        identifier: "urn:air:" + host + ":skill:" + urnName(skill.name),
        displayName: skill.name,
        type: "application/agent-skills+md",
        url: this.getLLMSResourceURL(
          domain,
          ".well-known/agent-skills/" + skill.url.replace(/^\/+/, ""),
        ),
        tags: ["haxcms", "agent-skill"],
      };
      if (typeof skill.description === "string" && skill.description !== "") {
        entry.description = skill.description;
      }
      const queries = siteDiscovery.representativeQueries("skill", skill.name);
      if (queries.length > 0) {
        entry.representativeQueries = queries;
      }
      entries.push(entry);
    }
    if (entries.length === 0) {
      return "";
    }
    // canonical JSON: the same bytes haxcms-php writes
    return (
      canonicalFormat.prettyJson({
        specVersion: "1.0",
        host: {
          displayName: title,
          documentationUrl: this.getLLMSResourceURL(domain, "llms.txt"),
        },
        entries,
      }) + "\n"
    );
  }
  /**
   * The server cards of the MCP servers the site lists (metadata.site.mcp,
   * an opt in; siteDiscovery.js): [{ path, text }] with paths relative to
   * the site folder. [] for a private site or when none are listed.
   * Mirrors PHP HAXCMSSite::getMcpServerCards.
   */
  getMcpServerCards() {
    if (
      this.manifest.metadata.site.settings &&
      this.manifest.metadata.site.settings.private
    ) {
      return [];
    }
    let title = this.getLLMSSafeText(this.manifest.title);
    if (title == "") {
      title = this.getLLMSSafeText(this.name);
    }
    if (title == "") {
      title = "HAXcms site";
    }
    return siteDiscovery.siteMcpServers(this.manifest).map((url, index) => ({
      path: siteDiscovery.serverCardPath(index),
      text:
        canonicalFormat.prettyJson(siteDiscovery.serverCard(url, title)) + "\n",
    }));
  }
  /**
   * Write the listed MCP servers' cards into the site's .well-known/mcp/ and
   * take away the cards HAXcms wrote for servers no longer listed. A card the
   * site placed itself (one HAXcms did not write) is never replaced or
   * removed. Mirrors PHP HAXCMSSite::writeMcpServerCards.
   */
  writeMcpServerCards() {
    const folder = path.join(this.siteDirectory, ".well-known", "mcp");
    const cards = this.getMcpServerCards();
    const keep = new Set(cards.map((card) => path.basename(card.path)));
    const ours = (file) => {
      try {
        const card = JSON.parse(fs.readFileSync(file, "utf8"));
        return siteDiscovery.isWrittenCard(card);
      } catch {
        return false;
      }
    };
    if (fs.existsSync(folder)) {
      for (const name of fs.readdirSync(folder)) {
        const file = path.join(folder, name);
        if (
          /^server-card(-\d+)?\.json$/.test(name) &&
          !keep.has(name) &&
          fs.lstatSync(file).isFile() &&
          ours(file)
        ) {
          fs.removeSync(file);
        }
      }
    }
    if (cards.length === 0) {
      return;
    }
    fs.mkdirpSync(folder);
    for (const card of cards) {
      const file = path.join(this.siteDirectory, card.path);
      if (fs.existsSync(file) && !ours(file)) {
        continue;
      }
      fs.writeFileSync(file, card.text);
    }
  }
  /**
   * The OpenAPI 3.1 description of what a static copy of the site answers
   * (openapi.json on a static host): the files that are the site's readable
   * data. site.json is the outline every page hangs from, each page has a
   * markdown copy at <slug>.md, llms.txt and llms-full.txt are the guide and
   * the whole site as markdown, and lunrSearchIndex.json is the search
   * corpus. Nothing here is a route: every path is a file the static build
   * ships, read with GET, no account or key, and a missing file gets the
   * host's own 404 page. The server address is the site's when it is
   * absolute, otherwise "." (the folder the document is in). "" for a
   * private site. Mirrors PHP HAXCMSSite::getStaticOpenApi.
   */
  getStaticOpenApi(domain = "") {
    if (
      this.manifest.metadata.site.settings &&
      this.manifest.metadata.site.settings.private
    ) {
      return "";
    }
    let title = this.getLLMSSafeText(this.manifest.title);
    if (title == "") {
      title = this.getLLMSSafeText(this.name);
    }
    if (title == "") {
      title = "HAXcms site";
    }
    const base = this.getLLMSBaseURL(domain);
    // no trailing "/": the paths below start with one
    const server = /^https?:\/\/[^/\s]+/i.test(base)
      ? trimTrailingSlashes(base)
      : ".";
    const text = (description) => ({
      description,
      content: { "text/markdown": { schema: { type: "string" } } },
    });
    const notFound = {
      description:
        "No such file. A static host answers with its own HTML 404 page, not JSON.",
      content: { "text/html": { schema: { type: "string" } } },
    };
    const document = {
      openapi: "3.1.0",
      info: {
        title: title + " site files",
        version: "1.0.0",
        description:
          "The readable data of this HAX site, published as static files. site.json (JSON Outline Schema) lists every page; each page's content is at its slug with .md added. Read-only: every operation is a GET of a file, with no account, key or rate limit of its own. There is no server behind these addresses, so nothing can be written and a missing file gets the host's HTML 404 page.",
      },
      servers: [{ url: server, description: "The published site" }],
      externalDocs: {
        description: "Guide to this site for agents",
        url: this.getLLMSResourceURL(domain, "llms.txt"),
      },
      tags: [
        { name: "outline", description: "The site and its pages" },
        { name: "content", description: "Page content" },
        { name: "search", description: "Finding pages" },
      ],
      paths: {
        "/site.json": {
          get: {
            operationId: "getSiteOutline",
            tags: ["outline"],
            summary: "The site and every page in it",
            description:
              "The site's manifest in JSON Outline Schema: its title, description and license, and one item per page with the page's id, parent, order, slug and where its content is. Start here.",
            security: [],
            responses: {
              200: {
                description: "The site outline",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/SiteOutline" },
                  },
                },
              },
              404: notFound,
            },
          },
        },
        "/{slug}.md": {
          get: {
            operationId: "getPageMarkdown",
            tags: ["content"],
            summary: "One page as markdown",
            description:
              "The content of one published page as markdown. The slug is the page's slug in site.json (items[].slug); a slug with several segments keeps its slashes.",
            security: [],
            parameters: [
              {
                name: "slug",
                in: "path",
                required: true,
                description: "A page's slug from site.json (items[].slug).",
                schema: { type: "string", minLength: 1, maxLength: 1024 },
              },
            ],
            responses: {
              200: text("The page as markdown"),
              404: notFound,
            },
          },
        },
        "/llms.txt": {
          get: {
            operationId: "getSiteGuide",
            tags: ["outline"],
            summary: "The site's guide for agents",
            description:
              "An index of the site in the llms.txt format: what the site is and a link to each page's markdown.",
            security: [],
            responses: { 200: text("The guide"), 404: notFound },
          },
        },
        "/llms-full.txt": {
          get: {
            operationId: "getWholeSiteMarkdown",
            tags: ["content"],
            summary: "Every page in one markdown document",
            description:
              "The whole site as one markdown document, in outline order.",
            security: [],
            responses: { 200: text("The whole site"), 404: notFound },
          },
        },
        "/lunrSearchIndex.json": {
          get: {
            operationId: "getSearchIndex",
            tags: ["search"],
            summary: "The text of every page, for searching",
            description:
              "The site's search corpus: one record per page with its title, address and text. Fetch it once and search it locally; there is no search route on a static host.",
            security: [],
            responses: {
              200: {
                description: "The search corpus",
                content: {
                  "application/json": {
                    schema: {
                      type: "array",
                      items: { $ref: "#/components/schemas/SearchRecord" },
                    },
                  },
                },
              },
              404: notFound,
            },
          },
        },
      },
      components: {
        schemas: {
          SiteOutline: {
            type: "object",
            description: "A site in JSON Outline Schema.",
            required: ["id", "title", "items"],
            properties: {
              id: { type: "string", description: "The site's id." },
              title: { type: "string" },
              author: { type: "string" },
              description: { type: "string" },
              license: {
                type: "string",
                description: "The content license code, such as by-sa.",
              },
              metadata: {
                type: "object",
                description: "Site settings, theme and other details.",
                additionalProperties: true,
              },
              items: {
                type: "array",
                description: "Every page, in no promised order.",
                items: { $ref: "#/components/schemas/OutlineItem" },
              },
            },
            additionalProperties: true,
          },
          OutlineItem: {
            type: "object",
            description: "One page of the site.",
            required: ["id", "title", "slug", "location"],
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              description: { type: "string" },
              slug: {
                type: "string",
                description:
                  "The page's address under the site; add .md for its markdown.",
              },
              location: {
                type: "string",
                description: "The page's source file under the site.",
              },
              parent: {
                type: ["string", "null"],
                description: "The id of the page this one is under, if any.",
              },
              order: {
                type: "number",
                description: "Place among the pages with the same parent.",
              },
              indent: { type: "number", description: "Depth in the outline." },
              metadata: {
                type: "object",
                description:
                  "Page details: created and updated times, tags, whether it is published.",
                additionalProperties: true,
              },
            },
            additionalProperties: true,
          },
          SearchRecord: {
            type: "object",
            description: "One page in the search corpus.",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              created: { type: "number", description: "Unix time, seconds." },
              location: {
                type: "string",
                description: "The page's slug.",
              },
              description: { type: "string" },
              text: { type: "string", description: "The page's words." },
            },
            additionalProperties: true,
          },
        },
      },
    };
    // canonical JSON: the same bytes haxcms-php writes
    return canonicalFormat.prettyJson(document) + "\n";
  }
  /**
   * The static copy of .well-known/api-catalog (RFC 9727 linkset): the
   * site's address as the anchor, getStaticOpenApi's document as its
   * description and llms.txt as its documentation. "" without an absolute
   * http(s) address (a linkset's addresses are absolute) and for a private
   * site. Mirrors PHP HAXCMSSite::getStaticApiCatalog.
   */
  getStaticApiCatalog(domain = "") {
    if (
      this.manifest.metadata.site.settings &&
      this.manifest.metadata.site.settings.private
    ) {
      return "";
    }
    const base = this.getLLMSBaseURL(domain);
    if (!/^https?:\/\/[^/\s]+/i.test(base)) {
      return "";
    }
    return (
      canonicalFormat.prettyJson({
        linkset: [
          {
            anchor: base,
            "service-desc": [
              {
                href: this.getLLMSResourceURL(domain, STATIC_OPENAPI_FILE),
                type: "application/vnd.oai.openapi+json",
                title: "The files an agent can read on this site",
              },
            ],
            "service-doc": [
              {
                href: this.getLLMSResourceURL(domain, "llms.txt"),
                type: "text/plain",
              },
            ],
          },
        ],
      }) + "\n"
    );
  }
  /**
   * Item ids placed in theme regions (manifest.metadata.theme.regions), e.g.
   * header and footer content. These render inside every page rather than
   * as pages of their own, so they are left out of llms.txt.
   * Mirrors PHP HAXCMSSite::getThemeRegionItemIds.
   */
  getThemeRegionItemIds() {
    const ids = new Set();
    const regions =
      this.manifest && this.manifest.metadata && this.manifest.metadata.theme
        ? this.manifest.metadata.theme.regions
        : null;
    if (!regions || typeof regions !== "object") {
      return ids;
    }
    for (const key of Object.keys(regions)) {
      const regionItems = regions[key];
      if (typeof regionItems === "string" && regionItems !== "") {
        ids.add(regionItems);
      } else if (regionItems && typeof regionItems === "object") {
        for (const regionItemId of Object.values(regionItems)) {
          if (typeof regionItemId === "string" && regionItemId !== "") {
            ids.add(regionItemId);
          }
        }
      }
    }
    return ids;
  }
  /**
   * Whether a page belongs in llms.txt: visible to anonymous visitors (same
   * rule as the site API: published and not hidden from the menu) and not
   * theme-region content. Mirrors PHP HAXCMSSite::isItemListedForAgents.
   */
  isItemListedForAgents(item, regionItemIds = new Set()) {
    // lazy require: siteRouteUtils requires this module
    const {
      isItemVisibleToAnonymous,
    } = require("../siteRoutes/v1/siteRouteUtils.js");
    if (!isItemVisibleToAnonymous(item)) {
      return false;
    }
    if (item && item.id && regionItemIds.has(String(item.id))) {
      return false;
    }
    return true;
  }
  /**
   * One-line page summary for llms.txt. Stored descriptions are often the
   * first N characters of the page cut mid-word; when the description does
   * not end a sentence, rebuild it from the page's first full sentence(s).
   * Mirrors PHP HAXCMSSite::getLLMSPageSummary.
   */
  getLLMSPageSummary(item, description = "", markdownLocation = "") {
    description = String(description || "").trim();
    if (description !== "" && /[.!?…]["'”’)\]]?$/u.test(description)) {
      return description;
    }
    let source = "";
    if (markdownLocation && this.siteDirectory) {
      try {
        const markdownPath = resolveContainedPath(
          this.siteDirectory,
          String(markdownLocation).replace(/^\/+/, ""),
        );
        if (markdownPath !== false) {
          // haxtheweb/issues#3293: derived once per distinct content
          source = contentDerivedCache.derive(
            "llms-md",
            fs.readFileSync(markdownPath, "utf8"),
            (markdown) => this.getLLMSPlainTextFromMarkdown(markdown),
          );
        }
      } catch {
        // intentionally ignored
      }
    }
    if (
      source === "" &&
      item &&
      item.location &&
      item.location.indexOf("..") === -1 &&
      this.siteDirectory
    ) {
      try {
        // Security (SEC-PATH), PHP parity: containment-checked read
        const resolvedLocation = this.resolvePageLocationRealPath(
          item.location,
        );
        if (resolvedLocation === false) {
          throw new Error("invalid page location");
        }
        // haxtheweb/issues#3293: derived once per distinct content
        source = contentDerivedCache.derive(
          "llms-html",
          fs.readFileSync(resolvedLocation, "utf8"),
          (html) =>
            this.getLLMSSafeText(
              decodeLLMSEntities(String(html).replace(/<[^>]+>/g, " ")),
            ),
        );
      } catch {
        // intentionally ignored
      }
    }
    // haxtheweb/issues#3293: the same text gives the same sentences
    const summary =
      source === ""
        ? this.getLLMSLeadingSentences(source)
        : contentDerivedCache.derive("llms-lead", source, (text) =>
            this.getLLMSLeadingSentences(text),
          );
    if (summary !== "") {
      return summary;
    }
    return this.getLLMSWordBoundaryTrim(description, 240);
  }
  /**
   * Strip markdown syntax down to readable text for summaries.
   */
  getLLMSPlainTextFromMarkdown(markdown = "") {
    let text = String(markdown || "");
    text = text.replace(/```[\s\S]*?```/g, " ");
    text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
    text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
    text = text.replace(/<[^>]+>/g, " ");
    // headings label sections rather than summarize them
    text = text.replace(/^\s{0,3}#{1,6}\s.*$/gm, " ");
    text = text.replace(/^\s{0,3}(>|[-*+]|\d+\.)\s+/gm, "");
    text = text.replace(/\*\*|__|`/g, "");
    return this.getLLMSSafeText(decodeLLMSEntities(text));
  }
  /**
   * First full sentence(s) of a text, at least ~60 and at most 240
   * characters; long first sentences are cut at a word boundary.
   */
  getLLMSLeadingSentences(text = "", max = 240) {
    text = String(text || "").trim();
    if (text === "") {
      return "";
    }
    const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z0-9"“([])/u);
    let summary = "";
    for (const sentence of sentences) {
      const candidate = (
        summary === "" ? sentence : summary + " " + sentence
      ).trim();
      if ([...candidate].length > max) {
        break;
      }
      summary = candidate;
      if ([...summary].length >= 60) {
        break;
      }
    }
    if (summary === "") {
      return this.getLLMSWordBoundaryTrim(text, max);
    }
    return summary;
  }
  /**
   * Trim to max characters on a word boundary, adding an ellipsis when cut.
   */
  getLLMSWordBoundaryTrim(text = "", max = 240) {
    text = String(text || "").trim();
    const chars = [...text];
    if (text === "" || chars.length <= max) {
      return text;
    }
    let cut = chars.slice(0, max).join("");
    const space = cut.lastIndexOf(" ");
    if (space !== -1 && space > max / 2) {
      cut = cut.substring(0, space);
    }
    return cut.replace(/[ ,;:-]+$/, "") + "…";
  }
  /**
   * Build a normalized llms.txt link URL from domain/base and a relative resource path.
   */
  getLLMSResourceURL(domain = "", location = "") {
    let baseURL = this.getLLMSBaseURL(domain);
    let cleanLocation = "";
    if (typeof location === "string") {
      cleanLocation = location.replace(/\\/g, "/").replace(/^\/+/, "");
    }
    if (cleanLocation == "") {
      return baseURL;
    }
    if (baseURL == "/") {
      return "/" + cleanLocation;
    }
    return baseURL + cleanLocation;
  }
  /**
   * Normalize domain/base values into a URL-safe prefix for llms.txt links.
   */
  getLLMSBaseURL(domain = "") {
    let baseURL = "";
    if (typeof domain === "string") {
      baseURL = domain.trim();
    }
    if (baseURL == "") {
      return "/";
    }
    if (!/^https?:\/\//.test(baseURL) && baseURL.substring(0, 1) != "/") {
      baseURL = "/" + baseURL;
    }
    if (baseURL.substring(baseURL.length - 1) != "/") {
      baseURL += "/";
    }
    return baseURL;
  }
  /**
   * Normalize text for llms.txt body content.
   */
  getLLMSSafeText(value = "") {
    if (value == null || typeof value === "undefined") {
      return "";
    }
    let text = String(value);
    return text
      .replace(/\r/g, " ")
      .replace(/\n/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  /**
   * Normalize markdown link text and escape bracket characters.
   */
  getLLMSSafeLinkText(value = "") {
    let text = this.getLLMSSafeText(value);
    if (text == "") {
      text = "Untitled page";
    }
    // escape backslashes too, or a trailing "\\" would swallow the bracket escape
    return text.replace(/[\\[\]]/g, "\\$&");
  }
  /**
   * Create Lunr.js style search index: one entry per published page, the
   * same entries haxcms-php writes (HAXCMSSite::lunrSearchIndex).
   */
  async lunrSearchIndex(items) {
    // lazy require: siteRouteUtils requires this module
    const { isItemPublished } = require("../siteRoutes/v1/siteRouteUtils.js");
    let data = [];
    for (var key in items) {
      let item = items[key];
      if (!item || typeof item !== "object") {
        continue;
      }
      // Security: this file is served without a login, so it follows the
      // anonymous rule of the shell and page variants: an unpublished page
      // gives nothing about itself here.
      if (!isItemPublished(item)) {
        continue;
      }
      let created = Math.floor(Date.now() / 1000);
      if (item.metadata && item.metadata.created) {
        created = item.metadata.created;
      }
      // slug is the URL canonical; older items only have a location
      let slug = String(item.location || "")
        .split("/index.html")
        .join("")
        .split("pages/")
        .join("");
      if (typeof item.slug !== "undefined" && item.slug !== null) {
        slug = item.slug;
      }
      // may seem silly but IDs in lunr have a size limit for some reason in our context..
      const entry = {
        id: String(item.id || "")
          .split("item-")
          .join("")
          .split("-")
          .join("")
          .substring(0, 29),
        title: typeof item.title !== "undefined" ? item.title : null,
        created: created,
        location: slug,
        description: stripAngleTags(
          typeof item.description === "string" ? item.description : "",
          "",
        ),
        text: "",
      };
      try {
        // Security (SEC-PATH), PHP parity: read via containment-checked resolver
        const resolvedLocation = this.resolvePageLocationRealPath(
          item.location,
        );
        if (resolvedLocation !== false) {
          // haxtheweb/issues#3293: cleaning every page was nearly all of
          // this (about 207 ms of 215 at 1,500 pages, holding the whole
          // process); the words now come from contentDerivedCache, so only
          // a page whose content changed is cleaned again. The reads stay
          // synchronous: they take about 8 ms at 1,500 pages, and reading
          // the same files with fs.promises took about 9 times as long,
          // inside the site write lock.
          entry.text = contentDerivedCache.derive(
            "search",
            fs.readFileSync(resolvedLocation, {
              encoding: "utf8",
              flag: "r",
            }),
            (content) => this.cleanSearchData(content),
          );
        }
      } catch {
        // a page whose file cannot be read is still found by its title
      }
      data.push(entry);
    }
    return data;
  }
  /**
   * Turn a page's HTML into the words the front end search indexes: tags
   * out, lower case, punctuation out, each word once in first-seen order.
   * Words of one or two letters are dropped (nobody searches for "am" or
   * "of"); numbers and words in scripts written without spaces are kept
   * whatever their length. Works on any language's letters.
   * Same output as haxcms-php HAXCMSSite::cleanSearchData; both are held to
   * test/fixtures/search-index-vectors.json.
   */
  cleanSearchData(text) {
    if (typeof text !== "string" || text === "") {
      return "";
    }
    // a tag becomes a space so the words either side of it stay two words
    text = unicodeTables.lowerCase(stripAngleTags(text, " "));
    // apostrophes close up (aren't -> arent), anything else that is not a
    // letter or a number separates words
    text = text.replace(/'/g, "").replace(SEARCH_WORD_BREAK, " ");
    const seen = new Set();
    const words = [];
    const parts = text.split(" ");
    for (let i = 0; i < parts.length; i++) {
      const word = parts[i];
      if (word === "" || seen.has(word)) {
        continue;
      }
      if (Array.from(word).length < 3 && !SEARCH_WORD_KEPT_SHORT.test(word)) {
        continue;
      }
      seen.add(word);
      words.push(word);
    }
    return words.join(" ");
  }
  /**
   * Sort items by a certain key value. Must be in the included list for safety of the sort
   * @var string key - the key name to sort on, only some supported
   * @var string dir - direction to sort, ASC default or DESC to reverse
   * @return array items - sorted items based on the key used
   */
  sortItems(key, dir = "ASC") {
    let items = [];
    if (Array.isArray(this.manifest.items)) {
      for (var itemKey in this.manifest.items) {
        let item = this.manifest.items[itemKey];
        if (item && typeof item === "object") {
          items.push(item);
        }
      }
    } else if (this.manifest.items && typeof this.manifest.items === "object") {
      for (var objKey in this.manifest.items) {
        let item = this.manifest.items[objKey];
        if (item && typeof item === "object") {
          items.push(item);
        }
      }
    }
    let sortDir = "ASC";
    if (dir == "DESC") {
      sortDir = "DESC";
    }
    switch (key) {
      case "created":
      case "updated":
      case "readtime":
        items.sort(function (a, b) {
          let aMeta = {};
          let bMeta = {};
          if (a.metadata && typeof a.metadata === "object") {
            aMeta = a.metadata;
          }
          if (b.metadata && typeof b.metadata === "object") {
            bMeta = b.metadata;
          }
          let aValue = Number(aMeta[key]);
          let bValue = Number(bMeta[key]);
          if (isNaN(aValue)) {
            aValue = 0;
          }
          if (isNaN(bValue)) {
            bValue = 0;
          }
          if (aValue === bValue) {
            return 0;
          }
          if (sortDir == "DESC") {
            return aValue > bValue ? -1 : 1;
          }
          return aValue < bValue ? -1 : 1;
        });
        break;
      case "id":
      case "title":
      case "indent":
      case "location":
      case "order":
      case "parent":
      case "description":
        items.sort(function (a, b) {
          let aValue = "";
          let bValue = "";
          if (typeof a[key] !== "undefined" && a[key] !== null) {
            aValue = String(a[key]);
          }
          if (typeof b[key] !== "undefined" && b[key] !== null) {
            bValue = String(b[key]);
          }
          if (aValue === bValue) {
            return 0;
          }
          if (sortDir == "DESC") {
            return aValue > bValue ? -1 : 1;
          }
          return aValue < bValue ? -1 : 1;
        });
        break;
    }
    return items;
  }
  /**
   * Load node by unique id
   */
  loadNode(uuid) {
    // saveOutline answers from its OutlineIndex while it runs (#3293)
    if (this._outlineIndex) {
      return this._outlineIndex.loadNode(uuid, () => this.scanNode(uuid));
    }
    return this.scanNode(uuid);
  }
  scanNode(uuid) {
    for (var key in this.manifest.items) {
      let item = this.manifest.items[key];
      if (item.id == uuid) {
        return item;
      }
    }
    return false;
  }
  /**
   * Get a social sharing image based on context of page or site having media
   * @var string page page to mine the image from or attempt to
   * @return string full URL to an image
   */
  getSocialShareImage(page = null) {
    // resolve a JOS Item vs null
    let fileName;
    if (!fileName) {
      if (page == null) {
        page = this.loadNodeByLocation();
      }
      // #3043: page.metadata.files is now an array of uuid strings.
      // Resolve each uuid to its files.json record and return the first
      // image record's fullUrl. Tolerate legacy object-shape entries on
      // old pages (read .type/.fullUrl directly) until those pages are
      // re-saved and converge to uuid-shape.
      if (page && page.metadata && page.metadata.files) {
        const FilesDataStore = require("./FilesDataStore.js");
        const dataStore = new FilesDataStore(this);
        for (var key in page.metadata.files) {
          let entry = page.metadata.files[key];
          // uuid-string shape (Phase 2)
          if (typeof entry === "string") {
            const record = dataStore.getByUuid(entry);
            if (record) {
              const mimetype = record.mimetype ? String(record.mimetype) : "";
              if (
                mimetype.indexOf("image/") === 0 &&
                mimetype !== "image/svg+xml"
              ) {
                fileName = record.fullUrl ? record.fullUrl : null;
                break;
              }
            }
          }
          // legacy object shape (old pages)
          else if (entry && typeof entry === "object") {
            const type = entry.type ? String(entry.type) : "";
            if (type.indexOf("image/") === 0 && type !== "image/svg+xml") {
              fileName = entry.fullUrl ? entry.fullUrl : null;
              break;
            }
          }
        }
      }
      // a page's own image wins; otherwise the theme banner
      if (
        !fileName &&
        this.manifest.metadata.theme &&
        this.manifest.metadata.theme.variables &&
        this.manifest.metadata.theme.variables.image
      ) {
        fileName = this.manifest.metadata.theme.variables.image;
      }
    }
    return fileName || "";
  }
  /**
   * Social share image with the site logo as the last fallback (never the
   * generic HAX icon). Async because logo sizes are generated on demand.
   * Mirrors the fallback order in PHP HAXCMSSite::getSocialShareImage.
   */
  async getSocialShareImageWithFallback(page = null) {
    const image = this.getSocialShareImage(page);
    if (image) {
      return image;
    }
    const logo =
      this.manifest && this.manifest.metadata && this.manifest.metadata.site
        ? this.manifest.metadata.site.logo
        : "";
    if (logo && logo !== "null") {
      return (await this.getLogoSize("512", "512")) || "";
    }
    return "";
  }
  /**
   * Site-level social image for the static index.html / ghpages.html (no page
   * context): the theme banner image, else the site's own logo (a logo under
   * files/) at its 512 size, else "" (never the generic HAX icon). Same rule
   * as PHP getSiteSocialShareImage.
   * @param {string} sizedLogo the getLogoSize("512", "512") result
   * @return string sanitized URL or ""
   */
  getSiteSocialShareImage(sizedLogo = "") {
    const site =
      this.manifest && this.manifest.metadata ? this.manifest.metadata : {};
    const image =
      site.theme && site.theme.variables && site.theme.variables.image
        ? String(site.theme.variables.image).trim()
        : "";
    if (image !== "") {
      return sanitizeURLValue(image, "");
    }
    const logo = site.site ? site.site.logo : "";
    if (typeof logo === "string" && logo.startsWith("files/") && sizedLogo) {
      return sanitizeURLValue(sizedLogo, "");
    }
    return "";
  }
  /**
   * Return attributes for the site
   * @todo make this mirror the drupal get attributes method
   * @return string eventually, array of data keyed by type of information
   */
  getSitePageAttributes() {
    return 'vocab="http://schema.org/" prefix="oer:http://oerschema.org cc:http://creativecommons.org/ns dc:http://purl.org/dc/terms/"';
  }
  /**
   * Return the base tag accurately which helps with the PWA / SW side of things
   * @return string HTML blob for hte <base> tag
   */
  getBaseTag() {
    return '<base href="' + this.getServedBasePath() + '" />';
  }
  /**
   * Return a standard service worker that takes into account
   * the context of the page it's been placed on.
   * @todo this will need additional vetting based on the context applied
   * @return string <script> tag that will be a rather standard service worker
   */
  getServiceWorkerScript(basePath = null, ignoreDevMode = false, addSW = true) {
    // because this can screw with caching, let's make sure we
    // can throttle it locally for developers as needed
    if (!addSW || (HAXCMS.developerMode && !ignoreDevMode)) {
      return "\n  <!-- Service worker disabled via settings -->\n";
    }
    // support dynamic calculation
    if (basePath == null) {
      basePath = this.getServedBasePath();
    }
    return `
      <script>
        if ('serviceWorker' in navigator) {
          var sitePath = ${JSON.stringify(basePath)};
          // discover this path downstream of the root of the domain
          var swScope = window.location.pathname.substring(0, window.location.pathname.indexOf(sitePath)) + sitePath;
          if (swScope != document.head.getElementsByTagName('base')[0].href) {
            document.head.getElementsByTagName('base')[0].href = swScope;
          }
          window.addEventListener('load', function () {
            navigator.serviceWorker.register('service-worker.js', {
              scope: swScope
            }).then(function (registration) {
              registration.onupdatefound = function () {
                // The updatefound event implies that registration.installing is set; see
                // https://slightlyoff.github.io/ServiceWorker/spec/service_worker/index.html#service-worker-container-updatefound-event
                var installingWorker = registration.installing;
                installingWorker.onstatechange = function () {
                  switch (installingWorker.state) {
                    case 'installed':
                      if (!navigator.serviceWorker.controller) {
                        window.dispatchEvent(new CustomEvent('haxcms-toast-show', {
                          bubbles: true,
                          cancelable: false,
                          detail: {
                            text: 'Pages you view are cached for offline use.',
                            duration: 5000
                          }
                        }));
                      }
                    break;
                    case 'redundant':
                      throw Error('The installing service worker became redundant.');
                    break;
                  }
                };
              };
            }).catch(function (e) {
              console.warn('Service worker registration failed:', e);
            });
            // Check to see if the service worker controlling the page at initial load
            // has become redundant, since this implies there's a new service worker with fresh content.
            if (navigator.serviceWorker.controller) {
              navigator.serviceWorker.controller.onstatechange = function(event) {
                if (event.target.state === 'redundant') {
                  var b = document.createElement('button');
                  b.type = 'button';
                  b.appendChild(document.createTextNode('Reload'));
                  b.addEventListener('click', function(e){ window.location.reload(); });
                  window.dispatchEvent(new CustomEvent('haxcms-toast-show', {
                    bubbles: true,
                    cancelable: false,
                    detail: {
                      text: 'A site update is available. Reload for latest content.',
                      duration: 8000,
                      slot: b,
                      clone: false
                    }
                  }));
                }
              };
            }
          });
        }
      </script>`;
  }
  /**
   * Load content of this page
   * @var JSONOutlineSchemaItem page - a loaded page object
   * @return string HTML / contents of the page object
   */
  async getPageContent(page) {
    if (page.location && page.location != "") {
      // Security (SEC-PATH), PHP parity: read via the containment-checked resolver
      // so a poisoned site.json location cannot read outside the site dir.
      const resolved = this.resolvePageLocationRealPath(page.location);
      if (resolved === false) {
        return "";
      }
      // a location that is not a readable file (a folder in its place, no
      // permission) reads as no content, as it does in the PHP backend,
      // rather than throwing: saveOutline duplicating such a page answers
      // "invalid duplicate content" on both backends
      let raw;
      try {
        raw = fs.readFileSync(resolved, { encoding: "utf8", flag: "r" });
      } catch {
        return "";
      }
      return raw;
    }
  }
  /**
   * Security (SEC-PATH), PHP parity: resolve a page location to its real path and
   * prove it stays inside this site's directory. Returns false for NUL
   * bytes, `..` segments, missing files, or anything (incl. symlinks) that
   * resolves outside the site. Port of PHP
   * HAXCMSSite::resolvePageLocationRealPath.
   */
  resolvePageLocationRealPath(location) {
    if (!this.siteDirectory) {
      return false;
    }
    const resolved = resolveContainedPath(this.siteDirectory, location);
    if (resolved === false || !fs.existsSync(resolved)) {
      return false;
    }
    return resolved;
  }
  /**
   * Validate that a page's location is in a valid space (aka
   * pages/whatever/index.html) and not outside the current site directory.
   */
  validatePageLocation(location) {
    return this.resolvePageLocationRealPath(location) !== false;
  }
  /**
   * Generate per-page alternate formats in the same folder as index.html.
   * This is best-effort and never throws.
   */
  async writePageAlternateFormats(page, htmlContent = "") {
    if (!page || !page.location || page.location == "" || !this.siteDirectory) {
      return false;
    }
    // Security (SEC-PATH), PHP parity: sidecars are written beside the page file,
    // so refuse when the page location itself escapes the site directory.
    if (this.resolvePageLocationRealPath(page.location) === false) {
      return false;
    }
    let content = "";
    if (typeof htmlContent === "string" && htmlContent != "") {
      content = htmlContent;
    } else {
      try {
        content = await this.getPageContent(page);
      } catch {
        content = "";
      }
    }
    if (typeof content !== "string" || content == "") {
      content = "<p></p>";
    }
    // Markdown
    try {
      let markdown = turndownService.turndown(content);
      let markdownLocation = this.getPageAlternateLocation(page.location, "md");
      fs.writeFileSync(
        path.join(this.siteDirectory, markdownLocation),
        markdown,
      );
    } catch {
      // intentionally ignored
    }
    // JSON
    try {
      let jsonPayload = this.getPageAlternatePayload(page, content, "json");
      fs.writeFileSync(
        path.join(this.siteDirectory, jsonPayload.location),
        // canonical pretty JSON (4 spaces), the same file haxcms-php writes
        canonicalFormat.prettyJson(jsonPayload),
      );
    } catch {
      // intentionally ignored
    }
    // YAML
    try {
      let yamlPayload = this.getPageAlternatePayload(page, content, "yaml");
      fs.writeFileSync(
        path.join(this.siteDirectory, yamlPayload.location),
        // canonical YAML, the same file haxcms-php writes
        canonicalFormat.yaml(yamlPayload),
      );
    } catch {
      // intentionally ignored
    }
    // XML
    try {
      let xmlPayload = this.getPageAlternatePayload(page, content, "xml");
      fs.writeFileSync(
        path.join(this.siteDirectory, xmlPayload.location),
        this.getPageAlternateXML(xmlPayload),
      );
    } catch {
      // intentionally ignored
    }
    return true;
  }
  /**
   * Build structured payload with location set for extension.
   */
  getPageAlternatePayload(page, content, extension = "json") {
    let payload = {};
    try {
      payload = JSON.parse(JSON.stringify(page));
    } catch {
      payload = {};
    }
    payload.location = this.getPageAlternateLocation(page.location, extension);
    payload.content = content;
    return payload;
  }
  /**
   * Derive alternate file location from page location.
   */
  getPageAlternateLocation(location = "", extension = "json") {
    if (typeof location !== "string" || location == "") {
      return "";
    }
    let cleanExtension = String(extension).replace(/^\./, "").toLowerCase();
    let normalizedLocation = location.replace(/\\/g, "/");
    if (/\.html?$/i.test(normalizedLocation)) {
      return normalizedLocation.replace(/\.html?$/i, "." + cleanExtension);
    }
    return normalizedLocation + "." + cleanExtension;
  }
  /**
   * Build HTML <link rel="alternate"> tags for available page sidecar formats.
   * The links are always "<site base>/<page slug>.<format>", the address the
   * page route answers the format at, as in PHP getPageAlternateLinkTags. A
   * page shown at the site's root (the home page at "/") still links its
   * slug, never "<site base>.<format>", which is outside the site.
   */
  getPageAlternateLinkTags(page = null, canonicalPath = "") {
    if (
      !page ||
      !page.slug ||
      typeof page.slug !== "string" ||
      page.slug == "" ||
      !this.siteDirectory
    ) {
      return "";
    }
    const slugPath = trimTrailingSlashes(String(page.slug).replace(/^\/+/, ""));
    if (slugPath == "") {
      return "";
    }
    const encodedSlug = slugPath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    let basePath = "/" + slugPath;
    if (typeof canonicalPath === "string" && canonicalPath != "") {
      const routePath = trimTrailingSlashes(canonicalPath);
      if (
        routePath == "/" + encodedSlug ||
        routePath.endsWith("/" + encodedSlug) ||
        routePath == "/" + slugPath ||
        routePath.endsWith("/" + slugPath)
      ) {
        basePath = routePath;
      } else {
        // the page is shown at the site's root: link its slug under it
        basePath = routePath + "/" + encodedSlug;
      }
    }
    const formatMimeMap = {
      html: "text/html",
      md: "text/markdown",
      json: "application/json",
      yaml: "application/yaml",
      xml: "application/xml",
    };
    let tags = "";
    for (let format in formatMimeMap) {
      let variantLocation = this.getPageAlternateLocation(
        page.location,
        format,
      );
      if (!variantLocation) {
        continue;
      }
      let variantPath = resolveContainedPath(
        this.siteDirectory,
        variantLocation,
      );
      if (
        variantPath !== false &&
        fs.pathExistsSync(variantPath) &&
        fs.lstatSync(variantPath).isFile()
      ) {
        tags +=
          '  <link rel="alternate" type="' +
          escapeHTMLAttribute(formatMimeMap[format]) +
          '" href="' +
          escapeHTMLAttribute(basePath + "." + format) +
          '" />' +
          "\n";
      }
    }
    return tags;
  }
  /**
   * The site's language setting, else "en-US": the same rule as
   * HAXCMSSite::getLanguage in haxcms-php.
   */
  getLanguage() {
    if (
      this.manifest &&
      this.manifest.metadata &&
      this.manifest.metadata.site &&
      this.manifest.metadata.site.settings &&
      this.manifest.metadata.site.settings.lang
    ) {
      return String(this.manifest.metadata.site.settings.lang);
    }
    return "en-US";
  }
  /**
   * Generate XML output for per-page structured payload.
   */
  getPageAlternateXML(payload = {}) {
    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<item>';
    for (let key in payload) {
      xml += this.getPageAlternateXMLNode(key, payload[key]);
    }
    xml += "\n</item>\n";
    return xml;
  }
  /**
   * Serialize a payload node to XML recursively.
   */
  getPageAlternateXMLNode(key, value) {
    let tagName = this.getSafeXMLTagName(key);
    if (key == "content") {
      return (
        "\n<" +
        tagName +
        "><![CDATA[" +
        this.getSafeCDATA(value) +
        "]]></" +
        tagName +
        ">"
      );
    }
    if (Array.isArray(value)) {
      let output = "";
      for (let i = 0; i < value.length; i++) {
        output += this.getPageAlternateXMLNode("item", value[i]);
      }
      return "\n<" + tagName + ">" + output + "\n</" + tagName + ">";
    }
    if (value && typeof value === "object") {
      let output = "";
      for (let childKey in value) {
        output += this.getPageAlternateXMLNode(childKey, value[childKey]);
      }
      return "\n<" + tagName + ">" + output + "\n</" + tagName + ">";
    }
    if (value === null || typeof value === "undefined") {
      return "\n<" + tagName + "></" + tagName + ">";
    }
    return (
      "\n<" +
      tagName +
      ">" +
      escapeXMLValue(String(value)) +
      "</" +
      tagName +
      ">"
    );
  }
  /**
   * Ensure XML tags are valid and deterministic.
   */
  getSafeXMLTagName(name = "") {
    let tagName = String(name).replace(/[^a-zA-Z0-9_-]/g, "-");
    if (tagName == "") {
      tagName = "item";
    }
    if (/^[0-9]/.test(tagName)) {
      tagName = "item-" + tagName;
    }
    return tagName;
  }
  /**
   * Prevent CDATA breakouts.
   */
  getSafeCDATA(value = "") {
    return String(value).replace(/\]\]>/g, "]]]]><![CDATA[>");
  }
  /**
   * Generate the stub of a well formed site.json item
   * based on parameters
   */
  itemFromParams(params) {
    // get a new item prototype
    let item = HAXCMS.outlineSchema.newItem();
    let cleanTitle = "";
    // set the title
    // Security (SEC-SANITIZE): titles are plain text, same as addPage /
    // saveOutline / saveNode; a title that is nothing but markup gets the
    // same default as addPage (mirrors PHP HAXCMSSite::itemFromParams)
    const plainTitle = toPlainText(params["node"]["title"])
      .replace(/\n/g, "")
      .trim();
    item.title = isBlankPageTitle(plainTitle) ? DEFAULT_PAGE_TITLE : plainTitle;
    if (
      params["node"]["id"] &&
      params["node"]["id"] != "" &&
      params["node"]["id"] != null
    ) {
      // Security (SEC-PATH), PHP parity: sanitize a client-supplied id before
      // composing the on-disk location. generateMachineName strips '..',
      // slashes and NUL bytes (mirrors PHP HAXCMSSite::itemFromParams), so
      // an id such as `../../othertenant` cannot escape the pages dir when
      // recurseCopy/writeLocation build a path from it. Existing
      // `item-<uuid>` ids pass through unchanged.
      item.id = HAXCMS.generateMachineName(params["node"]["id"]);
    }
    item.location = "pages/" + item.id + "/index.html";
    if (
      params["indent"] &&
      params["indent"] != "" &&
      params["indent"] != null
    ) {
      item.indent = params["indent"];
    }
    if (params["order"] && params["order"] != "" && params["order"] != null) {
      item.order = params["order"];
    }
    // a parent is a page id: a non-blank string. Anything else (an object,
    // a list, a number) is no parent, so it can never be written to
    // site.json; the same rule as haxcms-php (haxtheweb/issues#3394)
    if (
      typeof params["parent"] === "string" &&
      params["parent"].trim() !== ""
    ) {
      item.parent = params["parent"];
    } else {
      item.parent = null;
    }
    if (
      // a string, or it is ignored (an object here was a 500), as in
      // haxcms-php (haxtheweb/issues#3394)
      typeof params["description"] === "string" &&
      params["description"] != ""
    ) {
      item.description = params["description"].replace("\n", "");
    }
    if (
      params["metadata"] &&
      params["metadata"] != "" &&
      params["metadata"] != null
    ) {
      // Security (SEC-SANITIZE), PHP parity: metadata comes
      // straight from the createNode/saveNode request body. Merge it through
      // the same per-field rules addPage() and saveOutline use instead of
      // assigning the request object verbatim (which also aliased the caller's
      // object, so the created/updated stamps below wrote into the request).
      applyPageMetadata(item, params["metadata"], {
        themes: HAXCMS.getThemes(),
      });
    }
    if (
      typeof params["node"]["location"] !== "undefined" &&
      params["node"]["location"] != "" &&
      params["node"]["location"] != null
    ) {
      cleanTitle = HAXCMS.cleanTitle(params["node"]["location"]);
      item.slug = this.getUniqueSlugName(cleanTitle);
    } else {
      cleanTitle = HAXCMS.cleanTitle(item.title);
      item.slug = this.getUniqueSlugName(cleanTitle, item, true);
    }
    // published, locked and hideInMenu are always written for a new page
    applyNewPageFlags(item);
    item.metadata.created = Math.floor(Date.now() / 1000);
    item.metadata.updated = Math.floor(Date.now() / 1000);
    return item;
  }
  /**
   * Absolute path of a file in the local build (build/es6/node_modules),
   * looked up for the site first, then the HAXcms root; null when absent.
   * Read from disk whatever the site's base is: the CDN serves the same
   * release. Mirrors the PHP HAXCMSSite::localBuildFile.
   * @param {String} rel path under build/es6/node_modules
   */
  localBuildFile(rel) {
    const buildRel = path.join("build/es6/node_modules", rel);
    const candidates = [];
    if (this.siteDirectory) {
      candidates.push(path.join(this.siteDirectory, buildRel));
    }
    candidates.push(path.join(HAXCMS_ROOT, buildRel));
    candidates.push(path.join(HAXCMS_ROOT, "src/public", buildRel));
    candidates.push(path.join(__dirname, "../public", buildRel));
    for (const candidatePath of candidates) {
      if (fs.existsSync(candidatePath)) {
        return candidatePath;
      }
    }
    return null;
  }
  /**
   * designSystems.json (the design system bridge registry shipped in
   * @haxtheweb/haxcms-elements/lib) from the local build; {} when the build
   * has none (older builds).
   */
  getDesignSystemsJson() {
    const registryPath = this.localBuildFile(
      "@haxtheweb/haxcms-elements/lib/designSystems.json",
    );
    if (registryPath) {
      try {
        const data = readJsonFileCached(registryPath);
        return data && typeof data === "object" ? data : {};
      } catch {
        return {};
      }
    }
    return {};
  }
  /**
   * Whether this site renders on DDD's own fonts (Roboto), so its pages can
   * preload DDD's Latin Roboto. False when the site picked another design
   * system or its theme is a bridged one (the bridge brings its own fonts),
   * and when the local build has no design system registry to check against
   * or doesn't ship the font (builds before d-d-d vendored its fonts).
   */
  usesDDDFonts() {
    const theme =
      this.manifest && this.manifest.metadata
        ? this.manifest.metadata.theme
        : null;
    if (!theme) {
      return false;
    }
    if (
      typeof theme.designSystem === "string" &&
      theme.designSystem !== "" &&
      theme.designSystem !== "ddd"
    ) {
      return false;
    }
    if (!this.localBuildFile(DDD_FONT_PRELOAD)) {
      return false;
    }
    const systems = this.getDesignSystemsJson();
    const names = Object.keys(systems);
    if (names.length === 0) {
      return false;
    }
    const element = String(theme.element || "");
    return !names.some(
      (name) =>
        systems[name] &&
        typeof systems[name] === "object" &&
        systems[name].theme === element,
    );
  }
  /**
   * Return accurate, rendered site metadata
   * @var JSONOutlineSchemaItem page - a loaded page object, most likely whats active
   * @return string an html chunk of tags for the head section
   * @todo move this to a render function / section / engine
   */
  async getSiteMetadata(
    page = null,
    domain = null,
    cdn = "",
    canonicalPath = "",
    mode = "dynamic",
  ) {
    const escapeHtml = (value) => escapeHTMLAttribute(value);
    const sanitizeUrl = (value) => sanitizeURLValue(value, "");
    if (page == null) {
      page = new JSONOutlineSchemaItem();
    }
    // The address the page is published at, when the caller knows it (a
    // static build told where the site will live). With none given the
    // site's own Domain setting is the only address used: nothing is read
    // from the request, whose Host is whatever the caller sent
    // (haxtheweb/issues#3593 T4). Same in haxcms-php.
    if (domain == null) {
      domain = "";
    }
    // support preconnecting CDNs, sets us up for dynamic CDN switching too
    let preconnect = "";
    let base = "./";
    if (cdn == "" && HAXCMS.cdn != "./") {
      preconnect = `<link rel="preconnect" crossorigin href="${escapeHtml(sanitizeUrl(HAXCMS.cdn))}" />`;
      cdn = HAXCMS.cdn;
    }
    if (cdn != "") {
      // preconnect for faster DNS lookup
      preconnect = `<link rel="preconnect" crossorigin href="${escapeHtml(sanitizeUrl(cdn))}" />`;
      // preload rewrite correctly
      base = sanitizeUrl(cdn);
    }
    let title = page.title;
    let siteTitle = this.manifest.title + " | " + page.title;
    let description = page.description;
    let hexCode = HAXCMS.HAXCMS_FALLBACK_HEX;
    let robots;
    let canonical;
    if (description == "") {
      description = this.manifest.description;
    }
    if (title == "" || title == "New item") {
      title = this.manifest.title;
      siteTitle = this.manifest.title;
    }
    // a page named the same as its site (usually the homepage) gets the
    // site title once, never "Site | Site"; kept the same in haxcms-php
    else if (
      String(page.title).trim() === String(this.manifest.title || "").trim()
    ) {
      siteTitle = this.manifest.title;
    }
    if (
      this.manifest.metadata.theme &&
      this.manifest.metadata.theme.variables &&
      this.manifest.metadata.theme.variables.hexCode
    ) {
      hexCode = this.manifest.metadata.theme.variables.hexCode;
    }
    // if we have a privacy flag, then tell robots not to index this were it to be found
    // which in HAXiam this isn't possible
    if (
      this.manifest.metadata.site.settings &&
      this.manifest.metadata.site.settings.private
    ) {
      robots = '<meta name="robots" content="none" />';
    } else {
      robots = '<meta name="robots" content="index, follow" />';
    }
    // an owner who keeps all rights asks AI crawlers to stay out: the
    // noai directives and the W3C TDM reservation (text and data mining)
    if (isAllRightsReserved(this.manifest.license)) {
      robots =
        robots.replace(
          'content="index, follow"',
          'content="index, follow, noai, noimageai"',
        ) + '\n  <meta name="tdm-reservation" content="1" />';
    }
    // canonical flag, if set we use domain and canonicalPath context
    let canonicalBase = sanitizeUrl(domain);
    if (
      this.manifest.metadata.site.domain &&
      this.manifest.metadata.site.domain != ""
    ) {
      canonicalBase = sanitizeUrl(this.manifest.metadata.site.domain);
    }
    let canonicalUrl = canonicalBase;
    // on unless the site turned it off: sites made before createSite stored
    // the flag have none, and a page without a canonical splits its ranking
    // across every URL that reaches it (?query, trailing slash, aliases)
    const siteSettings = this.manifest.metadata.site.settings || {};
    if (
      siteSettings.canonical === undefined ||
      siteSettings.canonical === null ||
      siteSettings.canonical
    ) {
      if (
        this.manifest.metadata.site.domain &&
        this.manifest.metadata.site.domain != ""
      ) {
        // the Domain is the site's whole address, folder included, so a page
        // is below it (haxtheweb/issues#3596). canonicalPath is used when it is
        // a place on that Domain (a static build names its own); where the
        // page is on this install is not one. Same in haxcms-php
        const own = trimTrailingSlashes(
          String(this.manifest.metadata.site.domain),
        );
        const [, origin, folder] = own.match(/^(https?:\/\/[^/]+)(.*)$/i) || [
          "",
          own,
          "",
        ];
        const given = String(canonicalPath || "");
        canonicalUrl = sanitizeUrl(
          given.startsWith(folder + "/") &&
            !given.startsWith(this.getDefaultSiteBasePath())
            ? origin + given
            : own + "/" + String(page.slug || "").replace(/^\/+/, ""),
        );
      } else if (canonicalPath && canonicalPath != "") {
        canonicalUrl = sanitizeUrl(
          trimTrailingSlashes(String(canonicalBase)) +
            "/" +
            String(canonicalPath).replace(/^\/+/, ""),
        );
      }
      // only an absolute address: an empty or relative one resolves against
      // the page's <base>, so every page would name the home page as its
      // canonical (haxtheweb/issues#3559). Same in haxcms-php
      canonical = /^https?:\/\//i.test(canonicalUrl)
        ? '  <link rel="canonical" href="' +
          escapeHtml(canonicalUrl) +
          '" />' +
          "\n"
        : "";
    } else {
      canonical = "";
    }
    let prevResource = "";
    let nextResource = "";
    // The page before and the page after, the way a reader meets them: the
    // outline's reading order, counting only pages a visitor can open. The
    // order pages are stored in is not that order (haxtheweb/issues#3593).
    // Same in haxcms-php.
    // lazy require: siteRouteUtils requires this module
    const { isItemPublished } = require("../siteRoutes/v1/siteRouteUtils.js");
    const readingPages = JSONOutlineSchema.readingOrder(
      this.manifest.items,
    ).filter((item) => isItemPublished(item));
    const readingIndex = page.id
      ? readingPages.findIndex((item) => String(item.id) === String(page.id))
      : -1;
    if (readingIndex !== -1) {
      const before = readingPages[readingIndex - 1];
      const after = readingPages[readingIndex + 1];
      if (before && before.slug) {
        prevResource =
          '  <link rel="prev" href="' +
          escapeHtml(String(before.slug)) +
          '" />' +
          "\n";
      }
      if (after && after.slug) {
        nextResource =
          '  <link rel="next" href="' +
          escapeHtml(String(after.slug)) +
          '" />' +
          "\n";
      }
    }
    const alternateLinks = this.getPageAlternateLinkTags(page, canonicalPath);
    canonical += alternateLinks;
    const safeSiteTitle = escapeHtml(siteTitle);
    const safeTitle = escapeHtml(title);
    const safeDescription = escapeHtml(description);
    // the site's keywords (siteDiscovery.js): its main subjects, for search
    // engines and agents reading the head
    const siteKeywords = siteDiscovery.siteKeywords(this.manifest);
    const keywordsMeta =
      siteKeywords.length > 0
        ? '\n  <meta name="keywords" content="' +
          escapeHtml(siteKeywords.join(", ")) +
          '" />'
        : "";
    const safeManifestTitle = escapeHtml(this.manifest.title);
    // the same rule as the canonical above: an absolute address or no tag
    const pageUrl = sanitizeUrl(canonicalUrl || domain);
    const ogUrl = /^https?:\/\//i.test(pageUrl)
      ? `  <meta name="og:url" property="og:url" content="${escapeHtml(pageUrl)}" />\n`
      : "";
    // social cards need an absolute image URL; relative paths resolve
    // against the site domain when one is set
    let socialImageUrl = sanitizeUrl(
      await this.getSocialShareImageWithFallback(page),
    );
    if (
      socialImageUrl &&
      !/^https?:\/\//i.test(socialImageUrl) &&
      /^https?:\/\//i.test(String(canonicalBase || ""))
    ) {
      socialImageUrl =
        trimTrailingSlashes(String(canonicalBase)) +
        "/" +
        socialImageUrl.replace(/^\/+/, "");
    }
    const safeSocialShareImage = escapeHtml(socialImageUrl);
    const safeHexCode = escapeHtml(hexCode);
    // the front page describes the site; every other page is an article
    const ogType =
      // the front page is the first page a visitor can open, in reading order
      !page.id ||
      (readingPages.length > 0 &&
        String(readingPages[0].id) === String(page.id))
        ? "website"
        : "article";
    const joinUrl = (baseValue = "", segmentValue = "") => {
      const normalizedBase = String(baseValue || "");
      const normalizedSegment = String(segmentValue || "");
      if (normalizedSegment == "") {
        return normalizedBase;
      }
      if (/^https?:\/\//i.test(normalizedSegment)) {
        return normalizedSegment;
      }
      if (normalizedBase == "") {
        return normalizedSegment;
      }
      return (
        trimTrailingSlashes(normalizedBase) +
        "/" +
        normalizedSegment.replace(/^\/+/, "")
      );
    };
    let inLanguage = "en-US";
    if (
      this.manifest &&
      this.manifest.metadata &&
      this.manifest.metadata.site &&
      this.manifest.metadata.site.settings &&
      this.manifest.metadata.site.settings.lang &&
      String(this.manifest.metadata.site.settings.lang).trim() != ""
    ) {
      inLanguage = String(this.manifest.metadata.site.settings.lang).trim();
    }
    let pageUrlForStructuredData = sanitizeUrl(canonicalUrl || domain);
    let siteUrlForStructuredData = sanitizeUrl(canonicalBase || domain);
    if (siteUrlForStructuredData == "") {
      siteUrlForStructuredData = pageUrlForStructuredData;
    }
    if (pageUrlForStructuredData == "") {
      pageUrlForStructuredData = siteUrlForStructuredData;
    }
    const toAbsoluteStructuredDataUrl = (value = "") => {
      const sanitizedValue = sanitizeUrl(value);
      if (sanitizedValue == "") {
        return "";
      }
      if (/^https?:\/\//i.test(sanitizedValue)) {
        return sanitizedValue;
      }
      if (siteUrlForStructuredData != "") {
        return sanitizeUrl(joinUrl(siteUrlForStructuredData, sanitizedValue));
      }
      return sanitizedValue;
    };
    let socialShareImageForStructuredData = toAbsoluteStructuredDataUrl(
      await this.getSocialShareImageWithFallback(page),
    );
    let siteLogoForStructuredData = toAbsoluteStructuredDataUrl(
      await this.getLogoSize("512", "512"),
    );
    let pageUpdatedISO = "";
    let pageCreatedISO = "";
    if (
      page &&
      page.metadata &&
      typeof page.metadata.updated !== "undefined" &&
      page.metadata.updated !== null &&
      page.metadata.updated !== ""
    ) {
      let updatedTimestamp = parseInt(page.metadata.updated, 10);
      if (!isNaN(updatedTimestamp) && updatedTimestamp > 0) {
        pageUpdatedISO = new Date(updatedTimestamp * 1000).toISOString();
      }
    }
    if (
      page &&
      page.metadata &&
      typeof page.metadata.created !== "undefined" &&
      page.metadata.created !== null &&
      page.metadata.created !== ""
    ) {
      let createdTimestamp = parseInt(page.metadata.created, 10);
      if (!isNaN(createdTimestamp) && createdTimestamp > 0) {
        pageCreatedISO = new Date(createdTimestamp * 1000).toISOString();
      }
    }
    const manifestAuthor =
      this.manifest && this.manifest.metadata && this.manifest.metadata.author
        ? this.manifest.metadata.author
        : {};
    let authorName = "";
    if (manifestAuthor && manifestAuthor.name) {
      authorName = String(manifestAuthor.name).trim();
    } else if (
      this.manifest &&
      typeof this.manifest.author === "string" &&
      String(this.manifest.author).trim() != ""
    ) {
      authorName = String(this.manifest.author).trim();
    } else if (
      this.manifest &&
      this.manifest.author &&
      this.manifest.author.name
    ) {
      authorName = String(this.manifest.author.name).trim();
    }
    // author email is deliberately not published in structured data;
    // it only feeds address harvesters
    let authorSocialLink = "";
    if (manifestAuthor && manifestAuthor.socialLink) {
      authorSocialLink = sanitizeUrl(String(manifestAuthor.socialLink).trim());
    } else if (
      this.manifest &&
      this.manifest.author &&
      this.manifest.author.socialLink
    ) {
      authorSocialLink = sanitizeUrl(
        String(this.manifest.author.socialLink).trim(),
      );
    }
    let authorSocialLink2 = "";
    if (manifestAuthor && manifestAuthor.socialLink2) {
      authorSocialLink2 = sanitizeUrl(
        String(manifestAuthor.socialLink2).trim(),
      );
    } else if (
      this.manifest &&
      this.manifest.author &&
      this.manifest.author.socialLink2
    ) {
      authorSocialLink2 = sanitizeUrl(
        String(this.manifest.author.socialLink2).trim(),
      );
    }
    let authorImageForStructuredData = "";
    if (manifestAuthor && manifestAuthor.image) {
      authorImageForStructuredData = toAbsoluteStructuredDataUrl(
        manifestAuthor.image,
      );
    } else if (
      this.manifest &&
      this.manifest.author &&
      this.manifest.author.image
    ) {
      authorImageForStructuredData = toAbsoluteStructuredDataUrl(
        this.manifest.author.image,
      );
    }
    let breadcrumbTrail = [];
    if (page && page.id && this.manifest && this.manifest.items) {
      let itemBuilder = page;
      if (typeof itemBuilder.title === "undefined" || itemBuilder.title == "") {
        let activeItemIndex = this.manifest.getItemKeyById(page.id);
        if (activeItemIndex !== false && this.manifest.items[activeItemIndex]) {
          itemBuilder = this.manifest.items[activeItemIndex];
        }
      }
      let safetyCounter = 0;
      while (itemBuilder && safetyCounter < 200) {
        breadcrumbTrail.unshift(itemBuilder);
        if (itemBuilder.parent == null) {
          break;
        }
        itemBuilder = this.manifest.items.find(
          (i) => i.id == itemBuilder.parent,
        );
        safetyCounter++;
      }
    } else if (page && (page.title || page.slug)) {
      breadcrumbTrail = [page];
    }
    let breadcrumbListElements = [];
    let breadcrumbPosition = 1;
    if (siteUrlForStructuredData != "") {
      breadcrumbListElements.push({
        "@type": "ListItem",
        position: breadcrumbPosition,
        name:
          this.manifest && this.manifest.title
            ? String(this.manifest.title)
            : "Home",
        item: siteUrlForStructuredData,
      });
      breadcrumbPosition++;
    }
    for (let index = 0; index < breadcrumbTrail.length; index++) {
      let breadcrumbItem = breadcrumbTrail[index];
      if (!breadcrumbItem) {
        continue;
      }
      let breadcrumbName = "";
      if (breadcrumbItem.title && String(breadcrumbItem.title).trim() != "") {
        breadcrumbName = String(breadcrumbItem.title).trim();
      } else if (
        breadcrumbItem.slug &&
        String(breadcrumbItem.slug).trim() != ""
      ) {
        breadcrumbName = String(breadcrumbItem.slug).trim();
      } else {
        breadcrumbName = safeTitle;
      }
      let breadcrumbUrl = "";
      if (breadcrumbItem.slug && String(breadcrumbItem.slug).trim() != "") {
        breadcrumbUrl = toAbsoluteStructuredDataUrl(breadcrumbItem.slug);
      }
      if (breadcrumbUrl == "" && index === breadcrumbTrail.length - 1) {
        breadcrumbUrl = pageUrlForStructuredData;
      }
      if (breadcrumbUrl == "") {
        breadcrumbUrl = siteUrlForStructuredData;
      }
      if (
        breadcrumbPosition === 2 &&
        siteUrlForStructuredData != "" &&
        breadcrumbUrl == siteUrlForStructuredData
      ) {
        continue;
      }
      if (breadcrumbUrl == "") {
        continue;
      }
      breadcrumbListElements.push({
        "@type": "ListItem",
        position: breadcrumbPosition,
        name: breadcrumbName,
        item: breadcrumbUrl,
      });
      breadcrumbPosition++;
    }
    // Phase 1: graph-driven shell modulepreload + per-tag content preload
    // (parity with PHP backend). Reads wc-registry-graph.json (emitted by
    // the ubiquity gulp task) to emit a capped (<=12, depth<=2) shell+theme
    // modulepreload set, then scans page content for custom-element tags
    // and emits per-tag preloads deduped against the shell set. Falls back
    // to the fixed shell list when the graph artifact is absent.
    let themePath = "";
    if (
      this.manifest &&
      this.manifest.metadata &&
      this.manifest.metadata.theme &&
      this.manifest.metadata.theme.path
    ) {
      themePath = String(this.manifest.metadata.theme.path);
    }
    const shellPaths = HAXCMS.buildShellModulepreloadPaths(
      this,
      base,
      themePath,
    );
    let shellModulepreload = "";
    const shellSet = {};
    for (const sp of shellPaths) {
      const sps = String(sp);
      shellSet[sps] = true;
      shellModulepreload +=
        '  <link rel="modulepreload" href="' +
        base +
        "build/es6/node_modules/" +
        sps +
        '" crossorigin="anonymous" />\n';
    }
    shellModulepreload = shellModulepreload.replace(/\n$/, "");
    // per-tag content preload (entry only), deduped against the shell set.
    // mirrors the PHP getSiteMetadata content scan so both backends match.
    let contentPreload = "";
    const contentSeen = {};
    const preloadTags = {};
    try {
      const pageContent = await this.getPageContent(page);
      if (pageContent && typeof pageContent === "string") {
        // only bare closing custom-element tags (</my-el>) can resolve in the
        // registry (mirrors PHP); scanned with a linear regex (ReDoS safe)
        for (const tag of closingCustomElementNames(pageContent)) {
          preloadTags[tag] = tag;
        }
      }
    } catch {
      // intentionally ignored
    }
    for (const tag in preloadTags) {
      const tagPath = HAXCMS.getContentTagPath(this, base, tag);
      if (tagPath === false) {
        continue;
      }
      const tagPathStr = String(tagPath);
      if (shellSet[tagPathStr] || contentSeen[tagPathStr]) {
        continue;
      }
      contentSeen[tagPathStr] = true;
      // modulepreload only: a preload as=script for the same URL is a
      // separate classic-script request the module loader never reuses
      contentPreload +=
        '\n  <link rel="modulepreload" href="' +
        base +
        "build/es6/node_modules/" +
        tagPathStr +
        '" crossorigin="anonymous" />';
    }
    let themePreload = "";
    if (themePath) {
      if (themePath.charAt(0) === "@") {
        // registry theme: its modulepreload is already in the shell set
        // above; a preload as=script would be a second, unused request
        themePreload = "";
      } else {
        // custom theme: site-relative path (e.g. ./custom/build/custom.es6.js)
        // loaded directly by build-haxcms.js. Emit the hrefs verbatim so they
        // match the real module request instead of 404ing behind the registry
        // prefix. Escaped like every other URL emitted in this block.
        const safeCustomThemePath = escapeHtml(themePath);
        themePreload =
          '  <link rel="modulepreload" href="' +
          safeCustomThemePath +
          '" crossorigin="anonymous" />';
      }
    }
    // haxcms-site-builder fetches the active page's HTML right after
    // site.json; preload it so that request is not queued behind the boot
    // JavaScript. Site-relative (never the CDN base) to match the builder.
    let pageDataPreload = "";
    const pageLocation = getPreloadablePageLocation(page);
    // where the page's content is as the plugins leave it, when one that is on changes content (haxcms-plugins
    // spec/07 8.3): the server's route, or the file a static copy says it writes (staticPages.js)
    const {
      changesContent,
      PAGE_CONTENT_ADDRESS,
      PAGE_CONTENT_META,
    } = require("./plugins/pluginRender.js");
    const contentAddress =
      mode === "dynamic"
        ? (await changesContent(this))
          ? PAGE_CONTENT_ADDRESS
          : ""
        : this.staticPageContentAddress || "";
    const contentMeta =
      contentAddress !== ""
        ? `\n  <meta name="${PAGE_CONTENT_META}" content="${contentAddress}">`
        : "";
    if (pageLocation !== "") {
      pageDataPreload =
        '\n  <link rel="preload" href="./' +
        escapeHtml(
          contentAddress !== ""
            ? contentAddress.replace("{id}", () => encodeURIComponent(page.id))
            : pageLocation,
        ) +
        '" as="fetch" crossorigin="anonymous" fetchpriority="high" />';
    }
    // DDD sets body text in Roboto, which @haxtheweb/d-d-d ships under
    // lib/fonts; preload its Latin face so text doesn't wait on the boot
    // JavaScript to discover it. Fonts are always fetched in CORS mode, so
    // crossorigin is required for the preload to be reused.
    let fontPreload = "";
    if (this.usesDDDFonts()) {
      fontPreload =
        '\n  <link rel="preload" href="' +
        base +
        "build/es6/node_modules/" +
        DDD_FONT_PRELOAD +
        '" as="font" type="font/woff2" crossorigin="anonymous" />';
    }
    // the site's plugin element registry, merged by wc-autoload after the built-in one (haxcms-plugins spec/07
    // 8.3); only when it lists something and the page is served, since a static copy has no API to answer it
    let pluginRegistry = "";
    if (mode === "dynamic") {
      const {
        frontEndFor,
        publicTools,
      } = require("./plugins/pluginFrontEnd.js");
      const fe = await frontEndFor(HAXCMS, undefined, this);
      if (fe && fe.registry && Object.keys(fe.registry).length) {
        pluginRegistry =
          '\n  <meta name="hax-plugin-registry" content="x/api/v1/plugins/elements.json">';
      }
      // the plugins' WebMCP tools for anyone (spec/07 7.3), registered next to core's
      if (publicTools(fe, this).length) {
        pluginRegistry +=
          '\n  <meta name="hax-plugin-webmcp" content="x/api/v1/plugins/webmcp.json">';
      }
      // what the plugins' blocks track (spec/07 8.3), so they count toward learner progress
      if (Object.keys((fe && fe.xapi) || {}).length) {
        pluginRegistry +=
          '\n  <meta name="hax-plugin-xapi" content="x/api/v1/plugins/xapi.json">';
      }
    }
    let metadata = `<meta charset="utf-8" />
  ${preconnect}
  <link rel="preload" href="${base}build.js" as="script" />
  <link rel="preload" href="${base}build-haxcms.js" as="script" />
  <link rel="preload" href="${base}wc-registry.json" as="fetch" crossorigin="anonymous" fetchpriority="high" />${pluginRegistry}${contentMeta}
${shellModulepreload}
${themePreload}${contentPreload}${pageDataPreload}
${bootImportsMarkup(base, themePath)}
${viewTransitionsMarkup()}
  <link rel="preload" href="${base}build/es6/node_modules/@haxtheweb/haxcms-elements/lib/base.css" as="style" />${fontPreload}
  <link rel="llms" href="llms.txt" title="LLM Content Map" />
  <link rel="alternate" type="text/markdown" href="llms.txt" title="Markdown Summary" />
  <link rel="alternate" type="text/markdown" href="llms-full.txt" title="Full Site as Markdown" />
  <link rel="https://agentskills.io/rels/skills-index" type="application/json" href=".well-known/agent-skills/index.json" title="Agent Skills Discovery Index" />
  <meta name="generator" content="HAXcms">
  ${canonical}${prevResource}${nextResource}
  <link rel="manifest" href="manifest.json" />
  <meta name="viewport" content="width=device-width, minimum-scale=1, initial-scale=1, user-scalable=yes">
  <title>${safeSiteTitle}</title>
  <link rel="icon" href="${escapeHtml(sanitizeUrl(await this.getLogoSize("16", "16")))}">
  <meta name="theme-color" content="${safeHexCode}">
  ${robots}
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="application-name" content="${safeTitle}">

  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <meta name="apple-mobile-web-app-title" content="${safeTitle}">

  <link rel="apple-touch-icon" sizes="48x48" href="${escapeHtml(sanitizeUrl(await this.getLogoSize("48", "48")))}">
  <link rel="apple-touch-icon" sizes="72x72" href="${escapeHtml(sanitizeUrl(await this.getLogoSize("72", "72")))}">
  <link rel="apple-touch-icon" sizes="96x96" href="${escapeHtml(sanitizeUrl(await this.getLogoSize("96", "96")))}">
  <link rel="apple-touch-icon" sizes="144x144" href="${escapeHtml(sanitizeUrl(await this.getLogoSize("144", "144")))}">
  <link rel="apple-touch-icon" sizes="192x192" href="${escapeHtml(sanitizeUrl(await this.getLogoSize("192", "192")))}">

  <meta name="msapplication-TileImage" content="${escapeHtml(sanitizeUrl(await this.getLogoSize("144", "144")))}">
  <meta name="msapplication-TileColor" content="${safeHexCode}">
  <meta name="msapplication-tap-highlight" content="no">
        
  <meta name="description" content="${safeDescription}" />${keywordsMeta}
  <meta name="og:site_name" property="og:site_name" content="${safeManifestTitle}" />
  <meta name="og:title" property="og:title" content="${safeTitle}" />
  <meta name="og:type" property="og:type" content="${ogType}" />
${ogUrl}  <meta name="og:description" property="og:description" content="${safeDescription}" />
${
  safeSocialShareImage
    ? `  <meta name="og:image" property="og:image" content="${safeSocialShareImage}" />
`
    : ""
}  <meta name="twitter:card" property="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" property="twitter:title" content="${safeTitle}" />
  <meta name="twitter:description" property="twitter:description" content="${safeDescription}" />
${safeSocialShareImage ? `  <meta name="twitter:image" property="twitter:image" content="${safeSocialShareImage}" />` : ""}`;
    metadata = removeBackslashesBeforeQuote(metadata);
    let structuredDataBaseUrl =
      siteUrlForStructuredData || pageUrlForStructuredData;
    let siteStructuredDataId =
      String(siteUrlForStructuredData).replace(/\/$/, "") + "#website";
    let pageStructuredDataId =
      String(pageUrlForStructuredData).replace(/\/$/, "") + "#webpage";
    let breadcrumbStructuredDataId =
      String(pageUrlForStructuredData).replace(/\/$/, "") + "#breadcrumb";
    let authorStructuredDataId =
      String(structuredDataBaseUrl).replace(/\/$/, "") + "#author";
    let publisherStructuredDataId =
      String(structuredDataBaseUrl).replace(/\/$/, "") + "#publisher";
    let licenseUrlForStructuredData = "";
    const licenseLookup = this.getLicenseData("all");
    if (
      typeof this.manifest.license === "string" &&
      licenseLookup[this.manifest.license] &&
      licenseLookup[this.manifest.license].link
    ) {
      licenseUrlForStructuredData = sanitizeUrl(
        licenseLookup[this.manifest.license].link,
      );
    }
    let jsonLdGraph = [];
    let authorNode = null;
    let publisherNode = null;
    if (
      authorName != "" ||
      authorSocialLink != "" ||
      authorSocialLink2 != "" ||
      authorImageForStructuredData != ""
    ) {
      authorNode = {
        "@type": "Person",
        "@id": authorStructuredDataId,
      };
      if (authorName != "") {
        authorNode.name = authorName;
      }
      // both social links the SEO form collects; https only
      const authorSameAs = normalizeSameAsList([
        authorSocialLink,
        authorSocialLink2,
      ]);
      if (authorSameAs.length > 0) {
        authorNode.sameAs = authorSameAs;
      }
      if (authorImageForStructuredData != "") {
        authorNode.image = {
          "@type": "ImageObject",
          url: authorImageForStructuredData,
        };
      }
      jsonLdGraph.push(authorNode);
    }
    if (siteUrlForStructuredData != "") {
      publisherNode = {
        "@type": "Organization",
        "@id": publisherStructuredDataId,
        url: siteUrlForStructuredData,
        name:
          this.manifest && this.manifest.title
            ? String(this.manifest.title)
            : title,
      };
      if (siteLogoForStructuredData != "") {
        publisherNode.logo = {
          "@type": "ImageObject",
          url: siteLogoForStructuredData,
        };
      }
      // the site's profiles elsewhere (metadata.site.sameAs)
      const siteSameAs = normalizeSameAsList(
        this.manifest && this.manifest.metadata && this.manifest.metadata.site
          ? this.manifest.metadata.site.sameAs
          : null,
      );
      if (siteSameAs.length > 0) {
        publisherNode.sameAs = siteSameAs;
      }
      // what the site is about (metadata.site.keywords)
      const knowsAbout = siteDiscovery.siteKeywords(this.manifest);
      if (knowsAbout.length > 0) {
        publisherNode.knowsAbout = knowsAbout;
      }
      // what the site is, in its own words
      const siteDescription =
        this.manifest && this.manifest.description
          ? String(this.manifest.description).trim()
          : "";
      if (siteDescription != "") {
        publisherNode.description = siteDescription;
      }
      // how to reach the site: its published Contact page (slug "contact"),
      // never the author's email
      const contactUrl = this.getContactPageUrlForStructuredData(
        toAbsoluteStructuredDataUrl,
      );
      if (contactUrl != "") {
        publisherNode.contactPoint = {
          "@type": "ContactPoint",
          contactType: "customer support",
          url: contactUrl,
        };
      }
      if (authorNode && authorNode["@id"]) {
        publisherNode.founder = {
          "@id": authorNode["@id"],
        };
      }
      jsonLdGraph.push(publisherNode);
    }
    if (siteUrlForStructuredData != "") {
      let webSiteNode = {
        "@type": "WebSite",
        "@id": siteStructuredDataId,
        url: siteUrlForStructuredData,
        name:
          this.manifest && this.manifest.title
            ? String(this.manifest.title)
            : title,
        inLanguage: inLanguage,
      };
      const webSiteKeywords = siteDiscovery.siteKeywords(this.manifest);
      if (webSiteKeywords.length > 0) {
        webSiteNode.keywords = webSiteKeywords.join(", ");
      }
      let searchTargetUrl = sanitizeUrl(
        joinUrl(siteUrlForStructuredData, "x/displays/search") +
          "?search={search_term_string}",
      );
      if (searchTargetUrl != "") {
        webSiteNode.potentialAction = {
          "@type": "SearchAction",
          target: {
            "@type": "EntryPoint",
            urlTemplate: searchTargetUrl,
          },
          "query-input": "required name=search_term_string",
        };
      }
      if (publisherNode && publisherNode["@id"]) {
        webSiteNode.publisher = {
          "@id": publisherNode["@id"],
        };
      }
      if (authorNode && authorNode["@id"]) {
        webSiteNode.author = {
          "@id": authorNode["@id"],
        };
      }
      if (licenseUrlForStructuredData != "") {
        webSiteNode.license = licenseUrlForStructuredData;
      }
      if (siteLogoForStructuredData != "") {
        webSiteNode.image = {
          "@type": "ImageObject",
          url: siteLogoForStructuredData,
        };
      }
      // a public HAX site costs nothing to read: say so plainly, as
      // schema.org's free-access flag and a zero-price Offer agents can read
      // (a private site, behind a login, says nothing about access)
      if (
        !(
          this.manifest.metadata.site.settings &&
          this.manifest.metadata.site.settings.private
        )
      ) {
        webSiteNode.isAccessibleForFree = true;
        webSiteNode.offers = {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
          availability: "https://schema.org/InStock",
          url: siteUrlForStructuredData,
          description: "Free to read; no account or payment needed.",
        };
      }
      jsonLdGraph.push(webSiteNode);
    }
    if (breadcrumbListElements.length > 0 && pageUrlForStructuredData != "") {
      jsonLdGraph.push({
        "@type": "BreadcrumbList",
        "@id": breadcrumbStructuredDataId,
        itemListElement: breadcrumbListElements,
      });
    }
    if (pageUrlForStructuredData != "") {
      let webPageNode = {
        "@type": "WebPage",
        "@id": pageStructuredDataId,
        url: pageUrlForStructuredData,
        name: title,
        description: description,
        inLanguage: inLanguage,
      };
      if (siteUrlForStructuredData != "") {
        webPageNode.isPartOf = {
          "@id": siteStructuredDataId,
        };
      }
      if (socialShareImageForStructuredData != "") {
        webPageNode.primaryImageOfPage = {
          "@type": "ImageObject",
          url: socialShareImageForStructuredData,
        };
        webPageNode.image = socialShareImageForStructuredData;
      }
      if (pageCreatedISO != "") {
        webPageNode.datePublished = pageCreatedISO;
      }
      if (pageUpdatedISO != "") {
        webPageNode.dateModified = pageUpdatedISO;
      }
      if (authorNode && authorNode["@id"]) {
        webPageNode.author = {
          "@id": authorNode["@id"],
        };
      }
      if (publisherNode && publisherNode["@id"]) {
        webPageNode.publisher = {
          "@id": publisherNode["@id"],
        };
      }
      if (breadcrumbListElements.length > 0) {
        webPageNode.breadcrumb = {
          "@id": breadcrumbStructuredDataId,
        };
      }
      if (licenseUrlForStructuredData != "") {
        webPageNode.license = licenseUrlForStructuredData;
      }
      if (page && page.id) {
        webPageNode.identifier = String(page.id);
      }
      jsonLdGraph.push(webPageNode);
    }
    // describe.before (spec/06): plugins say what the site sells (a Service
    // or Product with its own Offer) or how it can be read (a paywall changes
    // the free-access flag and Offer). Core keeps their graph only while it is
    // a list of typed nodes, and writes it escaped below either way
    const pluginSystem = require("./plugins/pluginSystem.js");
    const describeSubject = {
      siteId: this.manifest && this.manifest.id ? this.manifest.id : null,
      page: page && page.id ? { id: page.id, slug: page.slug || null } : null,
      mode: mode,
      private: !!(
        this.manifest.metadata.site.settings &&
        this.manifest.metadata.site.settings.private
      ),
      graph: jsonLdGraph,
    };
    const described = await pluginSystem.alter(
      this,
      "describe.before",
      describeSubject,
    );
    if (described !== describeSubject) {
      if (isDescribedGraph(described && described.graph)) {
        jsonLdGraph = described.graph;
      } else {
        await pluginSystem.log(
          this,
          "warn",
          "describe.before: a hook returned a graph that is not a list of typed nodes; core's graph is used",
        );
      }
    }
    await pluginSystem.event(this, "describe.after", {
      ...describeSubject,
      graph: jsonLdGraph,
    });
    if (jsonLdGraph.length > 0) {
      let jsonLdMetadata = {
        "@context": "https://schema.org",
        "@graph": jsonLdGraph,
      };
      let jsonLdString = JSON.stringify(jsonLdMetadata).replace(
        /</g,
        "\\u003c",
      );
      metadata +=
        '\n  <script type="application/ld+json">' + jsonLdString + "</script>";
    }
    // mix in license metadata if we have it
    let licenseData = this.getLicenseData("all");
    if (this.manifest.license && licenseData[this.manifest.license]) {
      // rel="license" belongs on <link>, not <meta>
      metadata +=
        "\n" +
        '  <link rel="license" href="' +
        escapeHtml(sanitizeUrl(licenseData[this.manifest.license]["link"])) +
        '" title="' +
        escapeHtml(licenseData[this.manifest.license]["name"]) +
        '" />' +
        "\n";
    }
    // add in X link if they provided one
    if (
      this.manifest.metadata.author.socialLink &&
      (this.manifest.metadata.author.socialLink.indexOf(
        "https://twitter.com/",
      ) === 0 ||
        this.manifest.metadata.author.socialLink.indexOf("https://x.com/") ===
          0)
    ) {
      metadata +=
        "\n" +
        '  <meta name="twitter:creator" content="' +
        escapeHtml(
          this.manifest.metadata.author.socialLink
            .replace("https://twitter.com/", "@")
            .replace("https://x.com/", "@"),
        ) +
        '" />';
    }
    return metadata;
  }
  /**
   * Load a node based on a path
   * @var path the path to try loading based on or search for the active from address
   * @return new JSONOutlineSchemaItem() a blank JOS item
   */
  /**
   * The absolute URL of the site's Contact page for structured data: the
   * published page whose slug is "contact", or "" when there is none.
   * toAbsolute turns a site-relative slug into an absolute URL.
   */
  getContactPageUrlForStructuredData(toAbsolute) {
    const { isItemPublished } = require("../siteRoutes/v1/siteRouteUtils.js");
    const items =
      this.manifest && Array.isArray(this.manifest.items)
        ? this.manifest.items
        : [];
    for (const item of items) {
      if (
        item &&
        typeof item.slug === "string" &&
        item.slug.replace(/^\/+|\/+$/g, "").toLowerCase() === "contact" &&
        isItemPublished(item)
      ) {
        return toAbsolute(item.slug.replace(/^\/+|\/+$/g, ""));
      }
    }
    return "";
  }

  loadNodeByLocation(path = null) {
    // load from the active address if we have one
    if (path == null) {
      path = path
        .resolve(__dirname)
        .replace("/" + HAXCMS.sitesDirectory + "/" + this.name + "/", "");
    }
    path += "/index.html";
    // failsafe in case someone had closing /
    path = "pages/" + path.replace("//", "/");
    for (var key in this.manifest.files) {
      let item = this.manifest.items[key];
      if (item.location == path) {
        return item;
      }
    }
    return new JSONOutlineSchemaItem();
  }
  /**
   * Generate or load the path to variations on the logo
   * @var string height height of the icon as a string
   * @var string width width of the icon as a string
   * @return string path to the image (web visible) that was created or pulled together
   */
  async getLogoSize(height, width) {
    let fileName;
    if (!fileName) {
      // if no logo, just bail with an easy standard one
      if (
        !this.manifest.metadata.site.logo ||
        (this.manifest.metadata.site &&
          (this.manifest.metadata.site.logo == "" ||
            this.manifest.metadata.site.logo == null ||
            this.manifest.metadata.site.logo == "null"))
      ) {
        fileName = defaultIconPath(height, width);
      } else {
        // ensure this path exists otherwise let's create it on the fly
        const logo = this.manifest.metadata.site.logo;
        const fallback = defaultIconPath(height, width);
        const sizedName =
          typeof logo === "string" && logo.startsWith("files/")
            ? logo.replace(
                "files/",
                "files/haxcms-managed/" + height + "x" + width + "-",
              )
            : null;
        // logo must live under files/ and resolve inside the site directory,
        // both for the source read and the resized output write
        const logoSource = sizedName
          ? resolveContainedPath(this.siteDirectory, logo)
          : false;
        const logoTarget = sizedName
          ? resolveContainedPath(this.siteDirectory, sizedName)
          : false;
        if (logoSource === false || logoTarget === false) {
          fileName = fallback;
        } else {
          fileName = sizedName;
          if (
            fs.pathExistsSync(logoSource) &&
            fs.lstatSync(logoSource).isFile() &&
            !fs.pathExistsSync(logoTarget)
          ) {
            // make folder if doesnt exist
            const managedDir = resolveContainedPath(
              this.siteDirectory,
              "files/haxcms-managed",
            );
            if (managedDir !== false && !fs.pathExistsSync(managedDir)) {
              fs.mkdirSync(managedDir);
            }
            await sharp(logoSource)
              .metadata()
              .then(({ width }) =>
                sharp(logoSource)
                  .resize({
                    width: parseInt(width),
                    height: parseInt(height),
                  })
                  .toFile(logoTarget),
              );
          }
        }
      }
    }
    return fileName;
  }
  /**
   * Load field schema for a page
   * Field cascade always follows Core + Deploy + Theme + Site
   * Anything downstream can always override upstream but no one can remove fields
   */
  async loadNodeFieldSchema(page) {
    let fields = {
      configure: {},
      advanced: {},
    };
    // load core fields
    // it may seem silly but we seek to not brick any usecase so if this file is gone.. don't die
    if (
      fs.pathExistsSync(HAXCMS.coreConfigPath + "nodeFields.json") &&
      fs.lstatSync(HAXCMS.coreConfigPath + "nodeFields.json").isFile()
    ) {
      let coreFields = JSON.parse(
        await fs.readFileSync(HAXCMS.coreConfigPath + "nodeFields.json", {
          encoding: "utf8",
          flag: "r",
        }),
      );
      let themes = {};
      let hThemes = HAXCMS.getThemes();
      for (var key in hThemes) {
        let item = hThemes[key];
        themes[key] = item.name;
        themes["key"] = key;
      }
      // this needs to be set dynamically
      for (let key in coreFields.advanced) {
        let item = coreFields.advanced[key];
        if (item.property === "theme") {
          coreFields.advanced[key].options = themes;
        }
      }
      // CORE fields
      if (coreFields.configure) {
        for (let key in coreFields.configure) {
          let item = coreFields.configure[key];
          // edge case for pathauto
          if (
            item.property == "location" &&
            this.manifest.metadata.site.settings &&
            this.manifest.metadata.site.settings.pathauto &&
            this.manifest.metadata.site.settings.pathauto
          ) {
            // skip this core field if we have pathauto on
            item.required = false;
            item.disabled = true;
          }
          fields["configure"].push(item);
        }
      }
      if (coreFields.advanced) {
        for (let key in coreFields.advanced) {
          let item = coreFields.advanced[key];
          fields["advanced"].push(item);
        }
      }
    }
    // fields can live globally in config
    if (HAXCMS.config.node.fields) {
      if (HAXCMS.config.node.fields.configure) {
        for (let key in HAXCMS.config.node.fields.configure) {
          fields["configure"].push(HAXCMS.config.node.fields.configure[key]);
        }
      }
      if (HAXCMS.config.node.fields.advanced) {
        for (let key in HAXCMS.config.node.fields.advanced) {
          fields["advanced"].push(HAXCMS.config.node.fields.advanced[key]);
        }
      }
    }
    // fields can live in the theme
    if (
      this.manifest.metadata.theme.fields &&
      fs.pathExistsSync(
        HAXCMS.HAXCMS_ROOT +
          "build/es6/node_modules/" +
          this.manifest.metadata.theme.fields,
      ) &&
      fs
        .lstatSync(
          HAXCMS.HAXCMS_ROOT +
            "build/es6/node_modules/" +
            this.manifest.metadata.theme.fields,
        )
        .isFile()
    ) {
      // @todo think of how to make this less brittle
      // not a fan of pegging loading this definition to our file system's publishing structure
      const themeFields = JSON.parse(
        await fs.readFileSync(
          HAXCMS.HAXCMS_ROOT +
            "build/es6/node_modules/" +
            this.manifest.metadata.theme.fields,
          { encoding: "utf8", flag: "r" },
        ),
      );
      if (themeFields.configure) {
        for (let key in themeFields.configure) {
          fields["configure"].push(themeFields.configure[key]);
        }
      }
      if (themeFields.advanced) {
        for (let key in themeFields.advanced) {
          fields["advanced"].push(themeFields.advanced[key]);
        }
      }
    }
    // fields can live in the site itself
    if (this.manifest.metadata.node.fields) {
      if (this.manifest.metadata.node.fields.configure) {
        for (let key in this.manifest.metadata.node.fields.configure) {
          fields["configure"].push(
            this.manifest.metadata.node.fields.configure[key],
          );
        }
      }
      if (this.manifest.metadata.node.fields.advanced) {
        for (let key in this.manifest.metadata.node.fields.advanced) {
          fields["advanced"].push(
            this.manifest.metadata.node.fields.advanced[key],
          );
        }
      }
    }
    // core values that live outside of the fields area
    let values = {
      title: page.title,
      location: page.location.replace("pages/", "").replace("/index.html", ""),
      description: page.description,
      created: page.metadata.created ? page.metadata.created : 54,
      published: page.metadata.published ? page.metadata.published : true,
    };
    // now get the field data from the page
    if (page.metadata.fields) {
      for (let key in page.metadata.fields) {
        let item = page.metadata.fields[key];
        if (key == "theme") {
          values[key] = item["key"];
        } else {
          values[key] = item;
        }
      }
    }
    // response as schema and values
    const response = {};
    response.haxSchema = fields;
    response.values = values;
    return response;
  }
  /**
   * License data for common open license
   */
  getLicenseData(type = "select") {
    return getLicenseMap(type);
  }
  /**
   * Update page in the manifest list of items. useful if updating some
   * data about an existing entry.
   * @param page JSONOutlineSchemaItem to swap into the manifest
   * @param persist when false only the in-memory manifest is updated; the
   * caller saves site.json and rebuilds alternate formats once after a batch
   * of changes (saveOutline, haxtheweb/issues#3114)
   * @return JSONOutlineSchemaItem or false
   */
  async updateNode(page, persist = true) {
    // saveOutline finds the page from its OutlineIndex (#3293)
    const index = this._outlineIndex;
    if (index && page && typeof page.id === "string") {
      const entry = index.entryFor(page.id);
      if (entry !== null) {
        const key = entry ? entry.pos : -1;
        if (index.check) {
          const scanned = this.manifest.items.findIndex(
            (item) => item.id === page.id,
          );
          if (scanned !== key) {
            throw new Error(
              "OutlineIndex mismatch: updateNode(" + page.id + ")",
            );
          }
        }
        if (key === -1) {
          return false;
        }
        this.manifest.items[key] = page;
        if (persist) {
          await this.manifest.save(false);
          await this.updateAlternateFormats();
        }
        return page;
      }
    }
    for (var key in this.manifest.items) {
      let item = this.manifest.items[key];
      if (item.id === page.id) {
        this.manifest.items[key] = page;
        if (persist) {
          await this.manifest.save(false);
          await this.updateAlternateFormats();
        }
        return page;
      }
    }
    return false;
  }
  /**
   * Delete a page from the manifest
   * @return JSONOutlineSchemaItem or false
   */
  /**
   * Invariant: a page folder exists only for a page site.json lists. A
   * request that creates a page folder and then fails to write the
   * site.json that would list it removes the folder again with this.
   * Only a folder under this site's pages/ directory is removed, and
   * callers pass only folders the same request created (never one that
   * existed before it). Mirrors HAXCMSSite::removeCreatedPageFolder in
   * haxcms-php.
   * @return boolean whether a folder was removed
   */
  removeCreatedPageFolder(folder) {
    if (typeof folder !== "string" || folder === "") {
      return false;
    }
    // Security (SEC-PATH): only a folder strictly inside this site's pages/
    // directory (real path, not a symlink) is ever removed
    const pagesDirectory = path.join(this.siteDirectory, "pages");
    const relative = path.relative(pagesDirectory, path.resolve(folder));
    if (
      relative === "" ||
      path.isAbsolute(relative) ||
      relative.split(path.sep)[0] === ".."
    ) {
      return false;
    }
    try {
      if (fs.lstatSync(folder).isSymbolicLink()) {
        return false;
      }
    } catch {
      return false;
    }
    const contained = resolveContainedPath(pagesDirectory, relative);
    if (!contained) {
      return false;
    }
    fs.removeSync(contained);
    return !fs.existsSync(contained);
  }
  // rebuild false: the caller rebuilds the generated files itself, once for
  // many deletes (saveOutline); site.json is written either way
  async deleteNode(page, rebuild = true) {
    for (var key in this.manifest.items) {
      let item = this.manifest.items[key];
      if (item.id === page.id) {
        this.manifest.items.splice(key, 1);
        await this.manifest.save(false);
        if (rebuild) {
          await this.updateAlternateFormats();
        }
        return true;
      }
    }
    return false;
  }
  /**
   * Change the directory this site is located in
   */
  async changeName(newName) {
    if (hasTraversal(newName) || path.isAbsolute(newName)) {
      return false;
    }
    newName = newName.replace(/^\.\//, "");
    // attempt to shift it on the file system
    if (newName != this.manifest.metadata.site.name) {
      this.manifest.metadata.site.name = newName;
      return await fs.rename(this.manifest.metadata.site.name, newName);
    }
  }
  /**
   * Test and ensure the name being returned is a slug currently unused
   */
  getUniqueSlugName(slug, page = null, pathAuto = false) {
    let rSlug = slug;
    // check for pathauto setting and this having a parent
    if (page != null && page.parent != null && page.parent != "" && pathAuto) {
      let item = { ...page };
      let pieces = [slug];
      let tmp = "";
      // a parent cycle already on disk must not loop forever: each
      // ancestor is visited once (saveOutline rejects new cycles)
      const visited = new Set([String(page.id)]);
      const index = this._outlineIndex;
      const parentOf = (id) =>
        index
          ? index.getItemById(id, () => this.manifest.getItemById(id))
          : this.manifest.getItemById(id);
      while ((item = parentOf(item.parent))) {
        if (visited.has(String(item.id))) {
          break;
        }
        visited.add(String(item.id));
        // an ancestor with no slug adds an empty segment (PHP's explode()
        // gives [''] for null) instead of throwing
        tmp = String(item.slug ?? "").split("/");
        pieces.unshift(tmp.pop());
      }
      slug = pieces.join("/");
    }
    // an ancestor with an empty slug adds no segment: the slug, and every
    // numbered variant of it, never starts with "/" or holds "//"
    slug = joinSlugSegments(slug);
    rSlug = slug;
    // reserved front-end route segments ("x" -> "x-x")
    slug = reserveSlugRoutes(slug);
    rSlug = reserveSlugRoutes(rSlug);
    // saveOutline's item loop answers from its OutlineIndex (#3293)
    if (this._outlineIndex) {
      const indexed = this._outlineIndex.uniqueSlug(slug, rSlug, page, () =>
        this.scanUniqueSlug(slug, rSlug, page),
      );
      if (indexed !== undefined) {
        return indexed;
      }
    }
    return this.scanUniqueSlug(slug, rSlug, page);
  }
  /**
   * The uniqueness loop of getUniqueSlugName: rSlug, or slug-1, slug-2...
   * until no other page has it
   */
  scanUniqueSlug(slug, rSlug, page) {
    let loop = 0;
    let ready = false;
    // while not ready, keep checking
    while (!ready) {
      ready = true;
      // loop through items
      for (var key in this.manifest.items) {
        let item = this.manifest.items[key];
        // if our slug matches an existing
        if (rSlug == item.slug) {
          // if we have a page, and it matches that, bail out cause we have it already
          if (page != null && item.id == page.id) {
            return rSlug;
          } else {
            // increment the number
            loop++;
            // append to the new slug
            rSlug = slug + "-" + loop;
            // force a new test
            ready = false;
          }
        }
      }
    }
    return rSlug;
  }
}
// HAXcms core
class HAXCMSClass {
  safeStringCompare(stored, submitted) {
    if (typeof stored !== "string" || typeof submitted !== "string") {
      return false;
    }
    const storedBuffer = Buffer.from(stored, "utf8");
    const submittedBuffer = Buffer.from(submitted, "utf8");
    if (storedBuffer.length !== submittedBuffer.length) {
      return false;
    }
    return crypto.timingSafeEqual(storedBuffer, submittedBuffer);
  }
  hasDefaultCredentials() {
    if (!this.user || this.user.name !== "admin") {
      return false;
    }
    // Security (SEC-INSTALL): a hashed password is never the default 'admin'
    // credential. Only an unhashed plaintext 'admin' password qualifies.
    if (this.isPasswordHashed(this.user.password)) {
      return false;
    }
    return this.user.password === "admin";
  }
  /**
   * What the default-credential startup block prints (one line per entry).
   * The block stays: a web runtime never starts on admin/admin unless
   * HAXCMS_ALLOW_DEFAULT_CREDS is set. The message says where the file was
   * found (config discovery walks up from the working folder, so it can be
   * another checkout's _config), how to fix it for good, and, for local
   * development, exactly how to start anyway on each shell.
   */
  defaultCredentialsBlockMessage(userFile) {
    const rule =
      "***************************************************************";
    return [
      rule,
      "",
      "*** Refusing to start HAXcms ***",
      "Default credentials (admin / admin) were found in:",
      `  ${userFile}`,
      "Anyone who can reach this server could log in as admin with them.",
      "HAXcms uses the first _config folder it finds walking up from where it",
      "starts, so this file can belong to another checkout (a haxcms-php dev",
      "setup, for example).",
      "",
      "Fix it for good: delete that .user file (if it is not another",
      "checkout's) and restart. HAXcms then makes a new admin password,",
      "stores only its hash and shows it to you once.",
      "",
      "Just developing on this computer? Start anyway for this run:",
      "  macOS / Linux:   HAXCMS_ALLOW_DEFAULT_CREDS=1 hax serve",
      "  PowerShell:      $env:HAXCMS_ALLOW_DEFAULT_CREDS=1; hax serve",
      "  Command Prompt:  set HAXCMS_ALLOW_DEFAULT_CREDS=1",
      "                   hax serve",
      "  (the same variable works in front of hax start, npm start or",
      "  haxcms-nodejs)",
      "Never set it on a server other people can reach.",
      "",
      rule,
    ];
  }
  shouldAllowDefaultCredentials() {
    if (!process.env.HAXCMS_ALLOW_DEFAULT_CREDS) {
      return false;
    }
    const allowedValues = ["1", "true", "yes"];
    return (
      allowedValues.indexOf(
        String(process.env.HAXCMS_ALLOW_DEFAULT_CREDS).trim().toLowerCase(),
      ) !== -1
    );
  }
  getRuntimeCredentialOverride() {
    if (typeof globalThis === "undefined" || !globalThis) {
      return null;
    }
    let runtimeUserName = "";
    let runtimePassword = "";
    if (
      globalThis.HAXCMS_RUNTIME_CREDENTIALS &&
      typeof globalThis.HAXCMS_RUNTIME_CREDENTIALS === "object"
    ) {
      const runtimeCredentials = globalThis.HAXCMS_RUNTIME_CREDENTIALS;
      if (
        typeof runtimeCredentials.username === "string" &&
        runtimeCredentials.username.trim() !== ""
      ) {
        runtimeUserName = runtimeCredentials.username.trim();
      } else if (
        typeof runtimeCredentials.name === "string" &&
        runtimeCredentials.name.trim() !== ""
      ) {
        runtimeUserName = runtimeCredentials.name.trim();
      }
      if (
        typeof runtimeCredentials.password === "string" &&
        runtimeCredentials.password.trim() !== ""
      ) {
        runtimePassword = runtimeCredentials.password;
      } else if (
        typeof runtimeCredentials.pass === "string" &&
        runtimeCredentials.pass.trim() !== ""
      ) {
        runtimePassword = runtimeCredentials.pass;
      }
    }
    if (
      runtimeUserName === "" &&
      typeof globalThis.HAXCMS_RUNTIME_USERNAME === "string" &&
      globalThis.HAXCMS_RUNTIME_USERNAME.trim() !== ""
    ) {
      runtimeUserName = globalThis.HAXCMS_RUNTIME_USERNAME.trim();
    }
    if (
      runtimePassword === "" &&
      typeof globalThis.HAXCMS_RUNTIME_PASSWORD === "string" &&
      globalThis.HAXCMS_RUNTIME_PASSWORD.trim() !== ""
    ) {
      runtimePassword = globalThis.HAXCMS_RUNTIME_PASSWORD;
    }
    // Fall back to process.env equivalents (e.g. Replit Secrets, which are
    // injected as environment variables rather than JS globals). Same names,
    // lowest precedence: explicit globalThis values set above always win.
    if (
      runtimeUserName === "" &&
      typeof process !== "undefined" &&
      process.env &&
      typeof process.env.HAXCMS_RUNTIME_USERNAME === "string" &&
      process.env.HAXCMS_RUNTIME_USERNAME.trim() !== ""
    ) {
      runtimeUserName = process.env.HAXCMS_RUNTIME_USERNAME.trim();
    }
    if (
      runtimePassword === "" &&
      typeof process !== "undefined" &&
      process.env &&
      typeof process.env.HAXCMS_RUNTIME_PASSWORD === "string" &&
      process.env.HAXCMS_RUNTIME_PASSWORD.trim() !== ""
    ) {
      runtimePassword = process.env.HAXCMS_RUNTIME_PASSWORD;
    }
    if (runtimeUserName === "" || runtimePassword === "") {
      return null;
    }
    return {
      name: runtimeUserName,
      password: runtimePassword,
    };
  }
  /**
   * No .user yet and no runtime credentials: seed the account the server was
   * given for its first start (lib/installAccount.js), else an admin with a
   * secure random password. Only the scrypt hash is stored in .user; a random
   * password is handed off once (announceSeededCredentials).
   */
  seedDefaultUser() {
    const given = this.isCLI() ? null : installAccount();
    // create a default user with secure random password
    const seededPassword = given
      ? given.password
      : this.generateSecurePassword();
    const seededName = given ? given.name : "admin";
    // Security (SEC-INSTALL): store a scrypt hash, never the plaintext. The
    // plaintext is handed off once below (SEC-DEPLOY: 0600 file, stderr only
    // on a TTY) so the admin can capture it; only the hash is persisted to
    // .user. Mirrors PHP install.php:360.
    const seededHash = this.hashPassword(seededPassword);
    this.superUser = {
      name: seededName,
      password: seededHash,
    };
    this.user = {
      name: seededName,
      password: seededHash,
    };
    this.writeSecretFile(
      path.join(this.configDirectory, ".user"),
      JSON.stringify(this.user, null, 2),
    );
    if (given) {
      // Security (SEC-INSTALL): says nothing of what the environment held
      console.error("HAXcms: set up, with the account it was given.");
    } else if (!this.isCLI()) {
      this.announceSeededCredentials(this.user.name, seededPassword);
    }
  }
  applyRuntimeCredentialOverride() {
    const runtimeCredentialOverride = this.getRuntimeCredentialOverride();
    if (!runtimeCredentialOverride) {
      return false;
    }
    this.superUser = {
      name: runtimeCredentialOverride.name,
      password: runtimeCredentialOverride.password,
    };
    this.user = {
      name: runtimeCredentialOverride.name,
      password: runtimeCredentialOverride.password,
    };
    // Security (SEC-INSTALL): do not mutate .user on disk for runtime overrides
    // (testing/orchestration). The in-memory plaintext is still verified
    // correctly by verifyStoredPassword's legacy plaintext path.
    this.credentialsLoadedFromDisk = false;
    return true;
  }
  generateSecurePassword() {
    return crypto.randomBytes(16).toString("hex");
  }
  /**
   * Security (SEC-INSTALL): hash a plaintext password with scrypt (NIST-approved
   * KDF, Node built-in — no new dependency). Stored format:
   *   scrypt$<saltHex>$<hashHex>
   * The salt and hash hex alphabet contains no shell/regex metacharacters.
   * Parity with PHP's password_hash(PASSWORD_DEFAULT): both backends now store
   * a KDF hash instead of plaintext, with transparent legacy detection and
   * lazy migration on first successful login (see verifyStoredPassword /
   * maybeUpgradePlaintextPassword). The KDF differs (scrypt vs bcrypt) but the
   * files are separate (.user vs config.php) so cross-format compatibility is
   * not required — the behavioral parity (detect / verify / migrate) is what
   * matters.
   */
  hashPassword(plaintext) {
    if (typeof plaintext !== "string" || plaintext === "") {
      return "";
    }
    var salt = crypto.randomBytes(16);
    var hash = crypto.scryptSync(plaintext, salt, 32, {
      N: 16384,
      r: 8,
      p: 1,
      maxmem: 32 * 1024 * 1024,
    });
    return "scrypt$" + salt.toString("hex") + "$" + hash.toString("hex");
  }
  /**
   * Security (SEC-INSTALL): return true if a stored credential is a scrypt hash
   * (vs legacy plaintext). Used by verifyStoredPassword to pick the verify
   * path and by hasDefaultCredentials to skip hashed values.
   */
  isPasswordHashed(stored) {
    return typeof stored === "string" && stored.indexOf("scrypt$") === 0;
  }
  /**
   * Security (SEC-SESSION): verify a submitted password against a stored
   * credential, transparently supporting both hashed (scrypt$) and legacy
   * plaintext storage. A stored value is treated as a hash when it starts with
   * 'scrypt$'; otherwise it is compared in constant time as plaintext. Mirrors
   * PHP's verifyStoredPassword (HAXCMS.php:1672-1684) which uses
   * password_get_info + password_verify for the same detect-and-verify pattern.
   */
  /**
   * Shared input checks and parsing for verifyStoredPassword and
   * verifyStoredPasswordAsync. Returns { kind: "invalid" }, { kind: "plain" }
   * or { kind: "scrypt", salt, expected }.
   */
  parseStoredPassword(stored, submitted) {
    if (
      typeof stored !== "string" ||
      stored === "" ||
      typeof submitted !== "string" ||
      submitted === ""
    ) {
      return { kind: "invalid" };
    }
    if (!this.isPasswordHashed(stored)) {
      return { kind: "plain" };
    }
    var parts = stored.split("$");
    if (parts.length !== 3) {
      return { kind: "invalid" };
    }
    var salt;
    var expected;
    try {
      salt = Buffer.from(parts[1], "hex");
      expected = Buffer.from(parts[2], "hex");
    } catch {
      return { kind: "invalid" };
    }
    if (salt.length === 0 || expected.length === 0) {
      return { kind: "invalid" };
    }
    return { kind: "scrypt", salt: salt, expected: expected };
  }
  verifyStoredPassword(stored, submitted) {
    var parsed = this.parseStoredPassword(stored, submitted);
    if (parsed.kind === "invalid") {
      return false;
    }
    if (parsed.kind === "scrypt") {
      var computed = crypto.scryptSync(
        submitted,
        parsed.salt,
        parsed.expected.length,
        SCRYPT_PASSWORD_OPTIONS,
      );
      if (computed.length !== parsed.expected.length) {
        return false;
      }
      return crypto.timingSafeEqual(computed, parsed.expected);
    }
    // legacy plaintext -> constant-time compare
    return this.safeStringCompare(stored, submitted);
  }
  /**
   * Same result as verifyStoredPassword, but scrypt runs on the libuv thread
   * pool instead of blocking the event loop (~40ms per check at N=16384).
   * Used on per-request paths (Basic auth, the login route).
   */
  async verifyStoredPasswordAsync(stored, submitted) {
    var parsed = this.parseStoredPassword(stored, submitted);
    if (parsed.kind === "invalid") {
      return false;
    }
    if (parsed.kind === "scrypt") {
      var computed = await scryptAsync(
        submitted,
        parsed.salt,
        parsed.expected.length,
        SCRYPT_PASSWORD_OPTIONS,
      );
      if (computed.length !== parsed.expected.length) {
        return false;
      }
      return crypto.timingSafeEqual(computed, parsed.expected);
    }
    // legacy plaintext -> constant-time compare
    return this.safeStringCompare(stored, submitted);
  }
  /**
   * Security (SEC-SESSION, SEC-INSTALL): opportunistically re-hash and persist a
   * legacy plaintext password from .user as a scrypt hash on the first
   * successful plaintext login. Best-effort and non-fatal: if .user is
   * read-only the login still succeeds and the value remains plaintext until it
   * can be written. Only rewrites the 'user' account's .user file (superUser is
   * a copy and not persisted separately). Skipped entirely when credentials
   * came from a runtime override (testing/orchestration) so .user is not
   * mutated with an override password. Mirrors PHP's maybeUpgradePlaintextPassword
   * (HAXCMS.php:1694-1750).
   */
  maybeUpgradePlaintextPassword(account, submitted) {
    if (!this.credentialsLoadedFromDisk) {
      return;
    }
    if (account !== "user") {
      return;
    }
    var stored = this.user && this.user.password;
    if (
      !this.isPasswordHashed(stored) &&
      typeof stored === "string" &&
      stored !== ""
    ) {
      var hash = this.hashPassword(submitted);
      if (hash === "") {
        return;
      }
      this.user.password = hash;
      try {
        this.writeSecretFile(
          path.join(this.configDirectory, ".user"),
          JSON.stringify({ name: this.user.name, password: hash }, null, 2),
        );
      } catch {
        // non-fatal: in-memory hash is set; file will be retried next login
      }
    }
  }
  getIntConfigValue(value, fallback, min, max) {
    let num = parseInt(value, 10);
    if (isNaN(num)) {
      num = fallback;
    }
    if (num < min) {
      num = min;
    }
    if (num > max) {
      num = max;
    }
    return num;
  }
  getLoginRateLimitSettings() {
    const defaults = {
      enabled: true,
      windowMs: 15 * 60 * 1000,
      maxAttempts: 5,
      blockMs: 15 * 60 * 1000,
    };
    let cfg = {};
    if (
      this.config &&
      this.config.security &&
      this.config.security.loginRateLimit
    ) {
      cfg = this.config.security.loginRateLimit;
    }
    let enabled = defaults.enabled;
    if (typeof cfg.enabled !== "undefined") {
      enabled = cfg.enabled === true;
    }
    return {
      enabled: enabled,
      windowMs: this.getIntConfigValue(
        cfg.windowMs,
        defaults.windowMs,
        10 * 1000,
        24 * 60 * 60 * 1000,
      ),
      maxAttempts: this.getIntConfigValue(
        cfg.maxAttempts,
        defaults.maxAttempts,
        1,
        1000,
      ),
      blockMs: this.getIntConfigValue(
        cfg.blockMs,
        defaults.blockMs,
        10 * 1000,
        24 * 60 * 60 * 1000,
      ),
    };
  }
  // Security (SEC-RATELIMIT): rate-limit settings for authenticated file-mutation
  // operations (createFile/updateFile/deleteFile). Mirrors
  // getLoginRateLimitSettings shape but uses `max` (count window) instead of
  // `maxAttempts` (failed-credit block). Defaults (500 ops / 5 min, 5-min
  // block) accommodate a realistic front-end bulk upload (N sequential
  // single-file ops) while bounding runaway loops / scripted abuse. Config:
  // config.security.fileOpsRateLimit.
  getFileOpsRateLimitSettings() {
    const defaults = {
      enabled: true,
      windowMs: 5 * 60 * 1000,
      max: 500,
      blockMs: 5 * 60 * 1000,
    };
    let cfg = {};
    if (
      this.config &&
      this.config.security &&
      this.config.security.fileOpsRateLimit
    ) {
      cfg = this.config.security.fileOpsRateLimit;
    }
    let enabled = defaults.enabled;
    if (typeof cfg.enabled !== "undefined") {
      enabled = cfg.enabled === true;
    }
    return {
      enabled: enabled,
      windowMs: this.getIntConfigValue(
        cfg.windowMs,
        defaults.windowMs,
        10 * 1000,
        24 * 60 * 60 * 1000,
      ),
      max: this.getIntConfigValue(cfg.max, defaults.max, 1, 100000),
      blockMs: this.getIntConfigValue(
        cfg.blockMs,
        defaults.blockMs,
        10 * 1000,
        24 * 60 * 60 * 1000,
      ),
    };
  }
  // Budget of outside link checks (POST x/api/v1/site/check-links) per
  // user and site: `max` network checks per `windowMs`; cached answers do not
  // count. Defaults (1000 per 15 min) cover one full check of a large site
  // while keeping the server from being used to hammer other sites.
  // Config: config.security.linkCheckRateLimit { enabled, windowMs, max }.
  // Block changes per site per window (x/api/v1/content/:idOrSlug/blocks),
  // so a script or an AI agent driving the API cannot flood a site with
  // commits. Parity: haxcms-php HAXCMS::getBlockOperationsRateLimitSettings.
  getBlockOperationsRateLimitSettings() {
    const defaults = { enabled: true, windowMs: 60 * 1000, max: 1000 };
    let cfg = {};
    if (
      this.config &&
      this.config.security &&
      this.config.security.blockOperationsRateLimit
    ) {
      cfg = this.config.security.blockOperationsRateLimit;
    }
    let enabled = defaults.enabled;
    if (typeof cfg.enabled !== "undefined") {
      enabled = cfg.enabled === true;
    }
    return {
      enabled: enabled,
      windowMs: this.getIntConfigValue(
        cfg.windowMs,
        defaults.windowMs,
        1000,
        24 * 60 * 60 * 1000,
      ),
      max: this.getIntConfigValue(cfg.max, defaults.max, 1, 100000),
    };
  }
  // Parity: haxcms-php HAXCMS::getLinkCheckRateLimitSettings.
  getLinkCheckRateLimitSettings() {
    const defaults = { enabled: true, windowMs: 15 * 60 * 1000, max: 1000 };
    let cfg = {};
    if (
      this.config &&
      this.config.security &&
      this.config.security.linkCheckRateLimit
    ) {
      cfg = this.config.security.linkCheckRateLimit;
    }
    let enabled = defaults.enabled;
    if (typeof cfg.enabled !== "undefined") {
      enabled = cfg.enabled === true;
    }
    return {
      enabled: enabled,
      windowMs: this.getIntConfigValue(
        cfg.windowMs,
        defaults.windowMs,
        60 * 1000,
        24 * 60 * 60 * 1000,
      ),
      max: this.getIntConfigValue(cfg.max, defaults.max, 1, 100000),
    };
  }
  // Per-IP request ceiling for the whole HTTP surface (static files, site
  // assets, catch-all handlers) that touches the filesystem. Defaults are
  // deliberately generous (10000 req/min) because HAXcms ships unbundled: a
  // single logged-in site page pulling in many blocks/components can
  // legitimately fire 500+ individual requests (measured), so a tight ceiling
  // false-positives on normal browsing long before it catches scripted
  // floods. Config: config.security.requestRateLimit { enabled, windowMs, max }.
  getRequestRateLimitSettings() {
    const defaults = { enabled: true, windowMs: 60 * 1000, max: 10000 };
    let cfg = {};
    if (
      this.config &&
      this.config.security &&
      this.config.security.requestRateLimit
    ) {
      cfg = this.config.security.requestRateLimit;
    }
    let enabled = defaults.enabled;
    if (typeof cfg.enabled !== "undefined") {
      enabled = cfg.enabled === true;
    }
    return {
      enabled: enabled,
      windowMs: this.getIntConfigValue(
        cfg.windowMs,
        defaults.windowMs,
        1000,
        24 * 60 * 60 * 1000,
      ),
      max: this.getIntConfigValue(cfg.max, defaults.max, 1, 1000000),
    };
  }
  // Express `trust proxy` setting, sourced from config so deployments behind a
  // reverse proxy can opt in to forwarded client IPs. Defaults to false (do not
  // trust any proxy), which keeps single-host/local setups using the socket IP.
  getTrustProxySetting() {
    if (this.config && this.config.security) {
      if (typeof this.config.security.trustProxy !== "undefined") {
        return this.normalizeTrustProxyValue(this.config.security.trustProxy);
      }
      // Security (SEC-HEADERS), PHP parity: honor config.security.trustedProxies (array of proxy
      // IPs). When set, Express trusts forwarded headers only from those peers,
      // matching PHP's resolveClientIP trusted-proxy allowlist. This keeps
      // config.json portable across both backends.
      if (
        Array.isArray(this.config.security.trustedProxies) &&
        this.config.security.trustedProxies.length > 0
      ) {
        return this.config.security.trustedProxies;
      }
    }
    return false;
  }
  // Security (SEC-SESSION): `trustProxy: true` makes Express trust EVERY hop,
  // so any client can spoof X-Forwarded-For / -Proto / -Host (rate-limit key
  // rotation, forged protocol/host). Reject boolean true (and the string
  // "true") with a one-time warning and fall back to false. Accepted shapes:
  // false, a hop count (non-negative integer), an IP / CIDR / Express named
  // subnet string (comma-separated allowed), or an array of those.
  normalizeTrustProxyValue(value) {
    const warnOnce = (msg) => {
      if (!this.__trustProxyWarned) {
        this.__trustProxyWarned = true;
        console.warn(msg);
      }
    };
    if (
      value === true ||
      (typeof value === "string" && value.trim().toLowerCase() === "true")
    ) {
      warnOnce(
        "[HAXcms] config.security.trustProxy=true trusts every proxy hop and lets clients spoof X-Forwarded-* headers; ignoring it (trust proxy disabled). Set a hop count (e.g. 1) or a list of proxy IPs/CIDRs instead.",
      );
      return false;
    }
    if (value === false || value === null || typeof value === "undefined") {
      return false;
    }
    if (typeof value === "number") {
      if (Number.isInteger(value) && value >= 0) {
        return value;
      }
      warnOnce(
        "[HAXcms] config.security.trustProxy must be a non-negative integer hop count, an IP/CIDR list, or false; ignoring invalid value.",
      );
      return false;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed === "" || trimmed.toLowerCase() === "false") {
        return false;
      }
      return trimmed;
    }
    if (Array.isArray(value)) {
      const cleaned = [];
      for (let i = 0; i < value.length; i++) {
        if (typeof value[i] === "string" && value[i].trim() !== "") {
          cleaned.push(value[i].trim());
        }
      }
      return cleaned.length > 0 ? cleaned : false;
    }
    warnOnce(
      "[HAXcms] config.security.trustProxy has an unsupported type; ignoring it (trust proxy disabled).",
    );
    return false;
  }
  // Security (SEC-HEADERS), PHP parity: read the allowed-host allowlist from
  // config.security.allowedHosts (array of host strings, may include port).
  // When empty, host-header validation is not applied (existing behavior
  // preserved). Used by getRequestAbsoluteUrl to validate Host /
  // X-Forwarded-Host so an attacker cannot inject a forged Host into response
  // URLs (canonical/alternate Link headers, getSiteMetadata).
  getAllowedHosts() {
    var hosts = [];
    if (
      this.config &&
      this.config.security &&
      this.config.security.allowedHosts
    ) {
      var raw = this.config.security.allowedHosts;
      if (typeof raw === "string") {
        raw = [raw];
      }
      if (Array.isArray(raw)) {
        for (var i = 0; i < raw.length; i++) {
          var h = String(raw[i] || "").trim();
          if (h !== "") {
            hosts.push(h);
          }
        }
      }
    }
    return hosts;
  }
  // Security (SEC-HEADERS), PHP parity: resolve the request protocol, trusting X-Forwarded-Proto
  // only when behind a configured trusted proxy. Shared by getRequestAbsoluteUrl
  // (app.js) and both discovery API endpoints so all response-URL construction
  // uses one trust-proxy-aware implementation and cannot drift apart. Mirrors
  // PHP's resolveTrustedProtocol (HAXCMS.php:1578-1607).
  resolveTrustedProtocol(req) {
    var trustProxyEnabled = !!(
      this.getTrustProxySetting && this.getTrustProxySetting()
    );
    if (
      trustProxyEnabled &&
      req &&
      req.headers &&
      typeof req.headers["x-forwarded-proto"] === "string" &&
      req.headers["x-forwarded-proto"] !== ""
    ) {
      return req.headers["x-forwarded-proto"].split(",")[0].trim();
    }
    if (req && typeof req.protocol === "string" && req.protocol !== "") {
      return req.protocol;
    }
    return "http";
  }
  // Security (SEC-HEADERS), PHP parity: resolve the request Host, trusting X-Forwarded-Host only
  // when behind a configured trusted proxy, and validating against
  // config.security.allowedHosts when set (falling back to the first allowed
  // host on mismatch). When no allowlist is configured, the header value is
  // preserved (opt-in), matching PHP's re-finalize-only-when-configured guard.
  // Mirrors PHP's resolveTrustedHost (HAXCMS.php:1616-1641).
  resolveTrustedHost(req) {
    var trustProxyEnabled = !!(
      this.getTrustProxySetting && this.getTrustProxySetting()
    );
    var host = "";
    if (
      trustProxyEnabled &&
      req &&
      req.headers &&
      typeof req.headers["x-forwarded-host"] === "string" &&
      req.headers["x-forwarded-host"] !== ""
    ) {
      host = req.headers["x-forwarded-host"].split(",")[0].trim();
    } else if (req && req.headers && typeof req.headers.host === "string") {
      host = req.headers.host;
    }
    var allowedHosts = this.getAllowedHosts();
    if (allowedHosts.length > 0) {
      if (host === "" || allowedHosts.indexOf(host) === -1) {
        host = allowedHosts[0];
      }
    }
    return host;
  }
  // True only when explicitly running in production (NODE_ENV=production). Used
  // to enable hardened defaults (e.g. Secure cookies) without impacting local
  // development, which never sets NODE_ENV to production.
  isProductionRuntime() {
    return String(process.env.NODE_ENV || "").toLowerCase() === "production";
  }
  // Allowed CORS origin for browser clients. Config-driven so deployments can
  // lock responses to a known origin; falls back to the provided default (the
  // local dev origin) to preserve existing behavior when unset.
  getCorsAllowedOrigin(defaultOrigin = "") {
    if (
      this.config &&
      this.config.security &&
      typeof this.config.security.allowedOrigin === "string" &&
      this.config.security.allowedOrigin.trim() !== ""
    ) {
      return this.config.security.allowedOrigin.trim();
    }
    return defaultOrigin;
  }
  // Security (SEC-INSTALL): write a secret file with mode 0o600 on POSIX
  // systems so the JWT signing key, refresh key, salt, and hashed admin
  // password are not group/world-readable. On Windows, POSIX modes are ignored
  // so the mode option is omitted (the file is still created). API keys are not
  // encrypted at rest (PHP parity), so this is the primary at-rest
  // protection for the shared apiKeys.json alongside the web-serving block.
  writeSecretFile(filePath, data) {
    if (process.platform === "win32") {
      fs.writeFileSync(filePath, data);
      return;
    }
    fs.writeFileSync(filePath, data, { mode: 0o600 });
  }
  // Security (SEC-DEPLOY): hand the freshly seeded admin password to the
  // operator without leaking it into log aggregation. The plaintext is written
  // to a 0600 file in the config directory and only that path is logged; the
  // password itself is echoed to stderr only when stderr is an interactive
  // terminal (a human running `npx`/`npm start`), never when stderr is piped to
  // a container runtime, systemd journal, CI log, etc.
  // options.isTTY overrides process.stderr.isTTY (tests); options.log
  // overrides the default, a line on process.stderr (what console.error
  // writes, written directly so an embedding runtime, like haxcms-browser,
  // decides through its process.stderr where server notes go). Returns the
  // password file path (or null if it could not be written).
  announceSeededCredentials(userName, password, options) {
    const opts = options || {};
    const log =
      typeof opts.log === "function"
        ? opts.log
        : (line) => process.stderr.write(String(line) + "\n");
    const isTTY =
      typeof opts.isTTY === "boolean"
        ? opts.isTTY
        : !!(process.stderr && process.stderr.isTTY);
    const passwordFile = path.join(
      this.configDirectory,
      SEEDED_PASSWORD_FILENAME,
    );
    let wroteFile = false;
    try {
      this.writeSecretFile(
        passwordFile,
        `username: ${userName}\npassword: ${password}\n` +
          "# Generated on first start. Log in, change the password, then delete this file.\n",
      );
      // writeFileSync's mode only applies on create; enforce it if the file
      // already existed from an earlier seed
      this.chmodSecretFile(passwordFile);
      wroteFile = true;
    } catch {
      wroteFile = false;
    }
    log("***************************************************************");
    log("\nHAXcms USER CONFIGURATION FILE NOT FOUND, creating default user");
    log("\n*** HAXcms admin seeded credentials ***");
    log(`username: ${userName}`);
    if (isTTY) {
      log(`password: ${password}`);
    }
    if (wroteFile) {
      log(`password written to (mode 0600): ${passwordFile}`);
    } else if (!isTTY) {
      log(
        "password could not be written to the config directory; set HAXCMS_RUNTIME_USERNAME/HAXCMS_RUNTIME_PASSWORD or create .user manually.",
      );
    }
    log(
      `\nCredentials (hashed) saved to: ${path.join(this.configDirectory, ".user")}`,
    );
    log("Change this password immediately for production use.");
    log("\n***************************************************************");
    return wroteFile ? passwordFile : null;
  }
  // Security (SEC-INSTALL): best-effort chmod of an existing secret file to
  // 0o600. Covers files created by a previous version that used the default
  // umask. Non-fatal: failures (read-only fs, locked-down env) are swallowed.
  // Skipped on Windows where POSIX modes are ignored.
  chmodSecretFile(filePath) {
    if (process.platform === "win32") {
      return;
    }
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // non-fatal
    }
  }
  async gitTest() {
    return await gitVersionCached();
  }
  constructor() {
    this.developerMode = false;
    this.developerModeAdminOnly = false;
    this.cliWritePath = null;
    this.cdn = "./";
    // Security (SEC-INSTALL): tracks whether credentials came from .user on disk
    // (true) or were seeded/runtime-overridden (false). Controls whether
    // maybeUpgradePlaintextPassword is allowed to rewrite .user on next login.
    this.credentialsLoadedFromDisk = false;
    this.protocol = "http";
    this.domain = "localhost";
    this.siteListing = {
      attr: "",
      slot: "",
    };
    this.basePath = "/";
    this.config = {};
    /**
     * @todo need a way to define these on node side as PHP settings won't carry
     */
    this.superUser = {
      name: "admin",
      password: "admin",
    };
    this.user = {
      name: "admin",
      password: "admin",
    };
    this.HAXCMS_ROOT = HAXCMS_ROOT;
    this.HAXCMS_DEFAULT_THEME = HAXCMS_DEFAULT_THEME;
    this.HAXCMS_FALLBACK_HEX = HAXCMS_FALLBACK_HEX;
    this.systemRequestBase = "system/api/";
    this.acceptedHAXFileTypes = [
      "audio",
      "image",
      "gif",
      "video",
      "pdf",
      "csv",
      "svg",
      "markdown",
      "html",
      "document",
      "archive",
      "*",
    ];

    this.configDirectory = discoverConfigPath;
    // ensure expected config directories exist (mirrors PHP _config behavior)
    // - skeletons: deployment-level overrides
    // - user/skeletons: per-user skeletons created via UI
    try {
      const skelDir = path.join(this.configDirectory, "skeletons");
      const userSkelDir = path.join(this.configDirectory, "user", "skeletons");
      const settingsDir = path.join(this.configDirectory, "settings");
      if (!fs.existsSync(skelDir)) {
        fs.mkdirSync(skelDir, { recursive: true, mode: 0o700 });
      }
      if (!fs.existsSync(userSkelDir)) {
        fs.mkdirSync(userSkelDir, { recursive: true, mode: 0o700 });
      }
      if (!fs.existsSync(settingsDir)) {
        fs.mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
      }
    } catch {
      // non-fatal; directory creation can fail in some locked-down environments
    }
    // these are relative to the current path
    this.coreConfigPath = __dirname + "/../coreConfig/";
    this.boilerplatePath = __dirname + "/../boilerplate/";
    // these are relative to root which is cwd
    this.sitesDirectory = "_sites";
    // CLI's do not operate in multisite mode default folder creator.
    // A working directory that is itself a site (it has site.json) is a
    // single site; the check is synchronous on purpose, since
    // systemStructureContext() is async and its Promise is always truthy
    // (haxtheweb/issues#3544).
    if (!cwdIsSiteFolder() && !this.isCLI()) {
      this.operatingContext = "multisite";
      // verify exists
      try {
        if (!fs.existsSync(path.join(HAXCMS_ROOT, this.sitesDirectory))) {
          fs.mkdirSync(path.join(HAXCMS_ROOT, this.sitesDirectory));
        }
      } catch {
        // non-fatal: a read-only working directory still serves its sites
      }
    } else {
      this.operatingContext = "single";
    }
    this.archivedDirectory = "_archived";
    this.publishedDirectory = "_published";

    // makes it easier to request a new item from the schema factory
    this.outlineSchema = new JSONOutlineSchema();
    // Safeguard (haxtheweb/issues#2967): never write, copy, or overwrite
    // config.json on disk. Missing / empty / corrupt config.json are all
    // treated the same way — an in-memory-only fallback is used and the
    // real cause is logged server-side. See loadConfigJson above.
    this.config = loadConfigJson(this.configDirectory);
    if (!this.config.themes) {
      this.config.themes = {};
    }
    // A site run by the HAX CLI (site:build-static, haxcms_middleware=node-cli)
    // with no config.json of its own is a single-site deployment. The
    // in-memory fallback is the server-setup boilerplate, whose profile
    // (self-hosted-multi-site) describes a server being installed, not this
    // folder; keeping it would make the site's own plugin list
    // (_config/plugins/enabled.json, haxtheweb/issues#3535) unreadable in
    // the build that publishes it. The same holds when this CLI run made the
    // config folder itself (a static host's fresh build, where
    // discoverConfigPath copies that boilerplate config.json before this
    // check runs), and when an earlier run made it and nobody has edited it
    // since (haxtheweb/issues#3568), or a second build would drop the site's
    // plugins. A config.json someone set up wins, a multi-site install keeps
    // its profile, and so does a server (not the CLI).
    if (
      this.isCLI() &&
      (configCreatedOnTheFly ||
        !fs.existsSync(path.join(this.configDirectory, "config.json")) ||
        require("./starterConfig.js").isUnsetForCli(
          this.configDirectory,
          process.cwd(),
          this.sitesDirectory,
        ))
    ) {
      this.config.deploymentProfile = "single-site";
    }
    if (!this.config.deploymentProfile) {
      if (this.config.iam) {
        this.config.deploymentProfile = "haxiam-managed";
      } else if (this.operatingContext === "multisite") {
        this.config.deploymentProfile = "self-hosted-multi-site";
      } else {
        this.config.deploymentProfile = "single-site";
      }
    }
    if (!this.config.mcp) {
      this.config.mcp = {};
    }
    // MCP is opt-in on every deployment profile: an operator turns it on in
    // config.json (and, later, through a plugin that says what it enables)
    if (typeof this.config.mcp.enabled === "undefined") {
      this.config.mcp.enabled = false;
    }
    if (typeof this.config.mcp.readOnly === "undefined") {
      this.config.mcp.readOnly = true;
    }
    // update awareness: the status report checks GitHub for a newer release and
    // published security advisories. Never on a host-managed (HAXiam) install;
    // set updates.check to false in config.json to turn the check off.
    if (!this.config.updates || typeof this.config.updates !== "object") {
      this.config.updates = {};
    }
    if (typeof this.config.updates.check === "undefined") {
      this.config.updates.check = true;
    }
    if (!this.config.appJWTConnectionSettings) {
      this.config.appJWTConnectionSettings = {};
    }
    if (!this.config.security) {
      this.config.security = {};
    }
    if (!this.config.security.loginRateLimit) {
      this.config.security.loginRateLimit = {};
    }
    // localization settings (parity with PHP HAXCMSLocalizationSettingsService):
    // stored as a localization block on config.json so it is readable at boot
    // before _config/settings/ is scanned. defaultLanguage is a BCP-47 tag.
    if (!this.config.localization) {
      this.config.localization = {};
    }
    if (!this.config.localization.defaultLanguage) {
      this.config.localization.defaultLanguage = "en-US";
    }
    // load in core theme data
    let themeData = JSON.parse(
      fs.readFileSync(
        path.join(this.coreConfigPath, "themes.json"),
        { encoding: "utf8", flag: "r" },
        "utf8",
      ),
    );
    for (var name in themeData) {
      this.config.themes[name] = themeData[name];
    }
    // node
    if (!this.config.node) {
      this.config.node = {
        fields: {},
      };
    }
    // publishing endpoints
    if (!this.config.site) {
      this.config.site = {
        settings: {},
        git: {},
        static: {},
      };
    }
    if (!this.config.site.publishers) {
      this.config.site.publishers = {};
    }
    // load in core publishing data
    let publishingData = JSON.parse(
      fs.readFileSync(
        path.join(this.coreConfigPath, "publishers.json"),
        { encoding: "utf8", flag: "r" },
        "utf8",
      ),
    );
    for (let name in publishingData) {
      this.config.site.publishers[name] = publishingData[name];
    }
    // site fields in HAXschema format
    if (!this.config.site.fields) {
      this.config.site.fields = [{}];
    }
    let fieldsData = JSON.parse(
      fs.readFileSync(
        path.join(this.coreConfigPath, "siteFields.json"),
        { encoding: "utf8", flag: "r" },
        "utf8",
      ),
    );
    for (let name in fieldsData) {
      this.config.site.fields[0][name] = fieldsData[name];
    }
    // license choices come from the shared license list, not siteFields.json
    applyLicenseOptions(this.config.site.fields);
    let themeSelect = {};
    // ensure field schema has correct theme options
    // filter hidden / terrible themes from the site settings dialog
    for (let name in this.config.themes) {
      let theme = this.config.themes[name];
      if (theme && (theme.hidden || theme.terrible)) {
        continue;
      }
      themeSelect[name] = theme.name;
    }
    // @todo this is VERY hacky specific placement of the theme options
    this.config.site.fields[0].properties[1].properties[0].options =
      themeSelect;

    // so you can modify them via the UI
    if (!fs.existsSync(path.join(this.configDirectory, "userData.json"))) {
      fs.copyFileSync(
        path.join(__dirname, "/../boilerplate/systemsetup/userData.json"),
        path.join(this.configDirectory, "userData.json"),
      );
    }
    this.userData = JSON.parse(
      fs.readFileSync(
        path.join(this.configDirectory, "userData.json"),
        { encoding: "utf8", flag: "r" },
        "utf8",
      ),
    );

    // security related files for hashing. if they don't exist, build them on the fly
    try {
      this.salt = fs.readFileSync(
        path.join(this.configDirectory, "SALT.txt"),
        { encoding: "utf8", flag: "r" },
        "utf8",
      );
    } catch {
      this.salt = crypto.randomBytes(32).toString("hex");
      this.writeSecretFile(
        path.join(this.configDirectory, "SALT.txt"),
        this.salt,
      );
    }
    // pk/rpk test for files that can contain these
    try {
      this.privateKey = fs.readFileSync(
        path.join(this.configDirectory, ".pk"),
        { encoding: "utf8", flag: "r" },
        "utf8",
      );
    } catch {
      this.privateKey = crypto.randomBytes(32).toString("hex");
      this.writeSecretFile(
        path.join(this.configDirectory, ".pk"),
        this.privateKey,
      );
    }
    try {
      this.refreshPrivateKey = fs.readFileSync(
        path.join(this.configDirectory, ".rpk"),
        { encoding: "utf8", flag: "r" },
        "utf8",
      );
    } catch {
      this.refreshPrivateKey = crypto.randomBytes(32).toString("hex");
      this.writeSecretFile(
        path.join(this.configDirectory, ".rpk"),
        this.refreshPrivateKey,
      );
    }
    // allow for loading in user defined config
    // pk/rpk test for files that can contain these
    try {
      this.user = JSON.parse(
        fs.readFileSync(path.join(this.configDirectory, ".user")),
        { encoding: "utf8", flag: "r" },
        "utf8",
      );
      this.superUser = { ...this.user };
      // Security (SEC-INSTALL): credentials loaded from disk — allow lazy
      // plaintext-to-hash migration on next successful login.
      this.credentialsLoadedFromDisk = true;
    } catch {
      if (this.getRuntimeCredentialOverride()) {
        // Runtime credentials replace the user below
        // (applyRuntimeCredentialOverride), so a seeded admin could never be
        // signed in to: skip it rather than spend a password hash on it, and
        // write no .user, so a later start without runtime credentials seeds
        // an admin whose password is actually handed off. Embedded hosts
        // (haxcms-browser) start this way on every boot (haxtheweb/issues#3452).
        // Applied here, so there is never a user without a password to sign
        // in as; the call below applies the same credentials again.
        this.applyRuntimeCredentialOverride();
      } else {
        this.seedDefaultUser();
      }
    }
    // Security (SEC-INSTALL): tighten permissions on existing secret files to
    // 0o600 (best-effort, POSIX only). Covers files created by a previous
    // version that used the default umask, so a deploy upgrading to this version
    // gets the restricted mode without a manual chmod.
    this.chmodSecretFile(path.join(this.configDirectory, "SALT.txt"));
    this.chmodSecretFile(path.join(this.configDirectory, ".pk"));
    this.chmodSecretFile(path.join(this.configDirectory, ".rpk"));
    this.chmodSecretFile(path.join(this.configDirectory, ".user"));
    // API keys for outside services are stored unencrypted; a copy saved
    // before saves set 0o600 keeps its old mode until someone saves again
    this.chmodSecretFile(
      path.join(this.configDirectory, "settings", "apiKeys.json"),
    );
    // allow runtime overrides for isolated testing or orchestration scenarios
    this.applyRuntimeCredentialOverride();
    // refuse to start web runtime with known default credentials unless explicitly overridden
    if (
      this.hasDefaultCredentials() &&
      !this.isCLI() &&
      !this.shouldAllowDefaultCredentials()
    ) {
      this.defaultCredentialsBlockMessage(
        path.join(this.configDirectory, ".user"),
      ).forEach((line) => console.error(line));
      throw new Error("HAXcms startup blocked due to default credentials.");
    }
  }
  /**
   * Load a site off the file system with option to create
   */
  async loadSite(name, create = false, domain = null, build = null) {
    let tmpname = name;
    try {
      tmpname = decodeURIComponent(name);
    } catch (e) {
      // a name that cannot be decoded names no site
      if (!create) {
        return false;
      }
      throw e;
    }
    tmpname = this.cleanTitle(tmpname, false);
    // check if this exists, load but fallback for creating on the fly
    let singleSiteTest = await systemStructureContext();
    if (singleSiteTest && !create) {
      return singleSiteTest;
    } else if (
      fs.existsSync(this.HAXCMS_ROOT + this.sitesDirectory + "/" + tmpname) &&
      fs
        .lstatSync(this.HAXCMS_ROOT + this.sitesDirectory + "/" + tmpname)
        .isDirectory() &&
      !create
    ) {
      // a folder with no site.json (an empty one, a half-removed site) is not
      // a site
      if (
        !fs.existsSync(
          path.join(
            this.HAXCMS_ROOT + this.sitesDirectory,
            tmpname,
            SITE_FILE_NAME,
          ),
        )
      ) {
        return false;
      }
      let site = new HAXCMSSite();
      try {
        await site.load(
          this.HAXCMS_ROOT + this.sitesDirectory,
          this.basePath + this.sitesDirectory + "/",
          tmpname,
        );
      } catch (e) {
        // a name that escapes the sites directory is not a site
        if (/outside the sites directory/.test(String(e && e.message))) {
          return false;
        }
        throw e;
      }
      // haxtheweb/issues#3549: refresh managed files once per HAXcms change;
      // runs first so a legacy bootstrap is usually replaced by it already
      await site.maybeRefreshManagedFiles();
      await site.maybeUpgradeLegacyBootstrap();
      return site;
    } else if (create) {
      // attempt to create site
      return await this.createSite(name, domain, null, build);
    }
    return false;
  }
  /**
   * Attempt to create a new site on the file system
   *
   * @var name name of the new site to create
   * @var domain optional domain name to utilize during setup
   * @var git git object details
   *
   * @return boolean true for success, false for failed
   */
  async createSite(name, domain = null, git = null, build = null) {
    // try and make the folder
    var site = new HAXCMSSite();
    // see if we can get a remote setup on the fly
    if (git && !git.url && this.config.site.git) {
      git = this.config.site.git;
      // getting really into fallback mode here
      if (git["url"]) {
        git["url"] += "/" + name + ".git";
      }
    }
    let writePath = HAXCMS_ROOT + this.sitesDirectory;
    // allow CLI operations to overwrite write location
    if (HAXCMS.cliWritePath && this.isCLI()) {
      writePath = HAXCMS.cliWritePath;
    }
    if (
      await site.newSite(
        writePath,
        this.basePath + this.sitesDirectory + "/",
        name,
        git,
        domain,
        build,
      )
    ) {
      return site;
    }
    return false;
  }
  /**
   * Need to support CLI indentification
   */
  isCLI() {
    return process.env.haxcms_middleware === "node-cli";
  }
  /**
   * Are sites served under the sites directory (/_sites/<name>/)? What the
   * running server declared wins (app.js sets runtimeServerMode once it knows
   * whether it serves one site or many); before that, the operating context
   * or a multi-site deployment profile says so (haxtheweb/issues#3544).
   */
  servesMultisite() {
    if (this.runtimeServerMode === "single-site") {
      return false;
    }
    if (this.runtimeServerMode === "multisite") {
      return true;
    }
    return (
      this.operatingContext === "multisite" ||
      this.getDeploymentProfile() === "self-hosted-multi-site"
    );
  }
  /**
   * Deployment profile controls platform-level MCP defaults.
   */
  getDeploymentProfile() {
    if (!this.config || !this.config.deploymentProfile) {
      return "single-site";
    }
    const profile = String(this.config.deploymentProfile).toLowerCase();
    const validProfiles = [
      "single-site",
      "self-hosted-multi-site",
      "haxiam-managed",
    ];
    if (validProfiles.indexOf(profile) !== -1) {
      return profile;
    }
    return "single-site";
  }
  /**
   * MCP availability policy.
   */
  isMcpEnabled() {
    if (!this.config || !this.config.mcp) {
      return false;
    }
    return this.config.mcp.enabled === true;
  }
  /**
   * MCP write-protection policy (true means write calls must be blocked).
   */
  isMcpReadOnly() {
    if (!this.isMcpEnabled()) {
      return true;
    }
    if (!this.config || !this.config.mcp) {
      return true;
    }
    return this.config.mcp.readOnly !== false;
  }
  /**
   * MCP write capability helper.
   */
  isMcpWriteEnabled() {
    return this.isMcpEnabled() && !this.isMcpReadOnly();
  }

  /**
   * Generate machine name
   */
  generateMachineName(name) {
    // mirror hardened PHP generateMachineName behavior
    if (name === undefined || name === null) {
      return "default";
    }
    let n = String(name);
    // Remove null bytes
    n = n.replace(/\0/g, "");
    // URL decode to catch encoded traversal attempts
    try {
      n = decodeURIComponent(n);
    } catch {
      // if decode fails, fall back to original string
    }
    // Remove any path traversal sequences completely
    n = n.replace(/\.{2,}/g, ""); // remove .. sequences
    n = n.replace(/[\\/]/g, ""); // remove all slashes
    // Only allow alphanumeric, hyphens, and underscores
    n = n.replace(/[^a-zA-Z0-9_-]+/g, "-");
    // Clean up multiple consecutive hyphens/underscores
    n = n.replace(/[-_]{2,}/g, "-");
    // Remove a leading/trailing hyphen or underscore (runs were collapsed to
    // one character above, so one is all there can be)
    n = n.replace(/^[-_]|[-_]$/g, "");
    // Convert to lowercase
    n = n.toLowerCase();
    // Fallback for empty result
    if (!n) {
      n = "default";
    }
    return n;
  }

  /**
   * Generate slug name
   */
  generateSlugName(name) {
    // Security (path traversal): null bytes, backslashes and dot segments
    // never survive (raw or %-encoded); only Unicode letters, digits, "_",
    // "-" and "/" remain, never at either end; empty becomes "blank".
    // Same rule as HAXCMS::generateSlugName in haxcms-php (see slugRules.js)
    return generateSlugRule(name);
  }
  /**
   * Generate UUID
   */
  generateUUID() {
    return uuidv4();
  }
  /**
   * Security: resolve <sitesRoot>/<site>/index.html for a raw (request
   * derived) site segment. The segment is decoded and run through cleanTitle
   * (strips dots/backslashes/NUL) and the result must be contained in
   * sitesRoot. Returns false on any traversal or failure.
   */
  resolveSiteIndexPath(sitesRoot, rawSiteName) {
    if (typeof rawSiteName !== "string" || rawSiteName === "") {
      return false;
    }
    let decoded = rawSiteName;
    try {
      decoded = decodeURIComponent(rawSiteName);
    } catch {
      return false;
    }
    if (hasTraversal(decoded)) {
      return false;
    }
    const siteSegment = HAXCMS.cleanTitle(decoded, false);
    return resolveContainedPath(sitesRoot, siteSegment + "/index.html");
  }
  /**
   * Clean up a title / sanitize the input string for file system usage
   */
  cleanTitle(value, stripPage = true) {
    // Security (path traversal): "./", "../" and "." never survive; only
    // Unicode letters, digits, "_", "-" and "/" remain, never at either end;
    // empty becomes "blank". Same rule as HAXCMS::cleanTitle in haxcms-php
    // (see slugRules.js)
    return cleanTitleRule(value, stripPage);
  }
  /**
   * Validate that a request token is accurate
   */
  validateRequestToken(token = null, value = "", query = {}) {
    if (
      this.isCLI() ||
      (this.HAXCMS_DISABLE_JWT_CHECKS && !this.isProductionRuntime())
    ) {
      return true;
    }
    // default token is POST
    if (token == null && query["token"]) {
      token = query["token"];
    }
    if (token != null) {
      if (this.safeStringCompare(this.getRequestToken(value), String(token))) {
        return true;
      }
    }
    return false;
  }
  /**
   * Get the active user name based on the session
   * or the super user if the session is not set
   */
  getActiveUserName() {
    if (this.user.name != null && this.user.name != "") {
      return this.user.name;
    } else if (this.superUser.name) {
      return this.superUser.name;
    }
  }
  /**
   * Security (SEC-SESSION): true when HAXiam multi-tenant mode is enabled
   * (config.iam). All IAM-only checks below are no-ops otherwise, so the
   * default self-hosted / single-site behaviour is unchanged.
   */
  isIAMEnabled() {
    return !!(this.config && this.config.iam);
  }
  /**
   * Resolve IAM path username from the request path (/<username>/system/api/...).
   * Port of PHP getRequestPathUserName (HAXCMS.php).
   */
  getRequestPathUserName(req = null) {
    let rawPath = "";
    if (req && typeof req.originalUrl === "string" && req.originalUrl !== "") {
      rawPath = req.originalUrl;
    } else if (req && typeof req.url === "string") {
      rawPath = req.url;
    }
    if (rawPath === "") {
      return null;
    }
    let pathOnly = rawPath.split("?")[0].split("#")[0];
    if (pathOnly === "") {
      return null;
    }
    const basePath = String(this.basePath || "").trim();
    if (basePath !== "" && basePath !== "/") {
      const normalizedBase = "/" + trimSlashes(basePath);
      if (pathOnly.indexOf(normalizedBase) === 0) {
        pathOnly = pathOnly.substring(normalizedBase.length);
      }
    }
    const segments = trimSlashes(pathOnly).split("/");
    if (!segments.length || segments[0] === "") {
      return null;
    }
    // non-IAM routes like /system/api/* do not include a tenant user segment
    if (segments[0] === "system") {
      return null;
    }
    return this.generateMachineName(segments[0]);
  }
  /**
   * Resolve the active IAM tenant username from the loaded root path, falling
   * back to the request path. Port of PHP getIAMTenantUserName.
   */
  getIAMTenantUserName(req = null) {
    if (!this.isIAMEnabled()) {
      return null;
    }
    const root = String(this.HAXCMS_ROOT || "").replace(/\\/g, "/");
    const match = root.match(/\/users\/([^/]+)/);
    if (match && match[1]) {
      return this.generateMachineName(match[1]);
    }
    return this.getRequestPathUserName(req);
  }
  /**
   * Security (SEC-SESSION): validate IAM authorization by binding the
   * authenticated principal to the resolved IAM tenant identity. Port of PHP
   * validateIAMRouteAuthorization. Returns { allowed, status, message }.
   * Non-IAM deployments always get { allowed: true }.
   */
  validateIAMRouteAuthorization(requireAuthenticatedUser = true, req = null) {
    const allow = { allowed: true, status: 200, message: "" };
    const deny = { allowed: false, status: 403, message: "Access denied" };
    if (!this.isIAMEnabled()) {
      return allow;
    }
    const tenantUser = this.getIAMTenantUserName(req);
    const pathUser = this.getRequestPathUserName(req);
    // If both are present they must agree. In a space served on its own
    // (HAXCMS_ROOT is users/<name>) a site's address starts with the sites
    // folder, which names no one: the space's own name is what counts.
    const ownSpace = /\/users\/[^/]+/.test(
      String(this.HAXCMS_ROOT || "").replace(/\\/g, "/"),
    );
    const sitesFolder =
      pathUser === "sites" ||
      pathUser === this.generateMachineName(String(this.sitesDirectory || ""));
    if (
      tenantUser &&
      pathUser &&
      tenantUser !== pathUser &&
      !(ownSpace && sitesFolder)
    ) {
      return deny;
    }
    const rawAuthenticated = this.getRequestAuthenticatedUserName(req);
    const authenticatedUser = rawAuthenticated
      ? this.generateMachineName(rawAuthenticated)
      : "";
    if (requireAuthenticatedUser && authenticatedUser === "") {
      return deny;
    }
    if (
      tenantUser &&
      (authenticatedUser === "" || authenticatedUser !== tenantUser)
    ) {
      return deny;
    }
    return allow;
  }
  /**
   * Security (SEC-ROUTE), PHP parity: object-level
   * authorization on a named site. Port of PHP userCanAccessSite.
   * - Non-IAM: any authenticated user can access any existing site.
   * - HAXiam: the site must exist within the authenticated user's sites
   *   directory (a real directory = owned, a symlink = shared).
   */
  async userCanAccessSite(siteName, req = null) {
    if (typeof siteName !== "string" || siteName.trim() === "") {
      return false;
    }
    let site = false;
    try {
      site = await this.loadSite(siteName);
    } catch {
      site = false;
    }
    if (
      !site ||
      !site.manifest ||
      !site.manifest.metadata ||
      !site.manifest.metadata.site ||
      !site.manifest.metadata.site.name
    ) {
      return false;
    }
    if (!this.isIAMEnabled()) {
      return true;
    }
    const rawUser = req ? this.getRequestAuthenticatedUserName(req) : "";
    const activeUser = rawUser ? this.generateMachineName(rawUser) : "";
    if (activeUser === "") {
      return false;
    }
    const siteMachineName = String(site.manifest.metadata.site.name);
    const root = String(this.HAXCMS_ROOT || "").replace(/\\/g, "/");
    const escapedUser = activeUser.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // HAXCMS_ROOT already scoped to the active user (site-scoped route in IAM)
    if (new RegExp("/users/" + escapedUser + "(/|$)").test(root)) {
      return true;
    }
    const candidates = [
      "/var/www/sites/" + activeUser + "/sites/" + siteMachineName,
    ];
    if (/\/users\/[^/]+/.test(root)) {
      const userRoot = root
        .replace(/\/users\/[^/]+/, "/users/" + activeUser)
        .replace(/\/+$/, "");
      candidates.push(
        userRoot +
          "/" +
          trimSlashes(String(this.sitesDirectory)) +
          "/" +
          siteMachineName,
      );
    }
    for (let i = 0; i < candidates.length; i++) {
      if (fs.existsSync(candidates[i])) {
        return true;
      }
    }
    return false;
  }
  getRequestToken(value = "") {
    // Security (SEC-SESSION), PHP parity: domain-separated key. JWTs are signed with
    // privateKey + salt directly; request tokens use a key derived from it
    // (hex HMAC-SHA256 of 'haxcms-request-token') so the same secret never
    // MACs two different kinds of message. Mirrors PHP getRequestToken.
    const requestTokenKey = crypto
      .createHmac("sha256", String(this.privateKey) + String(this.salt))
      .update("haxcms-request-token")
      .digest("hex");
    return this.hmacBase64(String(value), requestTokenKey);
  }
  hmacBase64(data, key) {
    return crypto
      .createHmac("sha256", key)
      .update(data)
      .digest("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  }
  /**
   * load form and spitting out HAXschema + values in our standard transmission method
   */
  async loadForm(form_id, context = []) {
    let fields = {};
    let value = {};
    // @todo add future support for dependency injection as far as allowed forms
    if (typeof this[form_id + "Form"] === "function") {
      fields = await this[form_id + "Form"](context);
    } else {
      fields = {
        status: 500,
        data: { message: form_id + " does not exist" },
      };
    }
    if (typeof this[form_id + "Value"] === "function") {
      value = await this[form_id + "Value"](context);
    }
    // ensure values are set for the hidden internal fields
    value.haxcms_form_id = form_id;
    value.haxcms_form_token = this.getRequestToken(form_id);
    return {
      fields: fields,
      value: value,
    };
  }
  /**
   * Process the form submission data
   */
  async processForm(form_id, params, context = []) {
    // strict-mode fix: these were undeclared (class bodies are strict)
    // make sure we have the original value / key pairs for the form
    if (this[form_id + "Value"]) {
      await this[form_id + "Value"](context);
    }
  }
  /**
   * Magic function that will convert foo.bar.zzz into obj.foo.bar.zzz with look up.
   */
  deepObjectLookUp(obj, path) {
    let thing = String(path).split("-");
    // while exists, pop off key and expand deeper in value assessment
    let current = obj;
    while (thing.length > 0) {
      let key = thing.shift();
      if (typeof current !== "undefined" && key) {
        current = current[key];
      }
    }
    return current;
  }

  /**
   * Return the form for the siteSettings
   */
  async siteSettingsForm(context) {
    await this.loadSite(context["site"]["name"]);
    return this.config.site.fields;
  }
  /**
   * Return the form for the siteSettings
   */
  async siteSettingsValue(context) {
    let site = await this.loadSite(context["site"]["name"]);
    // passing in as JSON for sanity
    let jsonResponse = JSON.parse(`{
        "manifest": {
          "site": {
            "manifest-title": null,
            "manifest-description": null,
            "manifest-metadata-site-homePageId": null,
            "manifest-metadata-site-domain": null,
            "manifest-metadata-site-tags": null,
            "manifest-metadata-site-logo": null
          },
          "theme": {
            "manifest-metadata-theme-element": null,
            "manifest-metadata-theme-variables-image": null,
            "manifest-metadata-theme-variables-imageAlt": null,
            "manifest-metadata-theme-variables-imageLink": null,
            "manifest-metadata-theme-variables-hexCode": null,
            "manifest-metadata-theme-variables-cssVariable": null,
            "manifest-metadata-theme-variables-palette": null,
            "manifest-metadata-theme-variables-icon": null,
            "manifest-metadata-theme-designSystem": null
          },
          "author": {
            "manifest-license": null,
            "manifest-metadata-author-image": null,
            "manifest-metadata-author-name": null,
            "manifest-metadata-author-email": null,
            "manifest-metadata-author-socialLink": null
          },
          "seo": {
            "manifest-metadata-site-settings-private": null,
            "manifest-metadata-site-settings-canonical": true,
            "manifest-metadata-site-settings-lang": null,
            "manifest-metadata-site-settings-pathauto": null,
            "manifest-metadata-site-settings-publishPagesOn": true,
            "manifest-metadata-site-settings-sw": null,
            "manifest-metadata-site-settings-forceUpgrade": null,
            "manifest-metadata-site-settings-pageCache": null,
            "manifest-metadata-site-settings-gaID": null
          }
        }
      }`);
    // this will process the form values and engineer them out of
    // the manifest based on key location to value found there (if any)
    return this.populateManifestValues(site, jsonResponse);
  }
  /**
   * Populate values based on the structure of the form schema values
   * established previously. This REQUIRES that the key in the end
   * is a string in the form of "manifest-what-ever-value-this-needs"
   * which it then takes ANY structure and recursively populates it
   * with the appropriate values to match
   */
  populateManifestValues(site, manifestKeys) {
    for (var key in manifestKeys) {
      let value = manifestKeys[key];
      // cascade of our methodology for building out forms
      // which peg to the internal workings of JSON outline schema
      // while still being presented in a visually agnostic manner
      // this is some crazy S..
      // test if we have deeper items to traverse at this level

      if (
        typeof value !== "string" &&
        typeof value !== "boolean" &&
        value &&
        Object.keys(value).length > 0
      ) {
        manifestKeys[key] = this.populateManifestValues(site, value);
      } else if (typeof key === "string") {
        let lookup = this.deepObjectLookUp(site, key);
        if (lookup || lookup === "" || lookup === false) {
          manifestKeys[key] = lookup;
        }
      }
    }
    // @todo needs to not be a hack :p
    if (manifestKeys["manifest-metadata-theme-variables-cssVariable"]) {
      manifestKeys["manifest-metadata-theme-variables-cssVariable"] =
        manifestKeys["manifest-metadata-theme-variables-cssVariable"]
          .replace("-7", "")
          .replace("--simple-colors-default-theme-", "");
    }
    return manifestKeys;
  }
  /**
   * Get input method for HAXSchema based on a data type
   * @var type [string]
   */
  getInputMethod(type = null) {
    switch (type) {
      case "string":
        return "textfield";
      case "number":
        return "number";
      case "date":
        return "datepicker";
      case "boolean":
        return "boolean";
      default:
        return "textfield";
    }
  }
  /**
   * Get the current version number
   */
  async getHAXCMSVersion() {
    let version = null;
    if (!version) {
      const versionFilePaths = [
        path.join(__dirname, "/../.version"),
        path.join(__dirname, "/../public", "VERSION.txt"),
      ];
      for (let i = 0; i < versionFilePaths.length; i++) {
        const versionFilePath = versionFilePaths[i];
        if (!fs.existsSync(versionFilePath)) {
          continue;
        }
        let vFile = await fs.readFileSync(
          versionFilePath,
          { encoding: "utf8", flag: "r" },
          "utf8",
        );
        if (vFile && vFile.trim() !== "") {
          return vFile.trim();
        }
      }
    }
    // an install with no version file answers the version its package.json
    // carries, never null (haxcms-php does the same)
    try {
      const pkg = JSON.parse(
        fs.readFileSync(path.join(__dirname, "/../../package.json"), "utf8"),
      );
      if (pkg && typeof pkg.version === "string" && pkg.version !== "") {
        version = pkg.version;
      }
    } catch {
      version = null;
    }
    return version;
  }
  /**
   * Load theme location data as mix of config and system
   */
  getThemes() {
    return this.config.themes;
  }
  /**
   * Build valid JSON Schema for the config we have knowledge of
   */
  getConfigSchema() {
    // strict-mode fix: schema/publishing/props/hax/apiDocs were undeclared
    // and HAXAppStoreService was never required in this module
    const HAXAppStoreService = require("./HAXAppStoreService.js");
    const schema = {};
    schema["schema"] = "http://json-schema.org/schema#";
    schema.title = "HAXCMS Config";
    schema.type = "object";
    schema.properties = {};
    schema.properties.publishing = {};
    schema.properties.publishing.title = "Publishing settings";
    schema.properties.publishing.type = "object";
    schema.properties.publishing.properties = {};
    schema.properties.apis = {};
    schema.properties.apis.title = "API Connectivity";
    schema.properties.apis.type = "object";
    schema.properties.apis.properties = {};
    // establish some defaults if nothing set internally
    const publishing = {
      vendor: {
        name: "Vendor",
        description: "Name for this provided (github currently supported)",
        value: "github",
      },
      branch: {
        name: "Branch",
        description: "Project code branch (like master or gh-pages)",
        value: "gh-pages",
      },
      url: {
        name: "Repo url",
        description:
          "Base address / organization that new sites will be saved under",
        value: "git@github.com:elmsln",
      },
      user: {
        name: "User / Org",
        description: "User name or organization to publish to",
        value: "",
      },
      email: {
        name: "Email",
        description: "Email address of your github account",
        value: "",
      },
      pass: {
        name: "Password",
        description:
          "Only use this if you want to automate SSH key setup. This is not stored",
        value: "",
      },
    };
    // publishing
    for (var key in publishing) {
      let value = publishing[key];
      let props = {};
      props.title = value["name"];
      props.type = "string";
      if (this.config.site.git[key]) {
        props.value = this.config.site.git[key];
      } else {
        props.value = value["value"];
      }
      props.component = {};
      props.component.name = "paper-input";
      props.component.valueProperty = "value";
      props.component.slot =
        '<div slot="suffix">' + value["description"] + "</div>";
      if (key == "pass") {
        props.component.attributes = {};
        props.component.attributes.type = "password";
      }
      if (key == "pass" && this.config.site.git.user) {
        // keep moving but if we already have a user name we don't need this
        // we only ask for a password on the very first run through
        schema.properties.publishing.properties.user.component.slot =
          '<div slot="suffix">Set, to change this manually edit config/config.json.</div>';
        schema.properties.publishing.properties.user.component.attributes = {};
        schema.properties.publishing.properties.user.component.attributes.disabled =
          "disabled";
        schema.properties.publishing.properties.email.component.attributes = {};
        schema.properties.publishing.properties.email.component.attributes.disabled =
          "disabled";
        schema.properties.publishing.properties.email.component.slot =
          '<div slot="suffix">Set, to change this manually edit config/config.json.</div>';
      } else {
        schema.properties.publishing.properties[key] = props;
      }
    }
    // API keys
    const hax = new HAXAppStoreService();
    const apiDocs = hax.baseSupportedApps();
    for (let key in apiDocs) {
      let props = {};
      props.title = key;
      props.type = "string";
      // if we have this value loaded internally then set it
      if (this.config.appStore.apiKeys[key]) {
        props.value = this.config.appStore.apiKeys[key];
      }
      props.component = {};
      // look for our documentation object name
      if (apiDocs[key]) {
        props.title = apiDocs[key]["name"];
        props.component.slot =
          '<div slot="suffix"><a href="' +
          apiDocs[key]["docs"] +
          '" target="_blank">See ' +
          props.title +
          " developer docs.</a></div>";
      }
      props.component.name = "paper-input";
      props.component.valueProperty = "value";
      schema.properties.apis.properties[key] = props;
    }
    return schema;
  }
  /**
   * Set and validate config
   */
  setUserData(values) {
    // only support user picture for the moment
    if (values.userPicture) {
      this.userData.userPicture = values.userPicture;
    }
    this.saveUserDataFile();
  }
  /**
   * Write configuration to the config file
   */
  async saveUserDataFile() {
    return await fs.writeFileSync(
      this.configDirectory + "/userData.json",
      JSON.stringify(this.userData, null, 2),
    );
  }
  /**
   * Write configuration to the config file
   */
  async saveConfigFile() {
    return await fs.writeFileSync(
      this.configDirectory + "/config.json",
      JSON.stringify(this.config, null, 2),
    );
  }
  /**
   * get SSH Key that was created during install
   */
  getSSHKey() {
    return false;
  }
  // removed html_to_obj()/element_to_obj(): unported PHP (DOMDocument,
  // mb_convert_encoding, XML_TEXT_NODE) that could never run in Node and had
  // no callers; they also assigned undeclared globals (strict-mode errors).
  /**
   * parse attributes out of an HTML tag in a safer manner
   */
  parse_attributes(attr) {
    let atList = [];
    const matches = matchAttributes(attr);
    for (var i in matches) {
      if (matches[i][3]) atList[matches[i][3]] = null;
      else atList[matches[i][1]] = matches[i][2];
    }
    return atList;
  }
  /**
   * Helper for parsing out and returning page-break's in a body of content
   * to help support HAX multi-page editing / outlining capabilities
   */
  pageBreakParser(body = "<page-break></page-break>") {
    body += '<page-break fakeendcap="fakeendcap"></page-break>';
    let pageData = [];
    // match all pages + content (linear scan, see linearText.js)
    const matches = findPageBreakSections(body);
    for (var i in matches) {
      // expand bare boolean attributes (published, locked) wherever they
      // sit in the tag, but never inside a quoted value such as a title,
      // and never when a value follows (published = "" stays as written)
      let attrText = matches[i].attributes.replace(
        /("[^"]*")|(\s)(published|locked)(?!\s*=)(?=\s|\/|$)/g,
        (match, quoted, space, name) => {
          return quoted ? quoted : space + name + '="' + name + '"';
        },
      );
      let content = "<div " + attrText + "></div>";
      let attrs = this.parse_attributes(content);
      pageData[i] = {
        content: matches[i].content,
        // this assumes that the attributes are well formed; make sure front end did this
        // even for boolean attributes
        attributes: attrs,
      };
    }
    return pageData;
  }
  /**
   * Generate a valid HAX App store specification schema for connecting to this site via JSON.
   */
  siteConnectionJSON(siteToken = "", siteName = "", req = currentRequest()) {
    const origin = this.getRequestOrigin(req);
    const isMultisite = this.servesMultisite();
    const normalizedSiteName = String(siteName || "").trim();
    let browseEndPoint = "x/api/v1/files";
    if (isMultisite && normalizedSiteName !== "") {
      browseEndPoint =
        this.sitesDirectory +
        "/" +
        encodeURIComponent(normalizedSiteName) +
        "/x/api/v1/files";
    }
    return {
      details: {
        title: "Local files",
        // marks the site's own file store for the editor (the tray's Files
        // view, uploads, Merlin's media search order); haxcms-php sends it too
        siteFiles: true,
        icon: "perm-media",
        color: "light-blue",
        author: "HAXCMS",
        description: "HAXCMS integration for HAX",
        tags: ["media", "hax"],
      },
      connection: {
        protocol: origin.protocol,
        url: origin.domain + this.basePath,
        headers: {
          "X-HAXCMS-Site-Token": siteToken,
        },
        operations: {
          browse: {
            method: "GET",
            endPoint: browseEndPoint,
            pagination: {
              style: "link",
              props: {
                first: "page.first",
                next: "page.next",
                previous: "page.previous",
                last: "page.last",
              },
            },
            search: {
              filename: {
                title: "File name",
                type: "string",
              },
            },
            data: {
              __HAXAPPENDUPLOADENDPOINT__: true,
            },
            resultMap: {
              defaultGizmoType: "image",
              items: "data.files",
              preview: {
                title: "name",
                details: "mimetype",
                image: "fullUrl",
                id: "uuid",
              },
              gizmo: {
                source: "url",
                id: "uuid",
                title: "name",
                mimetype: "mimetype",
              },
            },
          },
          add: {
            method: "POST",
            endPoint: browseEndPoint,
            acceptsGizmoTypes: [
              "audio",
              "image",
              "gif",
              "video",
              "pdf",
              "csv",
              "svg",
              "markdown",
              "html",
              "document",
              "archive",
              "pptx",
              "*",
            ],
            resultMap: {
              item: "data.file",
              defaultGizmoType: "image",
              gizmo: {
                source: "url",
                id: "uuid",
              },
            },
          },
        },
      },
    };
  }
  /**
   * Return the active URI if it exists
   */
  getURI() {
    if (HAXCMS && HAXCMS.request_url && HAXCMS.request_url.href) {
      return HAXCMS.request_url.href;
    }
    return "";
  }
  /**
   * The current request's host as https://host (port included), resolved by
   * resolveTrustedHost; "" outside a request. Used for the absolute URLs in
   * managed files and feeds of a site without metadata.site.domain. Same
   * host as haxcms-php HAXCMS::getDomain (haxtheweb/issues#3394).
   */
  /**
   * Protocol and host (port included) a request reached this server on,
   * from resolveTrustedProtocol / resolveTrustedHost, for absolute URLs the
   * browser calls back on (the app store upload connection, OpenAPI
   * servers). Defaults to the current request. Falls back to this.protocol /
   * this.domain outside a request (CLI) or when no host resolves. Same as
   * haxcms-php, whose domain is each request's Host, so a site served on a
   * port other than 80 uploads to that port.
   */
  getRequestOrigin(req = currentRequest()) {
    if (req) {
      const host = this.resolveTrustedHost(req);
      if (host !== "") {
        return { protocol: this.resolveTrustedProtocol(req), domain: host };
      }
    }
    return { protocol: this.protocol, domain: this.domain };
  }
  getDomain() {
    const req = currentRequest();
    if (!req) {
      return "";
    }
    const host = this.resolveTrustedHost(req);
    return host ? "https://" + host : "";
  }
  /**
   * Load wc-registry.json relative to the site in question
   */
  getWCRegistryJson(site, base = "./") {
    let wcMap = {};
    let wcPath = null;
    let wcPathCandidates = [];
    // need to make the request relative to site
    if (base == "./") {
      if (site && site.siteDirectory) {
        wcPathCandidates.push(
          path.join(site.siteDirectory, "wc-registry.json"),
        );
      }
      // legacy expectation in project root
      wcPathCandidates.push(path.join(HAXCMS_ROOT, "wc-registry.json"));
      // repo-local location used in haxcms-nodejs
      wcPathCandidates.push(
        path.join(HAXCMS_ROOT, "src/public/wc-registry.json"),
      );
      // fallback relative to this file for edge runtime roots
      wcPathCandidates.push(path.join(__dirname, "../public/wc-registry.json"));
    } else {
      wcPathCandidates.push(path.join(base, "wc-registry.json"));
    }
    for (const candidatePath of wcPathCandidates) {
      if (fs.existsSync(candidatePath)) {
        wcPath = candidatePath;
        break;
      }
    }
    // support private IP space which will block this ever going through
    if (!process.env.IAM_PRIVATE_ADDRESS_SPACE && wcPath) {
      try {
        wcMap = readJsonFileCached(wcPath);
      } catch {
        wcMap = {};
      }
    }
    return wcMap;
  }
  /**
   * Load wc-registry-graph.json relative to the site in question.
   *
   * Build artifact emitted by the ubiquity gulp `wc-autoloader` task; maps
   * every module path to an index and stores the static-import adjacency
   * so backends can emit accurate, capped modulepreload hints.
   * { paths: [...], adj: {"idx": [impIdx,...]}, tags: {"tagName": entryIdx} }.
   * NOT fetched by the browser. Mirrors the PHP getWCRegistryGraphJson.
   */
  getWCRegistryGraphJson(site, base = "./") {
    let graph = {};
    let gPath = null;
    let gPathCandidates = [];
    if (base == "./") {
      if (site && site.siteDirectory) {
        gPathCandidates.push(
          path.join(site.siteDirectory, "wc-registry-graph.json"),
        );
      }
      gPathCandidates.push(path.join(HAXCMS_ROOT, "wc-registry-graph.json"));
      gPathCandidates.push(
        path.join(HAXCMS_ROOT, "src/public/wc-registry-graph.json"),
      );
      gPathCandidates.push(
        path.join(__dirname, "../public/wc-registry-graph.json"),
      );
    } else {
      gPathCandidates.push(path.join(base, "wc-registry-graph.json"));
    }
    for (const candidatePath of gPathCandidates) {
      if (fs.existsSync(candidatePath)) {
        gPath = candidatePath;
        break;
      }
    }
    if (!process.env.IAM_PRIVATE_ADDRESS_SPACE && gPath) {
      try {
        graph = readJsonFileCached(gPath);
      } catch {
        graph = {};
      }
    }
    return graph;
  }
  /**
   * Build the ordered, deduped list of registry-relative module paths to
   * modulepreload for the render-critical shell + active theme.
   *
   * Caps at cap links (default 12) and depth <= 2 (entries + their direct
   * imports), per Google/web.dev guidance. Falls back to the fixed shell
   * entry list when the graph artifact is absent (older CDN builds / older
   * backends), so graceful degradation is automatic. Mirrors PHP helper.
   *
   * @return string[] registry-relative paths (e.g. "@haxtheweb/.../x.js")
   */
  buildShellModulepreloadPaths(site, base = "./", themePath = "", cap = 12) {
    const shellEntries = [
      "@haxtheweb/wc-autoload/wc-autoload.js",
      "@haxtheweb/dynamic-import-registry/dynamic-import-registry.js",
      "@haxtheweb/haxcms-elements/lib/core/haxcms-site-builder.js",
      "@haxtheweb/haxcms-elements/lib/core/haxcms-site-store.js",
      "@haxtheweb/haxcms-elements/lib/core/haxcms-site-router.js",
      "@haxtheweb/haxcms-elements/lib/core/HAXCMSThemeWiring.js",
      "@haxtheweb/haxcms-elements/lib/core/HAXCMSLitElementTheme.js",
    ];
    if (themePath) {
      themePath = String(themePath);
      // only registry-relative theme paths (e.g. "@haxtheweb/...") belong in
      // this list; custom theme paths (./custom/build/custom.es6.js) are
      // site-relative and must never gain the build/es6/node_modules/ prefix
      if (themePath.charAt(0) === "@" && !shellEntries.includes(themePath)) {
        shellEntries.push(themePath);
      }
    }
    const graph = this.getWCRegistryGraphJson(site, base);
    // graceful degradation: no graph artifact -> fixed shell list as before
    if (!graph || !graph.paths || !graph.adj) {
      return shellEntries;
    }
    const paths = graph.paths;
    const adj = graph.adj;
    const pathToIdx = {};
    for (let i = 0; i < paths.length; i++) {
      pathToIdx[String(paths[i])] = i;
    }
    const result = [];
    const seen = {};
    // depth 1: entries in prioritized order (entry > all)
    for (const e of shellEntries) {
      const es = String(e);
      if (!seen[es]) {
        seen[es] = true;
        result.push(es);
      }
    }
    // depth 1: direct imports of entries, deduped, until cap. shared core
    // (lit/DDD/mobx) surfaces first since the earliest entries import it,
    // matching "entry > shared core > deps" priority without a sharedness pass
    for (const e of shellEntries) {
      if (result.length >= cap) {
        break;
      }
      const es = String(e);
      if (pathToIdx[es] !== undefined) {
        const idx = String(pathToIdx[es]);
        const imports = adj[idx];
        if (Array.isArray(imports)) {
          for (let j = 0; j < imports.length; j++) {
            if (result.length >= cap) {
              break;
            }
            const impIdx = imports[j];
            const impPath =
              paths[impIdx] !== undefined ? String(paths[impIdx]) : "";
            if (impPath && !seen[impPath]) {
              seen[impPath] = true;
              result.push(impPath);
            }
          }
        }
      }
    }
    return result;
  }
  /**
   * Resolve a content tag name to its registry-relative entry path via the
   * flat wc-registry.json. Returns false when the tag is not registered.
   * Mirrors PHP getContentTagPath so getSiteMetadata can dedup content-tag
   * preloads against the shell set without re-reading the registry.
   */
  getContentTagPath(site, base, tag) {
    const wcMap = this.getWCRegistryJson(site, base);
    tag = String(tag);
    if (wcMap && wcMap[tag]) {
      return String(wcMap[tag]);
    }
    return false;
  }
  /**
   * Test and ensure the name being returned is a location currently unused
   */
  getUniqueName(name) {
    let location = name;
    let loop = 0;
    const original = location;
    while (
      fs.existsSync(this.HAXCMS_ROOT + this.sitesDirectory + "/" + location)
    ) {
      loop++;
      location = original + "-" + loop;
    }
    return location;
  }
  /**
   * Validate a JTW during POST
   */
  validateJWT(req, _res) {
    if (
      this.isCLI() ||
      (this.HAXCMS_DISABLE_JWT_CHECKS && !this.isProductionRuntime())
    ) {
      return true;
    }
    var request = false;
    if (
      req &&
      req.headers &&
      typeof req.headers.authorization === "string" &&
      req.headers.authorization.trim() !== ""
    ) {
      const authorizationHeader = req.headers.authorization.trim();
      if (authorizationHeader.toLowerCase().indexOf("bearer ") === 0) {
        request = this.decodeJWT(authorizationHeader.substring(7).trim());
      }
    }
    // if we were able to find a valid JWT in that mess, try and validate it
    if (
      request != false &&
      request.id &&
      // Security (SEC-SESSION), PHP parity: constant-time, type-strict compare.
      typeof request.id === "string" &&
      this.safeStringCompare(this.getRequestToken("user"), request.id) &&
      request.user &&
      this.validateUser(request.user)
    ) {
      return true;
    }
    return false;
  }
  /**
   * Get user's JWT
   */
  getJWT(name = null) {
    let token = {};
    token["id"] = this.getRequestToken("user");
    let n = Math.floor(Date.now() / 1000);
    // used at time
    token["iat"] = n;
    // expiration time, 15 minutes
    token["exp"] = n + 15 * 60;
    // if the user was supplied then add to token, if not it's relatively worthless but oh well :)
    if (name) {
      token["user"] = name;
    }
    return JWT.sign(token, this.privateKey + this.salt);
  }
  /**
   * Decode the JWT to ensure accuracy, return false if an error happens
   */
  decodeJWT(key) {
    // if it can decode, it'll be an object, otherwise it's false
    try {
      // Security (SEC-SESSION), PHP parity: clockTolerance gives 60s leeway on exp/nbf
      // so tokens issued near a boundary still validate. jsonwebtoken
      // validates exp/nbf automatically; the iat-in-future check below mirrors
      // PHP's validateAccessTokenClaims (HAXCMS.php:1793-1820).
      var decoded = JWT.verify(key, this.privateKey + this.salt, {
        algorithms: ["HS256"],
        clockTolerance: 60,
      });
      if (decoded && decoded.iat) {
        var now = Math.floor(Date.now() / 1000);
        if (now + 60 < decoded.iat) {
          return false;
        }
      }
      return decoded;
    } catch {
      return false;
    }
  }
  /**
   * Get user's Refresh Token.
   * Security (SEC-SESSION): when storeRefreshSession=true the token is given a
   * `family` (per login session) and `jti` (per issuance) and the jti hash is
   * recorded server-side so a stolen old refresh token can be invalidated by
   * the next rotation / logout. Mirrors PHP getRefreshToken/createRefreshSession.
   */
  getRefreshToken(name = null, storeRefreshSession = true) {
    let token = {};
    token["user"] = name;
    let n = Math.floor(Date.now() / 1000);
    token["iat"] = n;
    token["exp"] = n + REFRESH_TOKEN_LIFETIME_SECONDS;
    if (storeRefreshSession && name) {
      token["family"] = uuidv4();
      token["jti"] = uuidv4();
      let recorded = false;
      try {
        recorded = this.recordRefreshSession(
          name,
          token["family"],
          token["jti"],
          token["exp"],
        );
      } catch {
        recorded = false;
      }
      // Security (SEC-SESSION): family-bearing tokens are only accepted when
      // the store knows the family. If the store cannot be written (e.g. a
      // read-only config dir) fall back to a legacy no-family token so login
      // keeps working (stateless validation; logout writes a legacy tombstone
      // when it can).
      if (!recorded) {
        delete token["family"];
        delete token["jti"];
      }
    }
    return JWT.sign(token, this.refreshPrivateKey + this.salt);
  }
  /**
   * Decode the JWT to ensure accuracy, return false if an error happens
   */
  decodeRefreshToken(key) {
    // if it can decode, it'll be an object, otherwise it's false
    try {
      var decoded = JWT.verify(key, this.refreshPrivateKey + this.salt, {
        algorithms: ["HS256"],
        clockTolerance: 60,
      });
      if (decoded && decoded.iat) {
        var now = Math.floor(Date.now() / 1000);
        if (now + 60 < decoded.iat) {
          return false;
        }
      }
      return decoded;
    } catch {
      return false;
    }
  }
  /**
   * Validate a refresh JWT from cookie.
   * When endOnInvalid is true, this will send a 401 and clear the cookie
   * using the provided res object. When false it will simply return false
   * and let the caller decide what to do.
   */
  validateRefreshToken(endOnInvalid = true, req, res = null) {
    if (
      this.isCLI() ||
      (this.HAXCMS_DISABLE_JWT_CHECKS && !this.isProductionRuntime())
    ) {
      return true;
    }
    // get the refresh token from cookie
    let refreshToken = req.cookies["haxcms_refresh_token"];
    // if there isn't one then we have to bail
    if (!refreshToken) {
      if (endOnInvalid && res) {
        this.setRefreshTokenCookie(res, "", 1);
        res.sendStatus(401);
      }
      return false;
    }
    // if there is a refresh token then decode it
    let refreshTokenDecoded = this.decodeRefreshToken(refreshToken);
    let n = Math.floor(Date.now() / 1000);
    // validate the token
    // make sure token has issued and expiration dates
    if (refreshTokenDecoded.iat && refreshTokenDecoded.exp) {
      // issued at date is less than or equal to now
      if (refreshTokenDecoded.iat <= n) {
        // expiration date is greater than now
        if (n < refreshTokenDecoded.exp) {
          // it's valid
          return refreshTokenDecoded;
        }
      }
    }
    // kick back the end if it's invalid and we are asked to end here
    if (endOnInvalid && res) {
      this.setRefreshTokenCookie(res, "", 1);
      res.sendStatus(401);
    }
    return false;
  }
  /**
   * Security (SEC-SESSION), PHP parity: Secure flag decision for the refresh cookie.
   * TRUE when NODE_ENV=production, when the request is HTTPS (via
   * resolveTrustedProtocol, which only honours X-Forwarded-Proto behind a
   * configured trusted proxy), or when config.security.forceSecureCookie is
   * true. Plain-HTTP dev stays non-Secure so login keeps working there.
   * Mirrors PHP refreshCookieShouldBeSecure.
   */
  refreshCookieShouldBeSecure(req = null) {
    if (this.isProductionRuntime()) {
      return true;
    }
    if (req && this.resolveTrustedProtocol(req) === "https") {
      return true;
    }
    return !!(
      this.config &&
      this.config.security &&
      this.config.security.forceSecureCookie === true
    );
  }
  /**
   * Security (SEC-SESSION), PHP parity: centralized refresh-token cookie helper so Secure /
   * SameSite / HttpOnly / path flags are consistent across every set and
   * clear site (login, logout, refresh, validateRefreshToken clears).
   * Secure follows refreshCookieShouldBeSecure (production, HTTPS request,
   * or forceSecureCookie) so non-TLS dev still works. Express exposes the
   * request as res.req. Pass maxAge=1 to clear (expires immediately).
   * Mirrors PHP's single setRefreshTokenCookie.
   */
  setRefreshTokenCookie(res, value, maxAge) {
    if (!res || typeof res.cookie !== "function") {
      return;
    }
    var options = {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: this.refreshCookieShouldBeSecure(res.req || null),
    };
    if (typeof maxAge === "number") {
      options.maxAge = maxAge;
    }
    res.cookie("haxcms_refresh_token", value, options);
  }
  /**
   * Security (SEC-SESSION): refresh-session store. A
   * file-backed JSON under the protected _config/settings directory. Only
   * SHA-256 hashes of jti are stored, never raw token ids. This lets refresh
   * rotate the token (a stolen old copy dies on the legitimate user's next
   * refresh) and lets logout revoke a family server-side.
   *
   * Store shape (version 2, parity contract with PHP):
   *   {
   *     "version": 2,
   *     "users": {
   *       "<user>": {
   *         "families": {
   *           "<family>": { currentJtiHash, previousJtiHash, previousValidUntil, exp }   // live
   *           "<family>": { revoked: true, revokedAt, exp }                              // tombstone
   *         },
   *         "legacyRevokedAt": <unix>,   // optional: legacy (no-family) tokens with iat <= this are rejected
   *         "legacyRevokedExp": <unix>
   *       }
   *     }
   *   }
   * Families are tracked per login so several devices can be signed in at
   * once. Revocation writes a tombstone instead of deleting, so a revoked
   * (or never-recorded) family can never be re-seeded by presenting an old
   * token. The legacy v1 shape ({ <user>: { family, currentJtiHash, ... } })
   * is migrated on load so live sessions survive the upgrade.
   * Grace window: the immediately previous jti stays valid for
   * HAXCMS_REFRESH_GRACE_SECONDS so concurrent multi-tab refreshes don't
   * mutually invalidate.
   */
  getRefreshSessionsPath() {
    return path.join(this.configDirectory, "settings", "refreshSessions.json");
  }
  _hashJti(jti) {
    return crypto
      .createHash("sha256")
      .update(String(jti || ""))
      .digest("hex");
  }
  _isSafeRefreshStoreKey(key) {
    return (
      typeof key === "string" &&
      key !== "" &&
      key !== "__proto__" &&
      key !== "constructor" &&
      key !== "prototype"
    );
  }
  _emptyRefreshStore() {
    return { version: 2, users: {} };
  }
  // Normalize any parsed store (v1 or v2) into the v2 shape.
  _normalizeRefreshStore(parsed) {
    const store = this._emptyRefreshStore();
    if (!parsed || typeof parsed !== "object") {
      return store;
    }
    if (
      parsed.version === 2 &&
      parsed.users &&
      typeof parsed.users === "object"
    ) {
      const userKeys = Object.keys(parsed.users);
      for (let i = 0; i < userKeys.length; i++) {
        const userKey = userKeys[i];
        const userEntry = parsed.users[userKey];
        if (
          !this._isSafeRefreshStoreKey(userKey) ||
          !userEntry ||
          typeof userEntry !== "object"
        ) {
          continue;
        }
        const normalizedUser = { families: {} };
        const families =
          userEntry.families && typeof userEntry.families === "object"
            ? userEntry.families
            : {};
        const familyKeys = Object.keys(families);
        for (let j = 0; j < familyKeys.length; j++) {
          const familyKey = familyKeys[j];
          const familyEntry = families[familyKey];
          if (
            this._isSafeRefreshStoreKey(familyKey) &&
            familyEntry &&
            typeof familyEntry === "object"
          ) {
            normalizedUser.families[familyKey] = familyEntry;
          }
        }
        if (typeof userEntry.legacyRevokedAt === "number") {
          normalizedUser.legacyRevokedAt = userEntry.legacyRevokedAt;
          normalizedUser.legacyRevokedExp =
            Number(userEntry.legacyRevokedExp) || 0;
        }
        store.users[userKey] = normalizedUser;
      }
      return store;
    }
    // v1 migration: { <user>: { family, currentJtiHash, previousJtiHash, previousValidUntil, exp } }
    const legacyKeys = Object.keys(parsed);
    for (let i = 0; i < legacyKeys.length; i++) {
      const userKey = legacyKeys[i];
      const entry = parsed[userKey];
      if (
        !this._isSafeRefreshStoreKey(userKey) ||
        !entry ||
        typeof entry !== "object" ||
        !this._isSafeRefreshStoreKey(entry.family)
      ) {
        continue;
      }
      store.users[userKey] = { families: {} };
      store.users[userKey].families[entry.family] = {
        currentJtiHash: entry.currentJtiHash || null,
        previousJtiHash: entry.previousJtiHash || null,
        previousValidUntil: Number(entry.previousValidUntil) || 0,
        exp: Math.floor(Number(entry.exp) || 0),
      };
    }
    return store;
  }
  _loadRefreshSessions() {
    const storePath = this.getRefreshSessionsPath();
    try {
      if (!fs.existsSync(storePath)) {
        return this._emptyRefreshStore();
      }
      const raw = fs.readFileSync(storePath, { encoding: "utf8", flag: "r" });
      return this._normalizeRefreshStore(JSON.parse(raw));
    } catch {
      return this._emptyRefreshStore();
    }
  }
  // Returns true when the store was written, false on any failure.
  _saveRefreshSessions(sessions) {
    const storePath = this.getRefreshSessionsPath();
    try {
      const store = this._normalizeRefreshStore(sessions);
      const dir = path.dirname(storePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      // prune expired live entries AND expired tombstones before writing
      const now = Math.floor(Date.now() / 1000);
      const cleaned = this._emptyRefreshStore();
      const userKeys = Object.keys(store.users);
      for (let i = 0; i < userKeys.length; i++) {
        const userKey = userKeys[i];
        const userEntry = store.users[userKey];
        const keptUser = { families: {} };
        let keep = false;
        const familyKeys = Object.keys(userEntry.families);
        for (let j = 0; j < familyKeys.length; j++) {
          const familyEntry = userEntry.families[familyKeys[j]];
          if (
            familyEntry &&
            typeof familyEntry.exp === "number" &&
            familyEntry.exp > now
          ) {
            keptUser.families[familyKeys[j]] = familyEntry;
            keep = true;
          }
        }
        if (
          typeof userEntry.legacyRevokedAt === "number" &&
          Number(userEntry.legacyRevokedExp) > now
        ) {
          keptUser.legacyRevokedAt = userEntry.legacyRevokedAt;
          keptUser.legacyRevokedExp = Number(userEntry.legacyRevokedExp);
          keep = true;
        }
        if (keep) {
          cleaned.users[userKey] = keptUser;
        }
      }
      // the shared config adapter's atomic write (haxtheweb/issues#3467):
      // 0600 from the temp file's first byte, renamed over the store, so a
      // reader never sees half a file
      require("./ConfigStorage.js").writeFileAtomic(
        storePath,
        JSON.stringify(cleaned, null, 2),
        0o600,
        0o700,
      );
      return true;
    } catch {
      return false;
    }
  }
  // Tombstones outlive every refresh token the family could have issued:
  // any token in the family expires at most REFRESH_TOKEN_LIFETIME after now
  // (+60s clock tolerance used by decodeRefreshToken).
  _refreshTombstoneExp(existingExp = 0) {
    const now = Math.floor(Date.now() / 1000);
    return Math.max(
      Math.floor(Number(existingExp) || 0),
      now + REFRESH_TOKEN_LIFETIME_SECONDS + 60,
    );
  }
  _getRefreshUserEntry(store, user, create = false) {
    const key = String(user);
    if (!this._isSafeRefreshStoreKey(key)) {
      return null;
    }
    if (!Object.prototype.hasOwnProperty.call(store.users, key)) {
      if (!create) {
        return null;
      }
      store.users[key] = { families: {} };
    }
    return store.users[key];
  }
  /**
   * Record a new refresh session (called on login / institutional issuance).
   * Adds a live family for the user without touching the user's other
   * families (other devices stay signed in). Returns true when persisted.
   */
  recordRefreshSession(user, family, jti, exp) {
    if (
      !user ||
      !family ||
      !jti ||
      !this._isSafeRefreshStoreKey(String(family))
    ) {
      return false;
    }
    const store = this._loadRefreshSessions();
    const userEntry = this._getRefreshUserEntry(store, user, true);
    if (!userEntry) {
      return false;
    }
    userEntry.families[String(family)] = {
      currentJtiHash: this._hashJti(jti),
      previousJtiHash: null,
      previousValidUntil: 0,
      exp: Math.floor(Number(exp) || 0),
    };
    return this._saveRefreshSessions(store);
  }
  /**
   * Security (SEC-SESSION): pure (non-mutating) store check for a decoded
   * refresh token. Truth table (parity contract with PHP):
   *   - no family claim (legacy token):  accept, unless iat <= the user's
   *                                      legacyRevokedAt tombstone
   *   - family claim but no jti:         reject ('invalid')
   *   - family with no store entry:      reject ('no_entry')
   *   - family tombstoned:               reject ('revoked')
   *   - jti == current:                  accept
   *   - jti == previous within grace:    accept
   *   - any other jti:                   reject ('stale_jti'); callers
   *                                      tombstone the family
   * Returns { ok, reason, legacy }.
   */
  checkRefreshSession(decoded) {
    if (!decoded || typeof decoded !== "object" || !decoded.user) {
      return { ok: false, reason: "invalid", legacy: false };
    }
    const store = this._loadRefreshSessions();
    const userEntry = this._getRefreshUserEntry(store, decoded.user, false);
    const hasFamily =
      typeof decoded.family !== "undefined" &&
      decoded.family !== null &&
      decoded.family !== "";
    if (!hasFamily) {
      if (
        userEntry &&
        typeof userEntry.legacyRevokedAt === "number" &&
        (Number(decoded.iat) || 0) <= userEntry.legacyRevokedAt
      ) {
        return { ok: false, reason: "revoked", legacy: true };
      }
      return { ok: true, reason: "legacy", legacy: true };
    }
    if (
      typeof decoded.jti !== "string" ||
      decoded.jti === "" ||
      typeof decoded.family !== "string"
    ) {
      return { ok: false, reason: "invalid", legacy: false };
    }
    if (
      !userEntry ||
      !Object.prototype.hasOwnProperty.call(userEntry.families, decoded.family)
    ) {
      return { ok: false, reason: "no_entry", legacy: false };
    }
    const entry = userEntry.families[decoded.family];
    if (!entry || entry.revoked === true) {
      return { ok: false, reason: "revoked", legacy: false };
    }
    const now = Math.floor(Date.now() / 1000);
    const hash = this._hashJti(decoded.jti);
    if (entry.currentJtiHash === hash) {
      return { ok: true, reason: "current", legacy: false };
    }
    if (
      entry.previousJtiHash === hash &&
      now < (entry.previousValidUntil || 0)
    ) {
      return { ok: true, reason: "previous", legacy: false };
    }
    return { ok: false, reason: "stale_jti", legacy: false };
  }
  /**
   * Rotate a refresh session: validate family/jti against the store, then move
   * the current jti to previous (with a grace window) and record a new current.
   * Returns true if the rotation was accepted, false otherwise.
   * Security (SEC-SESSION): a missing store entry is NO LONGER accepted+seeded
   * (that made revocation a no-op); a stale/reused jti tombstones the family.
   * Legacy no-family tokens never reach this method — rotateRefreshTokenAndCookie
   * seeds a brand new family for them via recordRefreshSession.
   */
  rotateRefreshSession(user, family, oldJti, newJti, newExp) {
    if (!user || !family || !oldJti || !newJti) {
      return false;
    }
    const check = this.checkRefreshSession({
      user: user,
      family: String(family),
      jti: String(oldJti),
    });
    if (!check.ok) {
      if (check.reason === "stale_jti") {
        // possible token theft / replay of an older jti -> revoke the family
        this.revokeRefreshSession(user, String(family));
      }
      return false;
    }
    const store = this._loadRefreshSessions();
    const userEntry = this._getRefreshUserEntry(store, user, false);
    if (!userEntry || !userEntry.families[String(family)]) {
      return false;
    }
    const now = Math.floor(Date.now() / 1000);
    const next = userEntry.families[String(family)];
    const newHash = this._hashJti(newJti);
    // Security (SEC-SESSION): grace-path accept (the presented jti is the
    // PREVIOUS one, i.e. a sibling tab already rotated from it). Callers
    // derive newJti deterministically (successorJti), so the successor of
    // the previous jti IS the current jti: re-issue it and leave
    // current/previous untouched. Rotating again here would drop the jti the
    // sibling tab just received; if the browser kept that cookie, its next
    // refresh would be stale_jti and tombstone the whole family.
    if (check.reason === "previous" && next.currentJtiHash === newHash) {
      next.exp = Math.max(
        Math.floor(Number(next.exp) || 0),
        Math.floor(Number(newExp) || 0),
      );
      return this._saveRefreshSessions(store);
    }
    // normal rotation from the current jti (or a grace accept on a family
    // whose current jti was not derived deterministically, e.g. migrated
    // from the v1 store: fall back to a normal rotation)
    next.previousJtiHash = this._hashJti(oldJti);
    next.previousValidUntil = now + HAXCMS_REFRESH_GRACE_SECONDS;
    next.currentJtiHash = newHash;
    next.exp = Math.floor(Number(newExp) || 0);
    return this._saveRefreshSessions(store);
  }
  /**
   * Security (SEC-SESSION): deterministic successor of a jti within a family
   * (HMAC with the refresh signing key). Rotating from the same jti always
   * yields the same successor, so two tabs that refresh concurrently with
   * the same cookie both receive the SAME new jti and whichever Set-Cookie
   * the browser keeps stays valid.
   */
  successorJti(family, jti) {
    return crypto
      .createHmac("sha256", this.refreshPrivateKey + this.salt)
      .update("haxcms-refresh-successor:" + String(family) + ":" + String(jti))
      .digest("hex")
      .substring(0, 32);
  }
  /**
   * Revoke a refresh family (logout / theft detection). Writes a tombstone
   * rather than deleting, so the family can never be re-seeded. When no
   * family is given (legacy no-family token) a per-user legacy tombstone is
   * written instead: every legacy token issued up to now is rejected.
   * Best-effort.
   */
  revokeRefreshSession(user, family = null) {
    if (!user) {
      return;
    }
    const store = this._loadRefreshSessions();
    const userEntry = this._getRefreshUserEntry(store, user, true);
    if (!userEntry) {
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    if (family !== null && typeof family !== "undefined" && family !== "") {
      const familyKey = String(family);
      if (!this._isSafeRefreshStoreKey(familyKey)) {
        return;
      }
      const existing = userEntry.families[familyKey];
      userEntry.families[familyKey] = {
        revoked: true,
        revokedAt: now,
        exp: this._refreshTombstoneExp(existing && existing.exp),
      };
    } else {
      userEntry.legacyRevokedAt = now;
      userEntry.legacyRevokedExp = this._refreshTombstoneExp(
        userEntry.legacyRevokedExp,
      );
    }
    this._saveRefreshSessions(store);
  }
  /**
   * Security (SEC-SESSION): revoke EVERY refresh session of a user (sign out
   * everywhere). Every family currently in the store is tombstoned and a
   * legacy tombstone is written, so no refresh token issued up to now (with
   * or without a family claim) can mint another access token. Tokens issued
   * afterwards start new families and are unaffected. For callers that know
   * the user but not which family to revoke (e.g. a HAXiam logout running on
   * another host than the one holding the refresh cookie). Same store shape
   * as revokeRefreshSession (parity with PHP revokeAllRefreshSessions).
   * Best-effort.
   */
  revokeAllRefreshSessions(user) {
    if (!user) {
      return;
    }
    const store = this._loadRefreshSessions();
    const userEntry = this._getRefreshUserEntry(store, user, true);
    if (!userEntry) {
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    if (!userEntry.families || typeof userEntry.families !== "object") {
      userEntry.families = {};
    }
    for (const familyKey of Object.keys(userEntry.families)) {
      const existing = userEntry.families[familyKey];
      if (existing && existing.revoked === true) {
        continue;
      }
      userEntry.families[familyKey] = {
        revoked: true,
        revokedAt: now,
        exp: this._refreshTombstoneExp(existing && existing.exp),
      };
    }
    userEntry.legacyRevokedAt = now;
    userEntry.legacyRevokedExp = this._refreshTombstoneExp(
      userEntry.legacyRevokedExp,
    );
    this._saveRefreshSessions(store);
  }
  /**
   * Validate a refresh token's family/jti against the store WITHOUT rotating.
   * Used by connectionTest recovery and request authentication.
   * Security (SEC-SESSION): only legacy tokens with NO family claim are
   * accepted without a store entry (see checkRefreshSession truth table).
   */
  validateRefreshSession(user, family, jti, iat = 0) {
    return this.checkRefreshSession({
      user: user,
      family: family,
      jti: jti,
      iat: iat,
    }).ok;
  }
  /**
   * Issue a rotated refresh token + cookie for a validated decoded refresh
   * token, returning the new access JWT. Used by refreshAccessToken and
   * connectionTest recovery. On any rotation failure returns null so callers
   * can clear the cookie and 401. Legacy tokens (no family claim) that are not
   * tombstoned are upgraded into a brand new family.
   */
  rotateRefreshTokenAndCookie(res, decodedRefresh) {
    if (
      !decodedRefresh ||
      typeof decodedRefresh !== "object" ||
      !decodedRefresh.user
    ) {
      return null;
    }
    const user = decodedRefresh.user;
    const isLegacy =
      typeof decodedRefresh.family === "undefined" ||
      decodedRefresh.family === null ||
      decodedRefresh.family === "";
    // Generate a fresh jti + iat/exp for the rotated token. We build the
    // payload directly (not via getRefreshToken) so we preserve the existing
    // family and avoid recording a competing session entry.
    // Security (SEC-SESSION): family tokens rotate to a DETERMINISTIC
    // successor jti (see successorJti / rotateRefreshSession grace path);
    // legacy tokens start a new family with a random jti.
    const newJti = isLegacy
      ? uuidv4()
      : this.successorJti(decodedRefresh.family, decodedRefresh.jti);
    const newIat = Math.floor(Date.now() / 1000);
    const newExp = newIat + REFRESH_TOKEN_LIFETIME_SECONDS;
    let family = decodedRefresh.family;
    if (isLegacy) {
      const legacyCheck = this.checkRefreshSession(decodedRefresh);
      if (!legacyCheck.ok) {
        return null;
      }
      family = uuidv4();
      if (!this.recordRefreshSession(user, family, newJti, newExp)) {
        // store not writable: keep the session alive with another legacy
        // (no-family) token rather than logging the user out
        family = null;
      }
    } else {
      const ok = this.rotateRefreshSession(
        user,
        family,
        decodedRefresh.jti,
        newJti,
        newExp,
      );
      if (!ok) {
        return null;
      }
    }
    const payload = {
      user: user,
      iat: newIat,
      exp: newExp,
    };
    if (family) {
      payload.family = family;
      payload.jti = newJti;
    }
    const rotated = JWT.sign(payload, this.refreshPrivateKey + this.salt);
    this.setRefreshTokenCookie(
      res,
      rotated,
      REFRESH_TOKEN_LIFETIME_SECONDS * 1000,
    );
    return this.getJWT(user);
  }
  /**
   * Security (SEC-SESSION): config.security.requireSessionForRequestTokens,
   * overridable by env HAXCMS_REQUIRE_SESSION_FOR_REQUEST_TOKENS (truthy:
   * 1/true/yes; any other non-empty value means false).
   * Security (SEC-SESSION), PHP parity: default TRUE now that the front-end
   * (jwt-login / session-request-tokens.js) picks up the tokens returned by
   * login, refresh and connection-test, so anonymous connection-settings
   * callers no longer receive request tokens. Opt out with config false or a
   * falsy string (0/false/no/off), or a non-truthy env value.
   */
  getRequireSessionForRequestTokens() {
    const truthy = (value) =>
      ["1", "true", "yes"].indexOf(String(value).trim().toLowerCase()) !== -1;
    const envValue = process.env.HAXCMS_REQUIRE_SESSION_FOR_REQUEST_TOKENS;
    if (typeof envValue === "string" && envValue.trim() !== "") {
      return truthy(envValue);
    }
    if (this.config && this.config.security) {
      const configured = this.config.security.requireSessionForRequestTokens;
      if (configured === false) {
        return false;
      }
      if (typeof configured === "string") {
        return (
          ["0", "false", "no", "off"].indexOf(
            configured.trim().toLowerCase(),
          ) === -1
        );
      }
    }
    return true;
  }
  /**
   * Security (SEC-SESSION): should connection-settings include siteToken /
   * userToken (and the token header entries)? Evaluated in this order
   * (parity contract with PHP):
   *   1. Sec-Fetch-Site present and 'cross-site' or 'same-site' -> omit,
   *      whatever the flag says (blocks cross-site script inclusion of the
   *      JS payload).
   *   2. caller authenticated (valid bearer, or a refresh cookie that passes
   *      the session store check) -> include.
   *   3. requireSessionForRequestTokens is true (the default) -> omit;
   *      the front-end picks tokens up from login/refresh/connection-test.
   *   4. otherwise (explicit opt-out) -> include (legacy behaviour).
   * Returns { include, authenticatedUser, reason }.
   */
  shouldIncludeRequestTokens(req) {
    const fetchSite =
      req && req.headers && typeof req.headers["sec-fetch-site"] === "string"
        ? req.headers["sec-fetch-site"].trim().toLowerCase()
        : "";
    const authenticatedUser = this.getRequestAuthenticatedUserName(req);
    if (fetchSite === "cross-site" || fetchSite === "same-site") {
      return {
        include: false,
        authenticatedUser: authenticatedUser,
        reason: "sec-fetch-site",
      };
    }
    if (authenticatedUser !== "") {
      return {
        include: true,
        authenticatedUser: authenticatedUser,
        reason: "authenticated",
      };
    }
    if (this.getRequireSessionForRequestTokens()) {
      return {
        include: false,
        authenticatedUser: "",
        reason: "session-required",
      };
    }
    return {
      include: true,
      authenticatedUser: "",
      reason: "anonymous-allowed",
    };
  }
  /**
   * Security (SEC-SESSION): resolve the site context of a session request so
   * an authenticated session response can carry a fresh siteToken. Order:
   *   1. request body: site.name, then siteName
   *   2. query: siteName
   *   3. request path: <basePath><sitesDirectory>/<name>/...
   *   4. Referer path: <basePath><sitesDirectory>/<name>/... (path only)
   *   5. single-site context (cwd site.json metadata.site.name / name)
   * Returns '' when no site context is resolvable. Only machine-name-safe
   * values ([A-Za-z0-9_-]) are returned.
   */
  async resolveSessionSiteName(req) {
    const safe = (value) => {
      if (typeof value !== "string") {
        return "";
      }
      let v = value.trim();
      try {
        v = decodeURIComponent(v);
      } catch {
        // intentionally ignored
      }
      return /^[A-Za-z0-9_-]+$/.test(v) ? v : "";
    };
    if (req && req.body && typeof req.body === "object") {
      if (
        req.body.site &&
        typeof req.body.site === "object" &&
        safe(req.body.site.name)
      ) {
        return safe(req.body.site.name);
      }
      if (safe(req.body.siteName)) {
        return safe(req.body.siteName);
      }
    }
    if (
      req &&
      req.query &&
      typeof req.query === "object" &&
      safe(req.query.siteName)
    ) {
      return safe(req.query.siteName);
    }
    const sitePrefix =
      String(this.basePath || "/") + String(this.sitesDirectory || "") + "/";
    const fromPath = (pathValue) => {
      if (
        typeof pathValue !== "string" ||
        pathValue.indexOf(sitePrefix) !== 0
      ) {
        return "";
      }
      return safe(pathValue.substring(sitePrefix.length).split("/")[0]);
    };
    if (req) {
      const rawPath =
        typeof req.originalUrl === "string" && req.originalUrl !== ""
          ? req.originalUrl
          : typeof req.url === "string"
            ? req.url
            : "";
      const pathName = fromPath(rawPath.split("?")[0]);
      if (pathName) {
        return pathName;
      }
    }
    if (
      req &&
      req.headers &&
      typeof req.headers.referer === "string" &&
      req.headers.referer !== ""
    ) {
      try {
        const refererName = fromPath(new URL(req.headers.referer).pathname);
        if (refererName) {
          return refererName;
        }
      } catch {
        // intentionally ignored
      }
    }
    try {
      const singleSite = await systemStructureContext();
      if (
        singleSite &&
        singleSite.manifest &&
        singleSite.manifest.metadata &&
        singleSite.manifest.metadata.site &&
        singleSite.manifest.metadata.site.name
      ) {
        return safe(String(singleSite.manifest.metadata.site.name));
      }
      if (singleSite && singleSite.name) {
        return safe(String(singleSite.name));
      }
    } catch {
      // intentionally ignored
    }
    return "";
  }
  /**
   * Security (SEC-SESSION): request tokens to hand back on a SUCCESSFUL,
   * authenticated session response (login / refresh / connection-test) so
   * an editor that booted anonymously (connection-settings omits tokens for
   * anonymous callers) can pick them up without a page reload.
   * Returns { userToken, siteToken? } -- siteToken only when a site context
   * is resolvable (see resolveSessionSiteName). Tokens bind to the per-request
   * authenticated identity (getRequestAuthenticatedUserName) when it can be
   * resolved from this request's bearer JWT or refresh cookie, so tokens are
   * never minted against a different user than the one who authenticated this
   * request; falls back to getActiveUserName() for flows (e.g. the initial
   * username/password login request) where the request itself does not yet
   * carry a verifiable credential.
   */
  async getSessionRequestTokens(req, verifiedUser = "") {
    // Security (SEC-SESSION): login passes the user whose password it has just
    // checked, so the tokens are that user's whatever older cookie or bearer
    // the request also carried. Every other caller leaves it empty.
    const user =
      (typeof verifiedUser === "string" && verifiedUser) ||
      this.getRequestAuthenticatedUserName(req) ||
      this.getActiveUserName();
    const tokens = {
      userToken: this.getRequestToken(user),
    };
    const siteName = await this.resolveSessionSiteName(req);
    if (siteName !== "") {
      tokens.siteToken = this.getRequestToken(user + ":" + siteName);
    }
    return tokens;
  }
  /**
   * Security (SEC-SESSION): same-origin gate for the
   * cookie-authenticated, state-changing session endpoints (session/refresh
   * and session/connection-test, which both rotate the refresh cookie).
   * - Sec-Fetch-Site: 'cross-site' is always rejected when the browser sends it.
   * - Origin (falling back to Referer) host[:port] must match the trusted
   *   host. The scheme is deliberately NOT compared (PHP parity): behind a
   *   TLS-terminating proxy without trusted-proxy config, or Apache plain
   *   http with protossl forced, the server-side scheme differs from the
   *   browser's and comparing it caused false 403s. Cross-site attackers
   *   cannot forge the host part of Origin.
   * - No Origin/Referer (non-browser clients, or same-origin omits) is allowed;
   *   SameSite=Lax + no credentialed CORS remain the primary control.
   * Returns true when the request may proceed.
   */
  isSameOriginRequest(req) {
    if (
      req &&
      req.headers &&
      typeof req.headers["sec-fetch-site"] === "string"
    ) {
      if (req.headers["sec-fetch-site"].trim().toLowerCase() === "cross-site") {
        return false;
      }
    }
    let originHeader = "";
    if (req && req.headers && typeof req.headers.origin === "string") {
      originHeader = req.headers.origin.trim();
    }
    if (
      originHeader === "" &&
      req &&
      req.headers &&
      typeof req.headers.referer === "string"
    ) {
      originHeader = req.headers.referer.trim();
    }
    if (originHeader === "") {
      return true;
    }
    let parsed;
    try {
      parsed = new URL(originHeader);
    } catch {
      return false;
    }
    if (!parsed || !parsed.host) {
      return false;
    }
    const expectedHost = this.resolveTrustedHost(req);
    if (parsed.host !== expectedHost) {
      return false;
    }
    return true;
  }
  /**
   * Security: the identity a request token (X-HAXCMS-User-Token /
   * X-HAXCMS-Site-Token) must be validated against for THIS request: the
   * per-request authenticated user (bearer JWT / refresh cookie, see
   * getRequestAuthenticatedUserName) when one resolves, otherwise the
   * process-level active user (single-user deployments and the
   * site-token-only app-store fetch, which carries no bearer). Node port of
   * PHP getRequestTokenUserName so tokens minted for one authenticated user
   * never validate under another user's request.
   */
  getRequestTokenUserName(req = null) {
    const authenticatedUser = req
      ? this.getRequestAuthenticatedUserName(req)
      : "";
    if (typeof authenticatedUser === "string" && authenticatedUser !== "") {
      return authenticatedUser;
    }
    return this.getActiveUserName();
  }
  /**
   * Security (SEC-SESSION): resolve the authenticated user for a request
   * WITHOUT ending it: a valid Bearer access JWT and/or a refresh cookie that
   * passes both signature/exp validation and the refresh-session store check
   * (revoked / unknown families are NOT authenticated). If both are present
   * they must agree. Returns '' when the caller is anonymous. Node port of
   * PHP getAuthenticatedUserName (which now also consults the store).
   */
  getRequestAuthenticatedUserName(req) {
    if (!req || typeof req !== "object") {
      return "";
    }
    let jwtUser = "";
    let jwtToken = "";
    if (req.headers && typeof req.headers.authorization === "string") {
      const authorizationHeader = req.headers.authorization.trim();
      if (authorizationHeader.toLowerCase().indexOf("bearer ") === 0) {
        jwtToken = authorizationHeader.substring(7).trim();
      }
    }
    if (jwtToken !== "") {
      const decoded = this.decodeJWT(jwtToken);
      if (
        decoded &&
        decoded.id &&
        // Security (SEC-SESSION), PHP parity: constant-time, type-strict compare.
        typeof decoded.id === "string" &&
        this.safeStringCompare(this.getRequestToken("user"), decoded.id) &&
        decoded.user &&
        this.validateUser(decoded.user)
      ) {
        jwtUser = String(decoded.user);
      }
    }
    let refreshUser = "";
    const refreshToken =
      req.cookies && typeof req.cookies.haxcms_refresh_token === "string"
        ? req.cookies.haxcms_refresh_token
        : "";
    if (refreshToken !== "") {
      const decodedRefresh = this.decodeRefreshToken(refreshToken);
      const now = Math.floor(Date.now() / 1000);
      if (
        decodedRefresh &&
        decodedRefresh.user &&
        decodedRefresh.iat &&
        decodedRefresh.exp &&
        decodedRefresh.iat <= now &&
        now < decodedRefresh.exp &&
        this.validateUser(decodedRefresh.user) &&
        this.checkRefreshSession(decodedRefresh).ok
      ) {
        refreshUser = String(decodedRefresh.user);
      }
    }
    if (jwtUser !== "" && refreshUser !== "" && jwtUser !== refreshUser) {
      return "";
    }
    return jwtUser !== "" ? jwtUser : refreshUser;
  }
  /**
   * Validate that a user name that came across in a JWT decode is legit
   */
  validateUser(name) {
    if (this.user.name === name) {
      return true;
    } else if (this.superUser.name === name) {
      return true;
    } else {
      let usr = {};
      usr.name = name;
      usr.grantAccess = false;
      // fire custom event for things to respond to as needed
      // this is for SaaS providers to provide global validation
      return usr.grantAccess;
    }
  }
  /**
   * test the active user login based on session.
   */
  /**
   * testLogin with the password checks off the event loop
   * (verifyStoredPasswordAsync). Same candidates in the same order, same
   * plaintext upgrade, same result. Per-request paths (Basic auth, the login
   * route) use this; testLogin stays synchronous for other callers.
   */
  async testLoginAsync(name, pass, adminFallback = false) {
    if (
      this.safeStringCompare(this.user.name, name) &&
      (await this.verifyStoredPasswordAsync(this.user.password, pass))
    ) {
      this.maybeUpgradePlaintextPassword("user", pass);
      return true;
    } else if (
      adminFallback &&
      this.safeStringCompare(this.superUser.name, name) &&
      (await this.verifyStoredPasswordAsync(this.superUser.password, pass))
    ) {
      return true;
    }
    return false;
  }
  testLogin(name, pass, adminFallback = false) {
    if (
      this.safeStringCompare(this.user.name, name) &&
      this.verifyStoredPassword(this.user.password, pass)
    ) {
      // Security (SEC-SESSION, SEC-INSTALL): migrate legacy plaintext to a scrypt hash
      // on the first successful plaintext login (best-effort, skips
      // runtime overrides). Mirrors PHP testLogin (HAXCMS.php:1754-1787).
      this.maybeUpgradePlaintextPassword("user", pass);
      return true;
    }
    // if fallback is allowed, meaning the super admin then let them in
    // the default is to strictly test for the login in question
    // the fallback being allowable is useful for managed environments
    else if (
      adminFallback &&
      this.safeStringCompare(this.superUser.name, name) &&
      this.verifyStoredPassword(this.superUser.password, pass)
    ) {
      return true;
    } else {
      let usr = {};
      usr.name = name;
      usr.adminFallback = adminFallback;
      usr.grantAccess = false;
      // fire custom event for things to respond to as needed
      return usr.grantAccess;
    }
  }
  /**
   * Recursive copy to rename high level but copy all files
   */
  async recurseCopy(src, dst, _skip = [], base) {
    // Security (SEC-PATH), PHP parity: reject traversal in the destination before
    // creating anything (mirrors PHP HAXCMSSite::recurseCopy). NUL bytes
    // and any `..` segment are refused; when the caller supplies the
    // directory the copy must land in (e.g. the site directory) the
    // destination must also resolve inside it.
    if (typeof dst !== "string" || dst === "" || hasTraversal(dst)) {
      return false;
    }
    // `base` is required: containment is never optional
    if (typeof base !== "string" || base === "") {
      return false;
    }
    const relativeDst = path.relative(path.resolve(base), path.resolve(dst));
    if (
      relativeDst === "" ||
      path.isAbsolute(relativeDst) ||
      resolveContainedPath(base, relativeDst) === false
    ) {
      return false;
    }
    await fs.copySync(src, dst);
    traceRecorder.tree("write", dst);
    return true;
  }
}
const HAXCMS = new HAXCMSClass();

// is dir (the working directory by default) a site folder? The same test
// systemStructureContext starts with, answered without loading the site.
function cwdIsSiteFolder(dir = null) {
  try {
    return fs.pathExistsSync(path.join(dir || process.cwd(), SITE_FILE_NAME));
  } catch {
    return false;
  }
}

// recursively look backwards for site.json until we find one or have none (null)
async function systemStructureContext(dir = null) {
  if (!dir) {
    dir = process.cwd();
  }
  // verify file exists where we'd expect for a site
  if (fs.pathExistsSync(path.join(dir, SITE_FILE_NAME))) {
    // mirrors a 'load' but load in HAXcms context is a multi-site setup
    try {
      let site = new HAXCMSSite();
      await site.loadSingle(dir);
      return site;
    } catch {
      // intentionally ignored
    }
  }
  return null;
}

/**
 * Forget which sites this process found current, so the next load reads
 * each stamp again (tests, and anything that edits stamps directly).
 */
function clearManagedFilesCurrentCache() {
  managedFilesCurrentCache.clear();
}

module.exports = {
  HAXCMS,
  HAXCMSClass,
  clearManagedFilesCurrentCache,
  HAXCMSSite,
  queueSitePush,
  systemStructureContext,
  cwdIsSiteFolder,
  loadConfigJson,
  sanitizeGitCommitMessage,
  isSafeGitRemoteUrl,
  GIT_BRANCH_PATTERN,
  siteGitScope,
  sanitizeManagedTemplateText,
  escapeManagedTemplateText,
  managedTemplateVarsFor,
  MANAGED_TEMPLATE_TEXT_FORMATS,
  getPreloadablePageLocation,
  DDD_FONT_PRELOAD,
};
