"use strict";
/**
 * Kit answers for a skeleton (haxtheweb/issues#3434).
 *
 * A skeleton may carry `choices`: the questions a Workbench asks before a
 * site is created from it (schema: json-outline-schema skeleton.schema.json,
 * $defs/skeletonChoice). createSite passes the request's `build.choices`
 * answers here together with the trusted skeleton, and builds from the copy
 * this returns. Same rules as haxcms-php SkeletonChoices.php; both backends
 * run test/fixtures/skeleton-choices-cases.json.
 *
 * Invariants:
 * - Nothing is written here; a refused answer is reported before createSite
 *   touches the disk.
 * - Answers only fill the skeleton's own `{{choices.<id>}}` placeholders,
 *   drop pages a `pages` choice lists, and set the theme from a `theme`
 *   choice. An answer never adds keys, pages or markup of its own.
 * - Answers are text: in page `content` / `contents` they are HTML-escaped, in `slug`
 *   they are reduced to a URL-safe slug, elsewhere control characters are
 *   removed. Text answers are at most 500 characters.
 * - A theme answer must be one of the choice's options, or (without
 *   options) a theme this HAXcms has installed.
 */

const CHOICE_TYPES = ["text", "select", "boolean", "pages", "theme"];
const CHOICE_ID = /^[a-z][a-zA-Z0-9]*$/;
const PLACEHOLDER = /\{\{\s*choices\.([A-Za-z0-9]+)\s*\}\}/g;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const MAX_TEXT_LENGTH = 500;
// keys that are references or ordering, never filled in
const SKIP_KEYS = ["id", "parent", "order", "indent", "location"];

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toSlug(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The skeleton's usable choices; malformed entries are ignored. */
function readChoices(skeleton) {
  const list =
    isPlainObject(skeleton) && Array.isArray(skeleton.choices)
      ? skeleton.choices
      : [];
  const seen = {};
  const choices = [];
  for (const c of list) {
    if (
      !isPlainObject(c) ||
      typeof c.id !== "string" ||
      !CHOICE_ID.test(c.id) ||
      CHOICE_TYPES.indexOf(c.type) === -1 ||
      Object.prototype.hasOwnProperty.call(seen, c.id)
    ) {
      continue;
    }
    seen[c.id] = true;
    const options = Array.isArray(c.options)
      ? c.options
          .filter((o) => isPlainObject(o) && typeof o.value === "string")
          .map((o) => o.value)
      : [];
    choices.push({
      id: c.id,
      type: c.type,
      required: c.required === true,
      options: options,
      hasDefault: Object.prototype.hasOwnProperty.call(c, "default"),
      default: c.default,
      source: c,
    });
  }
  return choices;
}

function isStringList(value) {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/**
 * The skeleton's questions as the skeletonsList entry shows them, so a
 * Workbench can ask them before calling createSite. Same entries readChoices
 * accepts, in order: { id, type, label, description, required, options }
 * plus `default` when the skeleton gives one of the right kind. A missing
 * label shows the id; a missing option label shows its value.
 */
function listSkeletonChoices(skeleton) {
  const listed = [];
  for (const choice of readChoices(skeleton)) {
    const source = choice.source;
    const options = [];
    if (Array.isArray(source.options)) {
      for (const o of source.options) {
        if (isPlainObject(o) && typeof o.value === "string") {
          options.push({
            value: o.value,
            label:
              typeof o.label === "string" && o.label !== "" ? o.label : o.value,
          });
        }
      }
    }
    const entry = {
      id: choice.id,
      type: choice.type,
      label:
        typeof source.label === "string" && source.label !== ""
          ? source.label
          : choice.id,
      description:
        typeof source.description === "string" ? source.description : "",
      required: choice.required,
      options: options,
    };
    const d = choice.default;
    if (
      choice.hasDefault &&
      ((choice.type === "boolean" && typeof d === "boolean") ||
        (choice.type === "pages" && isStringList(d)) ||
        (["text", "select", "theme"].indexOf(choice.type) !== -1 &&
          typeof d === "string"))
    ) {
      entry.default = d;
    }
    listed.push(entry);
  }
  return listed;
}

function refuse(message, choice) {
  const result = { ok: false, status: 400, message: message };
  if (choice) {
    result.choice = choice;
  }
  return result;
}

/** Check one answer against its choice; returns { value } or { error }. */
function normalizeAnswer(choice, raw, installedThemes) {
  const id = choice.id;
  if (choice.type === "text") {
    if (typeof raw !== "string") {
      return { error: `Choice "${id}" must be text of at most 500 characters` };
    }
    const value = raw.replace(CONTROL_CHARS, "").trim();
    if (Array.from(value).length > MAX_TEXT_LENGTH) {
      return { error: `Choice "${id}" must be text of at most 500 characters` };
    }
    if (value === "") {
      return { empty: true };
    }
    return { value: value };
  }
  if (choice.type === "select") {
    if (typeof raw !== "string" || choice.options.indexOf(raw) === -1) {
      return { error: `Choice "${id}" must be one of its options` };
    }
    return { value: raw };
  }
  if (choice.type === "boolean") {
    if (raw === true || raw === "true") {
      return { value: true };
    }
    if (raw === false || raw === "false") {
      return { value: false };
    }
    return { error: `Choice "${id}" must be true or false` };
  }
  if (choice.type === "pages") {
    if (!Array.isArray(raw)) {
      return { error: `Choice "${id}" must be a list of its page options` };
    }
    const picked = [];
    for (const v of raw) {
      if (typeof v !== "string" || choice.options.indexOf(v) === -1) {
        return { error: `Choice "${id}" must be a list of its page options` };
      }
      if (picked.indexOf(v) === -1) {
        picked.push(v);
      }
    }
    return { value: picked };
  }
  // theme
  const tag = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const allowed =
    choice.options.length > 0
      ? choice.options.map((o) => o.toLowerCase())
      : installedThemes;
  if (tag === "" || allowed.indexOf(tag) === -1) {
    return { error: `Choice "${id}" must be an installed theme` };
  }
  return { value: tag };
}

function answerText(choice, value) {
  if (typeof value === "undefined") {
    return "";
  }
  if (choice.type === "boolean") {
    return value ? "true" : "false";
  }
  if (choice.type === "pages") {
    return value.join(", ");
  }
  return String(value);
}

function fillString(value, texts, mode) {
  return value.replace(PLACEHOLDER, (whole, id) => {
    if (!Object.prototype.hasOwnProperty.call(texts, id)) {
      return whole;
    }
    const text = texts[id];
    if (mode === "content") {
      return escapeHtml(text);
    }
    if (mode === "slug") {
      return toSlug(text);
    }
    return text.replace(CONTROL_CHARS, "");
  });
}

function fillValue(value, texts, mode) {
  if (typeof value === "string") {
    return fillString(value, texts, mode);
  }
  if (Array.isArray(value)) {
    return value.map((v) => fillValue(v, texts, mode));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) {
      if (SKIP_KEYS.indexOf(key) !== -1) {
        out[key] = value[key];
      } else if (key === "content" || key === "contents") {
        out[key] = fillValue(value[key], texts, "content");
      } else if (key === "slug") {
        out[key] = fillValue(value[key], texts, "slug");
      } else {
        out[key] = fillValue(value[key], texts, mode);
      }
    }
    return out;
  }
  return value;
}

/** Items left out by a pages answer, and every item under them. */
function dropPages(items, dropIds) {
  if (dropIds.length === 0 || !Array.isArray(items)) {
    return items;
  }
  const drop = {};
  dropIds.forEach((id) => {
    drop[id] = true;
  });
  let grew = true;
  while (grew) {
    grew = false;
    for (const item of items) {
      if (
        isPlainObject(item) &&
        typeof item.id === "string" &&
        !drop[item.id] &&
        typeof item.parent === "string" &&
        drop[item.parent]
      ) {
        drop[item.id] = true;
        grew = true;
      }
    }
  }
  return items.filter(
    (item) =>
      !(isPlainObject(item) && typeof item.id === "string" && drop[item.id]),
  );
}

/**
 * Apply Kit answers to a trusted skeleton.
 *
 * @param {object} skeleton the trusted skeleton (not modified)
 * @param {*} answers the request's build.choices
 * @param {string[]} installedThemes lower-case theme tags this HAXcms has
 * @returns {{ok: true, skeleton: object} | {ok: false, status: number, message: string, choice?: string}}
 */
function applySkeletonChoices(skeleton, answers, installedThemes) {
  const themes = Array.isArray(installedThemes)
    ? installedThemes.map((t) => String(t).toLowerCase())
    : [];
  let given = answers;
  if (typeof given === "undefined" || given === null) {
    given = {};
  }
  if (!isPlainObject(given)) {
    return refuse("build.choices must be an object keyed by choice id");
  }
  const choices = readChoices(skeleton);
  const byId = {};
  choices.forEach((c) => {
    byId[c.id] = c;
  });
  for (const key of Object.keys(given)) {
    if (!Object.prototype.hasOwnProperty.call(byId, key)) {
      return refuse(`Unknown choice "${key}"`, key);
    }
  }
  const values = {};
  for (const choice of choices) {
    const answered =
      Object.prototype.hasOwnProperty.call(given, choice.id) &&
      given[choice.id] !== null;
    let result = null;
    if (answered) {
      result = normalizeAnswer(choice, given[choice.id], themes);
      if (result.error) {
        return refuse(result.error, choice.id);
      }
    }
    if ((!result || result.empty) && choice.hasDefault) {
      result = normalizeAnswer(choice, choice.default, themes);
      // a default the skeleton gets wrong is treated as no default
      if (result.error) {
        result = null;
      }
    }
    if (!result || result.empty) {
      if (choice.required) {
        return refuse(`Choice "${choice.id}" is required`, choice.id);
      }
      continue;
    }
    values[choice.id] = result.value;
  }
  const texts = {};
  for (const choice of choices) {
    texts[choice.id] = answerText(choice, values[choice.id]);
  }
  const copy = JSON.parse(
    JSON.stringify(isPlainObject(skeleton) ? skeleton : {}),
  );
  delete copy.choices;
  // pages: drop the listed pages that were not picked
  let dropIds = [];
  for (const choice of choices) {
    if (choice.type === "pages" && Array.isArray(values[choice.id])) {
      const picked = values[choice.id];
      dropIds = dropIds.concat(
        choice.options.filter((o) => picked.indexOf(o) === -1),
      );
    }
  }
  if (isPlainObject(copy.build) && Array.isArray(copy.build.items)) {
    copy.build.items = dropPages(copy.build.items, dropIds);
  }
  // theme: the answer replaces the skeleton's theme and the tile that described it
  for (const choice of choices) {
    if (choice.type === "theme" && typeof values[choice.id] === "string") {
      if (!isPlainObject(copy.site)) {
        copy.site = {};
      }
      if (copy.site.theme !== values[choice.id]) {
        copy.site.theme = values[choice.id];
        delete copy.theme;
        if (isPlainObject(copy._skeleton)) {
          delete copy._skeleton.fullThemeConfig;
        }
      }
    }
  }
  return { ok: true, skeleton: fillValue(copy, texts, "text") };
}

module.exports = {
  applySkeletonChoices,
  listSkeletonChoices,
  MAX_TEXT_LENGTH,
};
