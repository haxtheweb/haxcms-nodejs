const fs = require("fs-extra");
const canonicalFormat = require("./canonicalFormat.js");
const crypto = require("crypto");
const path = require("path");
const { v4: uuidv4 } = require("uuid");
const JSONOutlineSchemaItem = require("./JSONOutlineSchemaItem.js");
const traceRecorder = require("./plugins/traceRecorder.js");
const coreLog = require("./coreLog.js");
const { getLicenseMap } = require("./licenses.js");

/**
 * JSONOutlineSchema - An object for interfacing with the JSON Outline schema
 * specification. @see https://github.com/elmsln/json-outline-schema
 * for more details. This provides a simple way of loading outlines, parsing
 * and working with the items in them while writing back to the specification
 * accurately.
 */

// outlines someone asked to hear about moved pages from (onPagesMoved), with
// the addresses last read from or written to the file. Kept beside the
// outline, never on it, so nothing of it can reach site.json
const watched = new WeakMap();

// every page's address, and whether visitors could see it, by page id
function addressesOf(items) {
  const pages = new Map();
  for (const key in items) {
    const item = items[key];
    pages.set(String(item.id), {
      slug: item.slug,
      published: !(item.metadata && item.metadata.published === false),
    });
  }
  return pages;
}

class JSONOutlineSchema {
  /**
   * Establish defaults
   */
  constructor() {
    // Security (SEC-ROUTE): where the file is on the server is for this process
    // only. Not enumerable, so no answer or saved file ever holds it, whichever
    // route sends the outline (haxcms-php: jsonSerialize).
    Object.defineProperty(this, "file", {
      value: null,
      writable: true,
      enumerable: false,
      configurable: false,
    });
    this.id = uuidv4();
    this.title = "New site";
    this.author = "";
    this.description = "";
    this.license = "by-sa";
    this.metadata = {};
    this.items = [];
    // declared (null until set) so load() keeps it and save() writes it in
    // the same key position as haxcms-php (declared after items there)
    this.location = null;
  }

  /**
   * Get a reasonable license name from the short hand
   */
  getLicenseDetails() {
    const list = getLicenseMap("all");
    if (list[this.license]) {
      return list[this.license];
    }
    return {};
  }
  /**
   * Get a new item matching schema standards
   * @return new JSONOutlineSchemaItem Object
   */
  newItem() {
    let item = new JSONOutlineSchemaItem();
    return item;
  }
  /**
   * Add an item to the outline
   * @var item an array of values, keyed to match JSON Outline Schema
   * @return count of items in the array
   */
  addItem(item) {
    let safeItem = this.validateItem(item);
    let count = this.items.push(safeItem);
    return count;
  }
  /**
   * Validate that an item matches JSONOutlineSchemaItem format
   * @var item JSONOutlineSchemaItem
   * @return JSONOutlineSchemaItem matching the specification
   */
  validateItem(item) {
    // create a generic schema item
    let tmp = new JSONOutlineSchemaItem();
    // crush the item given into a stdClass object
    let ary = item;
    for (var key in ary) {
      // only set what the element from spec allows into a new object
      if (Object.prototype.hasOwnProperty.call(tmp, key)) {
        tmp[key] = ary[key];
      }
    }
    return tmp;
  }
  /**
   * Remove an item from the outline if it exists
   * @var id an id that's in the array of items
   * @return JSONOutlineSchemaItem or false if not found
   */
  removeItem(id) {
    for (var key in this.items) {
      if (this.items[key].id == id) {
        let tmp = this.items[key];
        // splice (not delete) so the array actually shrinks; delete
        // leaves a hole and .length stays the same.
        this.items.splice(key, 1);
        return tmp;
      }
    }
    return false;
  }
  /**
   * Update an item in the outline
   * @var id an id that's in the array of items
   * @return JSONOutlineSchemaItem or false if not found
   */
  updateItem(item, save = false) {
    // verify this is a legit item
    let safeItem = this.validateItem(item);
    for (var key in this.items) {
      // match the current item's ID to our safeItem passed in
      if (this.items[key].id == safeItem.id) {
        // overwrite the item
        this.items[key] = safeItem;
        // if we save, then we let that return the whole file
        if (save) {
          return this.save();
        }
        // this was successful
        return true;
      }
    }
    // we didn't find a match on the ID to bother saving an update
    return false;
  }
  /**
   * Load a schema from a file
   */
  async load(location) {
    if (fs.lstatSync(location).isFile()) {
      this.file = location;
      let fileData = null;
      try {
        fileData = JSON.parse(
          await fs.readFileSync(location, { encoding: "utf8", flag: "r" }),
        );
      } catch (error) {
        coreLog.siteRefused(location, error);
        throw error;
      }
      // Invariant: a site.json that exists but does not parse to an outline
      // object is never treated as an empty outline. Loading it throws, so no
      // request can go on to save the default "New site" outline over it
      // (haxcms-php: JSONOutlineSchema::load throws the same way).
      if (
        !fileData ||
        typeof fileData !== "object" ||
        Array.isArray(fileData)
      ) {
        const refused = new Error(
          "JSONOutlineSchema: " +
            path.basename(location) +
            " is not a valid JSON outline",
        );
        coreLog.siteRefused(location, refused);
        throw refused;
      }
      let vars = fileData;
      // Security: only the schema's own top-level keys are read from disk;
      // site.json can never set where the manifest is written (file)
      for (const key of JSONOutlineSchema.TOP_LEVEL_KEYS) {
        if (vars && Object.prototype.hasOwnProperty.call(vars, key)) {
          this[key] = vars[key];
        }
      }
      // Invariant: after a load, items are exactly the file's. Loading again
      // into the same outline must not keep pages the file no longer lists,
      // or a later save would write them back (mirrors haxcms-php, whose
      // site API refreshes the outline this way after the site write lock)
      this.items = [];
      // check for items and escalate to full JSONOutlineSchemaItem object
      // also ensures data matches only what is supported
      if (vars["items"]) {
        for (let key in vars["items"]) {
          let item = vars["items"][key];
          if (item) {
            let newItem = new JSONOutlineSchemaItem();
            // ids are strings (see normalizeOutlineId)
            newItem.id = JSONOutlineSchema.normalizeOutlineId(item.id);
            newItem.indent = item.indent;
            newItem.location = item.location;
            newItem.slug = item.slug;
            newItem.order = item.order;
            newItem.parent = JSONOutlineSchema.normalizeOutlineId(item.parent);
            newItem.title = item.title;
            newItem.description = item.description;
            // metadata can be anything so whatever
            newItem.metadata = item.metadata;
            this.items[key] = newItem;
          } else {
            console.warn(`invalid item at ${key}`);
          }
        }
      }
      if (watched.has(this)) {
        watched.get(this).pages = addressesOf(this.items);
      }
      return true;
    }
    return false;
  }
  /**
   * Get an item by ID
   */
  getItemById(id) {
    for (var i in this.items) {
      if (this.items[i].id === id) {
        return this.items[i];
      }
    }
    return false;
  }

  /**
   * Get a key by ID, useful to find previous and next items quickly
   */
  getItemKeyById(id) {
    for (var key in this.items) {
      if (this.items[key].id === id) {
        return key;
      }
    }
    return false;
  }

  /**
   * Get an item by property value
   */
  getItemByProperty(propName, value) {
    for (var id in this.items) {
      if (this.items[id][propName] === value) {
        return this.items[id];
      }
    }
    return false;
  }
  /**
   * Filter based on a set of parents built recursively
   */
  findBranch(id) {
    const items = this.orderTree(this.items);
    let decendentIds = [id];
    let children = [];
    children.push(this.getItemById(id));
    // walk items and find things that have parent as present id
    for (var key in items) {
      if (decendentIds.includes(items[key].parent)) {
        children.push(items[key]);
        decendentIds.push(items[key].id);
      }
    }
    return children;
  }

  // removed findChildenRecursively(): an unfinished stub with no callers whose
  // body referenced undeclared item/children/currentItems/idList/found/sorted
  // (strict-mode ReferenceErrors). findBranch() above covers the use case.
  // Security (SEC-SSRF): there is no getContentById() that fetch()es a
  // manifest-derived location without the SSRF guard. Page
  // content is read from disk via HAXCMSSite.getPageContent().
  /**
   * Save data back to the file system location
   */
  async save(reorder = true) {
    // on every save we ensure it's sorted in the right order
    if (reorder) {
      this.items = await this.orderTree(this.items);
    }
    // write canonical value types (see normalizeItemValues)
    this.items = this.items.map((item) =>
      JSONOutlineSchema.normalizeItemValues(item),
    );
    this.metadata = JSONOutlineSchema.normalizeSiteMetadata(this.metadata);
    const file = this.file;
    let output;
    let encodeError = null;
    try {
      // the canonical pretty JSON haxcms-php writes too (canonicalFormat.js,
      // haxtheweb/issues#3394); still throws for what JSON cannot hold
      output = canonicalFormat.prettyJson(this);
    } catch (e) {
      // e.g. a circular structure or a BigInt somewhere in the outline
      encodeError = e;
    }
    // Invariant: an outline that cannot be encoded is an error, never a
    // silent no-op: save() throws and site.json is left as it was. Mirrors
    // JSONOutlineSchema::save in haxcms-php.
    if (typeof output !== "string") {
      throw new Error(
        "JSONOutlineSchema: unable to encode " + path.basename(String(file)),
        encodeError ? { cause: encodeError } : undefined,
      );
    }
    JSONOutlineSchema.writeFileAtomic(file, output);
    const watch = watched.get(this);
    if (watch && watch.pages) {
      const before = watch.pages;
      const after = addressesOf(this.items);
      watch.pages = after;
      for (const [id, page] of after) {
        if (before.has(id) && before.get(id).slug !== page.slug) {
          await watch.listener(before, after);
          break;
        }
      }
    }
  }
  /**
   * Hear about pages whose address a save changed (haxtheweb/issues#3580).
   * Called after site.json is written, never when the write failed, with
   * every page's { slug, published } by id before and after. Ask before
   * load(). Mirrors JSONOutlineSchema::onPagesMoved in haxcms-php.
   * @param {(before: Map, after: Map) => Promise<void>} listener must not throw
   */
  onPagesMoved(listener) {
    watched.set(this, { listener, pages: null });
  }
  /**
   * This outline is read again from the same file as another: whoever hears
   * about that one's moved pages hears about this one's. Ask before load().
   * @param {JSONOutlineSchema} other
   */
  reportMovesLike(other) {
    if (watched.has(other)) {
      this.onPagesMoved(watched.get(other).listener);
    }
  }
  /**
   * Invariant: a site.json write is atomic. Readers and the next request see
   * either the previous file or the complete new one, never a truncated or
   * half-written file: the data goes to a temp file next to the target
   * (same directory, so the same filesystem), is flushed to disk, and is
   * then renamed over the target. A write that fails at any step throws,
   * removes the temp file and leaves the previous file as it was.
   * A symlinked target is written through to the file it points at.
   * Mirrors JSONOutlineSchema::writeFileAtomic in haxcms-php.
   */
  static writeFileAtomic(file, data) {
    let target = file;
    let mode = null;
    try {
      if (fs.lstatSync(target).isSymbolicLink()) {
        target = fs.realpathSync(target);
      }
      // keep the permissions the file had
      mode = fs.statSync(target).mode & 0o777;
    } catch {
      // no file yet: it is created
    }
    const directory = path.dirname(target);
    const temp = path.join(
      directory,
      "." +
        path.basename(target) +
        "." +
        crypto.randomBytes(8).toString("hex") +
        ".tmp",
    );
    try {
      fs.writeFileSync(
        temp,
        data,
        mode === null ? { flag: "wx" } : { flag: "wx", mode: mode },
      );
      JSONOutlineSchema.fsyncPath(temp, "r+", true);
      fs.renameSync(temp, target);
      traceRecorder.file("write", target);
    } catch (error) {
      try {
        fs.unlinkSync(temp);
      } catch {
        // never created, or already renamed
      }
      coreLog.writeFailed("writing", target, error);
      throw error;
    }
    // make the rename itself durable; not every platform can sync a directory
    JSONOutlineSchema.fsyncPath(directory, "r", false);
  }
  /**
   * fsync a path. With `required`, a failure other than "this filesystem
   * cannot fsync" throws (a full disk can surface only here).
   */
  static fsyncPath(target, flags, required) {
    let fd = null;
    try {
      fd = fs.openSync(target, flags);
      fs.fsyncSync(fd);
    } catch (error) {
      const unsupported =
        error &&
        ["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EISDIR", "EPERM"].indexOf(
          error.code,
        ) !== -1;
      if (required && !unsupported) {
        throw error;
      }
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // already closed
        }
      }
    }
  }
  /**
   * Invariant: an outline item id, and a parent that refers to one, is a
   * string (haxtheweb/json-outline-schema: id is a string, parent an id or
   * null). A hand-made site.json may hold integers (7); load() and every
   * save turn an integer into its decimal string ("7") so ids always
   * compare as strings. Only integers both backends read exactly (up to
   * 2^53 - 1) are converted; anything else (null, "", a string, a
   * fraction) is returned unchanged. Mirrors
   * JSONOutlineSchema::normalizeOutlineId in haxcms-php.
   */
  static normalizeOutlineId(value) {
    if (Number.isSafeInteger(value)) {
      // String(-0) is "0", as in PHP
      return String(value);
    }
    return value;
  }
  /**
   * Canonical value types for site.json, per haxtheweb/json-outline-schema:
   * item ids and parents are strings (normalizeOutlineId), top-level parent
   * is null, indent / order / timestamps are integers,
   * published / hideInMenu / hideTitle / locked are booleans, tags and relatedItems are
   * arrays. Older sites stored "1" / "" flags, numeric strings and
   * comma-separated tags; readers keep accepting those, every save writes
   * the canonical form. Meaning is preserved: published is only false for
   * an explicit false / 0 / "0" / "false" / "no" / "off" (the front end
   * treats anything but `false` as published), hideInMenu / locked are
   * only true for an explicit true / 1 / "1" / "true" / "yes" / "on".
   * Mirrors JSONOutlineSchema::normalizeItemValues in haxcms-php.
   */
  static normalizeItemValues(item) {
    if (!item || typeof item !== "object") {
      return item;
    }
    if ("id" in item) {
      item.id = JSONOutlineSchema.normalizeOutlineId(item.id);
    }
    if ("parent" in item) {
      item.parent = JSONOutlineSchema.normalizeOutlineId(item.parent);
    }
    if (item.parent === "" || item.parent === false) {
      item.parent = null;
    }
    ["indent", "order"].forEach((key) => {
      if (key in item) {
        item[key] = normalizeInteger(item[key]);
      }
    });
    const metadata = item.metadata;
    if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
      if ("published" in metadata) {
        metadata.published = !isFalseLike(metadata.published);
      }
      ["hideInMenu", "hideTitle", "locked"].forEach((flag) => {
        if (flag in metadata) {
          metadata[flag] = isTrueLike(metadata[flag]);
        }
      });
      ["created", "updated"].forEach((stamp) => {
        if (stamp in metadata) {
          metadata[stamp] = normalizeInteger(metadata[stamp]);
        }
      });
      ["tags", "relatedItems"].forEach((listKey) => {
        if (
          listKey in metadata &&
          metadata[listKey] !== null &&
          metadata[listKey] !== undefined
        ) {
          metadata[listKey] = normalizeList(metadata[listKey]);
        }
      });
    }
    return item;
  }
  /**
   * Canonical site-level metadata: metadata.site.tags as an array and
   * metadata.site.created / updated as integers.
   */
  static normalizeSiteMetadata(metadata) {
    if (
      !metadata ||
      typeof metadata !== "object" ||
      !metadata.site ||
      typeof metadata.site !== "object"
    ) {
      return metadata;
    }
    if (metadata.site.tags !== undefined && metadata.site.tags !== null) {
      metadata.site.tags = normalizeList(metadata.site.tags);
    }
    ["created", "updated"].forEach((stamp) => {
      if (stamp in metadata.site) {
        metadata.site[stamp] = normalizeInteger(metadata.site[stamp]);
      }
    });
    return metadata;
  }
  /**
   * Organize the items based on tree order. This makes front end navigation line up correctly
   */
  orderTree(items) {
    let sorted = [];
    // do an initial by order, on a copy: PHP's usort sorts its own copy of
    // the array, but Array sort sorts in place, and orderTree(this.manifest.items)
    // (llms.txt does this) must not re-sort the live manifest and change
    // which pages later feeds and saves list first among pages that share
    // an order
    const byOrder = Array.isArray(items) ? items.slice() : Object.values(items);
    byOrder.sort(compareByOrder);
    const childIndex = byOrder.every(
      (item) => item && typeof item.id === "string",
    )
      ? this.buildChildIndex()
      : null;
    if (childIndex) {
      this.orderRecurseIndexed(byOrder, sorted, new Set(), childIndex);
    } else {
      this.orderRecurse(byOrder, sorted);
    }
    // sanity check, should always be equal
    if (sorted.length == items.length) {
      return sorted;
    }
    // if it bombed just pass it through... again, sanity
    return items;
  }
  /**
   * Pages in the order a reader meets them: top-level pages by order, each
   * followed by its sub-pages by order, all the way down. The order pages
   * are stored in is not this order (a sub-page whose order is lower than
   * its parent's is stored ahead of it), so anything that needs "the page
   * before" or "the first page" asks here (haxtheweb/issues#3593). Kept
   * identical in haxcms-php (JSONOutlineSchema::readingOrder), checked on
   * both sides with test/fixtures/reading-order-vectors.json.
   *
   * A page whose parent is missing, or is itself, counts as top-level. Pages
   * with the same order keep the place they are stored in. Every page comes
   * out exactly once: pages only reachable through a loop of parents follow
   * the rest, in stored order.
   */
  static readingOrder(items) {
    const list = (
      Array.isArray(items) ? items : Object.values(items || {})
    ).filter((item) => item && typeof item === "object");
    const idOf = (value) => String(value);
    const known = new Set(list.map((item) => idOf(item.id)));
    const roots = [];
    const children = new Map();
    for (const item of list) {
      const parent = item.parent;
      if (
        parent === null ||
        parent === undefined ||
        parent === "" ||
        idOf(parent) === idOf(item.id) ||
        !known.has(idOf(parent))
      ) {
        roots.push(item);
        continue;
      }
      if (!children.has(idOf(parent))) {
        children.set(idOf(parent), []);
      }
      children.get(idOf(parent)).push(item);
    }
    const sorted = [];
    const placed = new Set();
    // a stack, not recursion: depth is whatever the outline holds
    const stack = roots.slice().sort(compareByOrder).reverse();
    while (stack.length > 0) {
      const item = stack.pop();
      if (placed.has(item)) {
        continue;
      }
      placed.add(item);
      sorted.push(item);
      const below = children.get(idOf(item.id));
      if (below) {
        const ordered = below.slice().sort(compareByOrder);
        for (let i = ordered.length - 1; i >= 0; i--) {
          stack.push(ordered[i]);
        }
      }
    }
    for (const item of list) {
      if (!placed.has(item)) {
        placed.add(item);
        sorted.push(item);
      }
    }
    return sorted;
  }
  readingOrder() {
    return JSONOutlineSchema.readingOrder(this.items);
  }
  /**
   * Sort a JOS
   */
  orderRecurse(currentItems, sorted = [], idList = []) {
    for (var key in currentItems) {
      let item = currentItems[key];
      // loose ==, as before: an id saved as a number still matches its
      // string form, so a page is never placed twice
      if (!idList.some((placedId) => placedId == item.id)) {
        idList.push(item.id);
        sorted.push(item);
        let children = [];
        for (var key2 in this.items) {
          let child = this.items[key2];
          if (child.parent == item.id) {
            children.push(child);
          }
        }
        // sort the kids
        children.sort(compareByOrder);
        // only walk deeper if there were children for this page
        if (children.length > 0) {
          this.orderRecurse(children, sorted, idList);
        }
      }
    }
  }
  /**
   * Parent id -> children (in this.items order) for orderRecurseIndexed, so
   * each page's children are a lookup instead of a scan of every item
   * (orderRecurse is O(n^2): 24ms at 1,000 pages, 68ms at 3,000, and it runs
   * on every manifest save).
   *
   * Returns null unless every id is a string and every parent is a string,
   * null or undefined. Only then is orderRecurse's loose == the same as
   * exact string matching, so the result is identical; anything else takes
   * the original orderRecurse path unchanged.
   */
  buildChildIndex() {
    const childIndex = new Map();
    for (var key in this.items) {
      const item = this.items[key];
      if (!item || typeof item.id !== "string") {
        return null;
      }
      const parent = item.parent;
      if (parent === null || parent === undefined) {
        continue;
      }
      if (typeof parent !== "string") {
        return null;
      }
      if (!childIndex.has(parent)) {
        childIndex.set(parent, []);
      }
      childIndex.get(parent).push(item);
    }
    return childIndex;
  }
  /**
   * orderRecurse with the child scan replaced by a childIndex lookup and the
   * placed-id list by a Set. Same visiting order and same output.
   */
  orderRecurseIndexed(currentItems, sorted, placed, childIndex) {
    for (var key in currentItems) {
      let item = currentItems[key];
      if (!placed.has(item.id)) {
        placed.add(item.id);
        sorted.push(item);
        const indexed = childIndex.get(item.id);
        if (indexed && indexed.length > 0) {
          // copy before sorting: the index is shared across the walk
          const children = indexed.slice();
          children.sort(compareByOrder);
          this.orderRecurseIndexed(children, sorted, placed, childIndex);
        }
      }
    }
  }
}
// A page's order as a number for sorting: a number or a numeric string
// counts as itself, anything else (missing, null, "x", true) counts as 0.
// haxcms-php JSONOutlineSchema::orderValue keeps the same rule, so pages
// with an unusable order land in the same place on both backends and on
// every Node version (a comparator that answered NaN let the engine decide).
const NUMERIC_ORDER =
  /^[ \t\n\r\v\f]*[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?[ \t\n\r\v\f]*$/;
function orderValue(order) {
  if (typeof order === "number") {
    return Number.isFinite(order) ? order : 0;
  }
  if (typeof order === "string" && NUMERIC_ORDER.test(order)) {
    const value = Number(order);
    return Number.isFinite(value) ? value : 0;
  }
  return 0;
}
// signed comparator (<0, 0, >0) by order; equal orders keep their place
function compareByOrder(a, b) {
  const aOrder = orderValue(a.order);
  const bOrder = orderValue(b.order);
  return aOrder === bOrder ? 0 : aOrder < bOrder ? -1 : 1;
}
function normalizeInteger(value) {
  if (typeof value === "string" && /^-?[0-9]+$/.test(value.trim())) {
    return parseInt(value.trim(), 10);
  }
  return value;
}
function isFalseLike(value) {
  if (value === false || value === 0) {
    return true;
  }
  return (
    typeof value === "string" &&
    ["0", "false", "no", "off"].includes(value.trim().toLowerCase())
  );
}
function isTrueLike(value) {
  if (value === true || value === 1) {
    return true;
  }
  return (
    typeof value === "string" &&
    ["1", "true", "yes", "on"].includes(value.trim().toLowerCase())
  );
}
// comma-separated string or array -> array of trimmed, non-empty, unique strings
function normalizeList(value) {
  const parts = Array.isArray(value)
    ? value
    : typeof value === "object"
      ? Object.values(value)
      : String(value).split(",");
  const list = [];
  parts.forEach((part) => {
    if (["string", "number", "boolean"].includes(typeof part)) {
      const trimmed = String(part).trim();
      if (trimmed !== "" && !list.includes(trimmed)) {
        list.push(trimmed);
      }
    }
  });
  return list;
}
// top-level site.json keys load() reads; items are rebuilt separately.
// Mirrors JSONOutlineSchema::TOP_LEVEL_KEYS in haxcms-php.
JSONOutlineSchema.TOP_LEVEL_KEYS = Object.freeze([
  "id",
  "title",
  "author",
  "description",
  "license",
  "metadata",
  "location",
]);
// the sort rule, shared with haxcms-php (test/fixtures/outline-order-vectors.json)
JSONOutlineSchema.orderValue = orderValue;
module.exports = JSONOutlineSchema;
