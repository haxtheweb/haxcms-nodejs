// Security (SEC-SANITIZE): shared sanitisation for page title / metadata that
// arrive in bulk from request bodies (saveOutline items[], createNode items[]
// -> addPage). Uses the same per-field primitives saveNode applies so a value
// cannot bypass saveNode's rules by being sent through another route.
const { stripTags, decodeNamedEntity } = require("./phpStrings.js");
const {
  sanitizeURLValue,
  sanitizeMetadataValue,
  hasScriptCapableScheme,
} = require("./sanitizeContent.js");

const FORBIDDEN_METADATA_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
// fields saveNode runs through sanitizeURLValue
const URL_METADATA_FIELDS = new Set(["image", "linkUrl"]);
// fields saveNode runs through sanitizeMetadataValue
const TEXT_METADATA_FIELDS = new Set([
  "tags",
  "icon",
  "accentColor",
  "linkTarget",
  "relatedItems",
]);
// nested arrays / objects deeper than this are dropped
const MAX_METADATA_DEPTH = 5;

/**
 * Plain text from user input that may contain markup or entities.
 * Decode FIRST, then strip, so `&lt;img onerror=..&gt;` cannot turn into
 * live markup after the strip has already run.
 */
function toPlainText(value) {
  if (value === null || value === undefined) {
    return "";
  }
  return stripTags(decodeEntities(String(value)));
}

/**
 * The title a page gets when it has none.
 */
const DEFAULT_PAGE_TITLE = "New page";

/**
 * Whether a title counts as no title: empty, only white space, or the text
 * `null` in any case. `null` is what a missing value turns into when it is
 * written out as text, so it is never a real title. Same rule as PHP
 * SanitizeContent::isBlankPageTitle.
 */
function isBlankPageTitle(title) {
  if (title === null || title === undefined) {
    return true;
  }
  const text = String(title).trim();
  return text === "" || text.toLowerCase() === "null";
}

/**
 * Decode named and numeric character references in one pass, the way PHP's
 * html_entity_decode does. Named entities go to decodeNamedEntity (the HTML 4
 * set); numeric ones are decoded here, so a title sent as `It&#x27;s` (how
 * serializers escape an apostrophe inside an attribute) is stored decoded.
 * One pass, so `&amp;#x27;` decodes to the text `&#x27;` and no further.
 */
function decodeEntities(text) {
  return text.replace(
    /&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});/g,
    (match, entity) => {
      if (entity.charAt(0) !== "#") {
        return decodeNamedEntity(match);
      }
      const hex = entity.charAt(1) === "x" || entity.charAt(1) === "X";
      const codePoint = hex
        ? parseInt(entity.slice(2), 16)
        : parseInt(entity.slice(1), 10);
      // not a character: NUL, a surrogate half, or past the Unicode range
      if (
        !(codePoint > 0 && codePoint <= 0x10ffff) ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return match;
      }
      return String.fromCodePoint(codePoint);
    },
  );
}

// longest auto-generated page description, in characters (code points)
const AUTO_DESCRIPTION_MAX_CHARS = 200;

// elements whose text is never page prose (raw text / inert content)
const NON_TEXT_ELEMENTS = ["script", "style", "noscript", "template"];
// media embeds: whatever text they hold (a fallback address, a transcript
// link) is not the page's prose, so an automatic description skips them
const MEDIA_EMBED_ELEMENTS = [
  "iframe",
  "video",
  "audio",
  "object",
  "video-player",
  "audio-player",
];
// a web address written out as text ("https://…", "www.…") is not readable
// prose either: an automatic description leaves it out
const DESCRIPTION_URL_TOKEN =
  /(^| )(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|www\.)[^ ]*/g;

function isTagNameEnd(ch) {
  return (
    ch === undefined ||
    ch === ">" ||
    ch === "/" ||
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "\f"
  );
}

/**
 * Drop script / style / noscript / template elements with everything inside
 * them (or the elements named in names). A single linear scan (no regex) over an ASCII-lowercased copy, so
 * offsets line up with the original. An element that is never closed is
 * dropped to the end of the input. Mirrors
 * SanitizeContent::removeNonTextElements in haxcms-php.
 */
function removeNonTextElements(html, names = NON_TEXT_ELEMENTS) {
  const lower = html.replace(/[A-Z]/g, (c) => c.toLowerCase());
  let out = "";
  let i = 0;
  while (i < html.length) {
    const open = lower.indexOf("<", i);
    if (open === -1) {
      out += html.substring(i);
      break;
    }
    out += html.substring(i, open);
    let name = null;
    for (const candidate of names) {
      if (
        lower.startsWith(candidate, open + 1) &&
        isTagNameEnd(lower[open + 1 + candidate.length])
      ) {
        name = candidate;
        break;
      }
    }
    if (name === null) {
      out += "<";
      i = open + 1;
      continue;
    }
    // find the matching end tag: "</name" followed by whitespace, "/" or ">"
    let search = open + 1 + name.length;
    let end = html.length;
    for (;;) {
      const close = lower.indexOf("</" + name, search);
      if (close === -1) {
        break;
      }
      const after = close + 2 + name.length;
      if (isTagNameEnd(lower[after])) {
        const gt = lower.indexOf(">", after);
        end = gt === -1 ? html.length : gt + 1;
        break;
      }
      search = after;
    }
    i = end;
  }
  return out;
}

// elements that sit inside a line of text: their tags join text with no
// break ("Bo<b>ld</b>" is one word). Any other tag, custom elements included,
// separates words. Same list as SanitizeContent::DESCRIPTION_INLINE_ELEMENTS
// in haxcms-php.
const DESCRIPTION_INLINE_ELEMENTS = [
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "font",
  "i",
  "ins",
  "kbd",
  "mark",
  "q",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
  "var",
  "wbr",
];
// "<" opening or closing a tag that is not inline
const DESCRIPTION_BREAK = new RegExp(
  `<(?=\\/?(?!(?:${DESCRIPTION_INLINE_ELEMENTS.join("|")})(?![A-Za-z0-9-]))[A-Za-z])`,
  "gi",
);

/**
 * Security (SEC-SANITIZE): an auto page description is plain text derived
 * from the page body only, as saved. The caller passes the sanitized page
 * content (never the <page-break> element or its attributes). The text of
 * script / style / noscript / template elements is dropped, tags are
 * stripped, entities decoded, then tags stripped again so decoded markup
 * cannot survive. Media embeds (iframe, video, audio, object, video-player,
 * audio-player) are dropped with their text, and web addresses written out
 * as text (a scheme followed by "://", or "www.") are left out, so the
 * description is the page's readable text. Words never run together: every tag except an inline one
 * is a word break, and every run of ASCII white space (CR / LF included)
 * becomes one space, so the result is one line with no CR / LF; it is
 * trimmed and cut at 200 characters (code points, not UTF-16 units or
 * bytes). Mirrors SanitizeContent::pageDescription in haxcms-php.
 */
function pageDescriptionFromBody(body) {
  if (body === null || body === undefined) {
    return "";
  }
  const spaced = removeNonTextElements(
    String(body),
    NON_TEXT_ELEMENTS.concat(MEDIA_EMBED_ELEMENTS),
  ).replace(DESCRIPTION_BREAK, " <");
  const text = toPlainText(stripTags(spaced))
    .replace(/[ \t\r\n\f\v]+/g, " ")
    .replace(DESCRIPTION_URL_TOKEN, "$1")
    .replace(/ {2,}/g, " ")
    .replace(/^ | $/g, "");
  return Array.from(text).slice(0, AUTO_DESCRIPTION_MAX_CHARS).join("");
}

function sanitizeMetadataString(value) {
  return sanitizeMetadataValue(value, false);
}

// unknown keys: neutralise markup / attribute breakout only (< > ") and keep
// & and ' so URLs such as metadata.images entries round-trip unchanged; values
// with a javascript/vbscript/livescript/mocha scheme are dropped (undefined)
function sanitizeUnknownMetadataString(value) {
  if (hasScriptCapableScheme(value)) {
    return undefined;
  }
  return String(value)
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// strings through escapeString, finite numbers / booleans / null kept,
// arrays and plain objects walked (forbidden keys dropped), everything else
// dropped (returns undefined)
function sanitizeMetadataNested(value, escapeString, depth = 0) {
  if (typeof value === "string") {
    return escapeString(value);
  }
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (depth >= MAX_METADATA_DEPTH) {
    return undefined;
  }
  if (Array.isArray(value)) {
    const out = [];
    for (const entry of value) {
      const clean = sanitizeMetadataNested(entry, escapeString, depth + 1);
      if (clean !== undefined) {
        out.push(clean);
      }
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_METADATA_KEYS.has(key)) {
        continue;
      }
      const clean = sanitizeMetadataNested(value[key], escapeString, depth + 1);
      if (clean !== undefined) {
        out[key] = clean;
      }
    }
    return out;
  }
  return undefined;
}

function resolveTheme(value, themes) {
  let key = "";
  if (typeof value === "string") {
    key = value;
  } else if (isPlainObject(value) && typeof value.key === "string") {
    key = value.key;
  }
  if (
    key === "" ||
    key === "_none_" ||
    FORBIDDEN_METADATA_KEYS.has(key) ||
    !themes ||
    typeof themes !== "object" ||
    !Object.prototype.hasOwnProperty.call(themes, key) ||
    !themes[key] ||
    typeof themes[key] !== "object"
  ) {
    return undefined;
  }
  // copy so the shared config.themes entry is never mutated
  return Object.assign({}, themes[key], { key: key });
}

/**
 * Sanitise an incoming metadata object.
 * @returns {{ values: Object, remove: string[] }} keys to set and keys to delete
 */
function sanitizePageMetadata(incoming, options = {}) {
  const result = { values: {}, remove: [] };
  if (!isPlainObject(incoming)) {
    return result;
  }
  const themes = options.themes;
  for (const key of Object.keys(incoming)) {
    if (FORBIDDEN_METADATA_KEYS.has(key)) {
      continue;
    }
    const value = incoming[key];
    if (URL_METADATA_FIELDS.has(key)) {
      if (value === null || value === undefined || value === "") {
        result.remove.push(key);
      } else if (typeof value === "string") {
        const clean = sanitizeURLValue(value, "");
        if (clean === "") {
          result.remove.push(key);
        } else {
          result.values[key] = clean;
        }
      }
      // non-string URL values are ignored (existing value kept)
      continue;
    }
    if (TEXT_METADATA_FIELDS.has(key)) {
      if (value === null || value === undefined || value === "") {
        result.remove.push(key);
      } else if (typeof value === "string" || typeof value === "number") {
        // tags are plain text, escaped where they are printed
        result.values[key] =
          key === "tags"
            ? toPlainText(value)
            : sanitizeMetadataString(String(value));
      } else if (key === "tags" && Array.isArray(value)) {
        // the outline sends a page's tags as a list: the same plain text rule
        // as the comma separated string
        result.values[key] = value
          .filter((tag) => typeof tag === "string" || Number.isFinite(tag))
          .map((tag) => toPlainText(tag));
      } else {
        const clean = sanitizeMetadataNested(value, sanitizeMetadataString);
        if (clean !== undefined) {
          result.values[key] = clean;
        }
      }
      continue;
    }
    if (key === "theme") {
      const theme = resolveTheme(value, themes);
      if (theme === undefined) {
        result.remove.push(key);
      } else {
        result.values[key] = theme;
      }
      continue;
    }
    const clean = sanitizeMetadataNested(value, sanitizeUnknownMetadataString);
    if (clean !== undefined) {
      result.values[key] = clean;
    }
  }
  return result;
}

/**
 * Apply sanitised incoming metadata onto page.metadata (merge semantics:
 * keys not sent are left untouched).
 */
function applyPageMetadata(page, incoming, options = {}) {
  if (!page) {
    return page;
  }
  if (!page.metadata || typeof page.metadata !== "object") {
    page.metadata = {};
  }
  const { values, remove } = sanitizePageMetadata(incoming, options);
  for (const key of remove) {
    delete page.metadata[key];
  }
  for (const key of Object.keys(values)) {
    page.metadata[key] = values[key];
  }
  return page;
}

/**
 * created / updated for a page being added. A page brought in from somewhere
 * else (an import, a migration) keeps the times it already had when they are
 * whole seconds since 1970 and not in the future; anything else, and every
 * page made from scratch, gets `now`. updated is never earlier than created.
 * Same rule as PHP SanitizeContent::pageTimestamps.
 */
function pageTimestamps(metadata, now) {
  const valid = (value) => {
    const n =
      typeof value === "number"
        ? value
        : typeof value === "string" && /^[0-9]{1,12}$/.test(value)
          ? Number(value)
          : NaN;
    return Number.isInteger(n) && n > 0 && n <= now ? n : null;
  };
  const given = metadata && typeof metadata === "object" ? metadata : {};
  const created = valid(given.created);
  const updated = valid(given.updated);
  if (created === null) {
    return { created: now, updated: now };
  }
  return {
    created: created,
    updated: updated !== null && updated >= created ? updated : created,
  };
}

/**
 * A new page carries its publishing, lock and menu flags explicitly, with
 * the values the editor shows when they are missing: published, not locked,
 * shown in the menu. A flag the request set is kept. Every way a page is
 * made (createNode, saveNode, saveOutline, addPage) gives a page the same
 * keys a Kit page has. Same rule as SanitizeContent::applyNewPageFlags in
 * haxcms-php.
 */
const NEW_PAGE_FLAGS = { published: true, locked: false, hideInMenu: false };
function applyNewPageFlags(page) {
  if (!page || typeof page !== "object") {
    return page;
  }
  if (
    !page.metadata ||
    typeof page.metadata !== "object" ||
    Array.isArray(page.metadata)
  ) {
    page.metadata = {};
  }
  for (const key of Object.keys(NEW_PAGE_FLAGS)) {
    if (typeof page.metadata[key] !== "boolean") {
      page.metadata[key] =
        page.metadata[key] === undefined || page.metadata[key] === null
          ? NEW_PAGE_FLAGS[key]
          : page.metadata[key] === true || page.metadata[key] === "true";
    }
  }
  return page;
}

module.exports = {
  applyNewPageFlags,
  toPlainText,
  DEFAULT_PAGE_TITLE,
  isBlankPageTitle,
  pageDescriptionFromBody,
  removeNonTextElements,
  AUTO_DESCRIPTION_MAX_CHARS,
  sanitizePageMetadata,
  applyPageMetadata,
  pageTimestamps,
  FORBIDDEN_METADATA_KEYS,
  URL_METADATA_FIELDS,
  TEXT_METADATA_FIELDS,
};
