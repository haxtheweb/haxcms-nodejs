"use strict";

/**
 * Saving one page by its values (haxtheweb/issues#3483): which page
 * operations (nodeDetailOperations.js) turn the page into what was asked.
 * It decides nothing about how a page changes: parents, order, slugs, the
 * branch below and the page's files stay with the operations, so a value
 * saved here ends up exactly as that operation leaves it. saveOutline and the
 * content save do not come through here.
 * Spec: https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#saving-one-page
 * Mirrors haxcms-php lib/ItemSave.php.
 *
 * Invariants:
 * - every value is checked before anything changes, so a refused save
 *   changes nothing
 * - a value the page already has is not a change: sending a whole page back
 *   never moves it, renames it or gives it a new address
 * - order is the page's place among its siblings, counted from 0
 * - a page is never placed under itself or a page below it
 * - a locked page only moves, unless the same save unlocks it
 * - an address another page has is refused
 */

const { sanitizeURLValue } = require("./sanitizeContent.js");
const { stripTags } = require("./phpStrings.js");
const { isBlankPageTitle } = require("./sanitizePageMetadata.js");
const {
  parentOf,
  isLocked,
  moveTooDeep,
  sortedSiblings,
} = require("./outlineUpkeep.js");

// name: { operation, kind, meta: kept in the page's metadata }, in the order
// they are applied: the title sets the address, so a chosen address follows it
const FIELDS = {
  overridePathauto: {
    operation: "setOverridePathauto",
    kind: "flag",
    meta: true,
  },
  title: { operation: "setTitle", kind: "title" },
  slug: { operation: "setSlug", kind: "slug" },
  description: { operation: "setDescription", kind: "text" },
  tags: { operation: "setTags", kind: "list", meta: true },
  icon: { operation: "setIcon", kind: "text", meta: true },
  image: { operation: "setImage", kind: "image", meta: true },
  relatedItems: { operation: "setRelatedItems", kind: "list", meta: true },
  published: { operation: "setPublished", kind: "flag", meta: true, on: true },
  hideInMenu: { operation: "setHideInMenu", kind: "flag", meta: true },
};

class ItemSaveError extends Error {
  constructor(status, message, field = "", reason = "") {
    super(message);
    this.name = "ItemSaveError";
    this.status = status;
    this.field = field;
    this.reason = reason;
  }
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isText(value) {
  return value === null || typeof value === "string";
}

function flagOf(value, fallback = false) {
  if (value === undefined || value === null) {
    return fallback;
  }
  return value !== "false" && Boolean(value);
}

// a list and its comma separated text are the same value
function asList(value) {
  return (Array.isArray(value) ? value : String(value ?? "").split(","))
    .map((one) => String(one).trim())
    .filter((one) => one !== "")
    .join(",");
}

function problemWith(name, kind, value) {
  if (kind === "flag") {
    return typeof value === "boolean" ? "" : `${name} must be true or false`;
  }
  if (kind === "list") {
    return isText(value) ||
      (Array.isArray(value) && value.every((one) => typeof one === "string"))
      ? ""
      : `${name} must be text or a list of text`;
  }
  if (!isText(value)) {
    return `${name} must be text`;
  }
  if (kind === "title" && isBlankPageTitle(stripTags(value ?? "").trim())) {
    return "A page title is required";
  }
  if (kind === "slug" && (value ?? "").trim() === "") {
    return "The address can't be blank";
  }
  if (
    kind === "image" &&
    (value ?? "").trim() !== "" &&
    sanitizeURLValue(value, "") === ""
  ) {
    return "image must be a file path or web address";
  }
  return "";
}

function sameValue(page, name, value) {
  const { kind, meta, on } = FIELDS[name];
  const holder = meta ? page.metadata || {} : page;
  if (kind === "flag") {
    return flagOf(holder[name], on === true) === value;
  }
  return kind === "list"
    ? asList(holder[name]) === asList(value)
    : String(holder[name] ?? "") === (value ?? "");
}

/**
 * Refuse a parent the page can't have: one that is not in the site, the page
 * itself or a page below it. The parent it already has is not checked.
 */
function checkParent(items, page, parent) {
  if (parent === null || parent === parentOf(page)) {
    return;
  }
  const byId = new Map(items.map((item) => [item.id, item]));
  if (!byId.has(parent)) {
    throw new ItemSaveError(
      400,
      "The parent page must be a page in this site",
      "parent",
    );
  }
  const seen = new Set();
  for (
    let id = parent;
    id !== null && !seen.has(id);
    id = byId.has(id) ? parentOf(byId.get(id)) : null
  ) {
    if (id === page.id) {
      throw new ItemSaveError(
        400,
        "A page can't be placed under itself or a page below it",
        "parent",
      );
    }
    seen.add(id);
  }
}

/** Refuse an address another page has. The one the page has is not checked. */
function checkSlug(items, page, slug) {
  if (slug === page.slug) {
    return;
  }
  if (items.some((item) => item.id !== page.id && item.slug === slug)) {
    throw new ItemSaveError(
      409,
      "Another page already has this address",
      "slug",
    );
  }
}

// the move, or null when the page stays where it is
function planMove(items, page, changes) {
  const refuse = (message, field, reason) => {
    throw new ItemSaveError(400, message, field, reason);
  };
  let parent = parentOf(page);
  if (hasOwn(changes, "parent")) {
    if (!isText(changes.parent)) {
      refuse("parent must be the id of a page, or null", "parent");
    }
    parent = changes.parent || null;
  }
  const moved = parent !== parentOf(page);
  checkParent(items, page, parent);
  if (moved && moveTooDeep(items, page, parent)) {
    refuse("Pages can be nested at most 10 levels deep", "parent", "tooDeep");
  }
  const move = { operation: "setParent", parent };
  if (hasOwn(changes, "order")) {
    if (!Number.isInteger(changes.order) || changes.order < 0) {
      refuse("The position must be a whole number, 0 or more", "order");
    }
    move.order = changes.order;
    if (!moved) {
      const siblings = sortedSiblings(items, parent);
      const position = siblings.indexOf(page);
      const wanted = Math.min(changes.order, siblings.length - 1);
      if (wanted === position) {
        return null;
      }
      // setParent puts the page before whoever holds the spot; going down,
      // the page's own old spot closes behind it, so ask for the next one
      move.order = wanted > position ? wanted + 1 : wanted;
    }
    return move;
  }
  return moved ? move : null;
}

/**
 * The page operations that make these changes, in order; an empty list when
 * the page already is what was sent.
 * @param {object[]} items the site's pages
 * @param {object} page the page, one of items
 * @param {object} changes value by name
 * @param {function(string): string} cleanSlug the address a slug is saved as
 */
function planItemSave(items, page, changes, cleanSlug) {
  if (
    !changes ||
    typeof changes !== "object" ||
    Array.isArray(changes) ||
    Object.keys(changes).length === 0
  ) {
    throw new ItemSaveError(400, "item must name at least one value to change");
  }
  for (const name of Object.keys(changes)) {
    if (
      !hasOwn(FIELDS, name) &&
      !["id", "parent", "order", "locked"].includes(name)
    ) {
      throw new ItemSaveError(400, `Unknown page value "${name}"`);
    }
  }
  if (hasOwn(changes, "id") && changes.id !== page.id) {
    throw new ItemSaveError(400, "A page's id can't be changed", "id");
  }
  if (hasOwn(changes, "locked") && typeof changes.locked !== "boolean") {
    throw new ItemSaveError(400, "locked must be true or false", "locked");
  }
  const plan = [];
  const move = planMove(items, page, changes);
  if (move) {
    plan.push(move);
  }
  const details = [];
  for (const [name, { operation, kind }] of Object.entries(FIELDS)) {
    if (!hasOwn(changes, name)) {
      continue;
    }
    const value = changes[name];
    const problem = problemWith(name, kind, value);
    if (problem !== "") {
      throw new ItemSaveError(400, problem, name);
    }
    if (sameValue(page, name, value)) {
      continue;
    }
    if (kind === "slug") {
      const slug = cleanSlug(value);
      if (slug === "") {
        throw new ItemSaveError(400, "The address can't be blank", name);
      }
      checkSlug(items, page, slug);
    }
    details.push({ operation, [name]: value ?? "" });
  }
  const wasLocked = isLocked(page);
  const willLock = hasOwn(changes, "locked") ? changes.locked : wasLocked;
  if (wasLocked && willLock && details.length > 0) {
    throw new ItemSaveError(423, "Page is locked", "", "locked");
  }
  if (wasLocked && !willLock) {
    plan.unshift({ operation: "setLocked", locked: false });
  }
  plan.push(...details);
  if (!wasLocked && willLock) {
    plan.push({ operation: "setLocked", locked: true });
  }
  return plan;
}

module.exports = { ItemSaveError, planItemSave, checkParent, checkSlug };
