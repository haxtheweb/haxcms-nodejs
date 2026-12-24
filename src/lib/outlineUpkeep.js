"use strict";
/**
 * Outline upkeep shared by the single-page operations (create, move, indent,
 * outdent, set parent, delete). saveOutline writes the whole outline as the
 * outline designer sent it; it uses adoptChildren, for the pages a deleted
 * page leaves behind, and compactSiblingOrders once at the end.
 *
 * The rules kept here, the same in haxcms-php (lib/OutlineUpkeep.php):
 *  - after a single-page operation the pages under each parent are numbered
 *    0..n-1 with no gaps and no repeats, in the sequence a reader sees them.
 *    The front end numbers siblings by position when it loads the outline,
 *    so an order it sends ("after this page") means the same spot here.
 *  - `indent` is the page's depth: 0 at the top level, parent's indent + 1 below
 *  - a locked page is changed by nothing but unlocking it
 *  - a deleted page's children move up one level, into its place
 */

/**
 * The deepest a page may sit: a top-level page is level 1, its children
 * level 2 and so on (haxtheweb/issues#3466). Same cap in haxcms-php
 * (OutlineUpkeep::MAX_MENU_DEPTH) and outline-designer.
 */
const MAX_MENU_DEPTH = 10;

function parentOf(item) {
  if (
    !item ||
    item.parent === undefined ||
    item.parent === null ||
    item.parent === ""
  ) {
    return null;
  }
  return item.parent;
}

function orderOf(item) {
  const value = parseInt(item && item.order, 10);
  return Number.isFinite(value) ? value : 0;
}

/**
 * The pages under one parent, in the sequence a reader sees them: by order,
 * and where two share an order, by their position in the items array.
 */
function sortedSiblings(items = [], parentId = null) {
  const siblings = [];
  for (let i = 0; i < items.length; i++) {
    if (items[i] && parentOf(items[i]) === parentId) {
      siblings.push({ item: items[i], index: i });
    }
  }
  siblings.sort(
    (a, b) => orderOf(a.item) - orderOf(b.item) || a.index - b.index,
  );
  return siblings.map((entry) => entry.item);
}

/**
 * When pages under one parent share an order value (or hold one that is not
 * a whole number), renumber that group 0..n-1 in the sequence they are
 * already shown in. A group whose orders are distinct is left as it is.
 * @returns {boolean} whether anything was renumbered
 */
function healSiblingOrder(items = [], parentId = null) {
  const siblings = sortedSiblings(items, parentId);
  const seen = new Set();
  let broken = false;
  for (let i = 0; i < siblings.length; i++) {
    const raw = siblings[i].order;
    const value = parseInt(raw, 10);
    if (
      !Number.isFinite(value) ||
      String(value) !== String(raw) ||
      seen.has(value)
    ) {
      broken = true;
      break;
    }
    seen.add(value);
  }
  if (!broken) {
    return false;
  }
  for (let i = 0; i < siblings.length; i++) {
    siblings[i].order = i;
  }
  return true;
}

/**
 * Number the pages under every parent 0..n-1 in the sequence they are shown
 * in (by order, then position in the items array), so orders have no gaps
 * and no repeats. `except` is left out and keeps its order: a page that is
 * about to be placed by an order the client counted without it.
 * @returns {boolean} whether any order changed
 */
function compactSiblingOrders(items = [], except = null) {
  const parents = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item && item !== except && !parents.includes(parentOf(item))) {
      parents.push(parentOf(item));
    }
  }
  let changed = false;
  for (let p = 0; p < parents.length; p++) {
    const siblings = sortedSiblings(items, parents[p]).filter(
      (item) => item !== except,
    );
    for (let i = 0; i < siblings.length; i++) {
      if (siblings[i].order !== i) {
        siblings[i].order = i;
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * A page was just placed at page.order under its parent. When a sibling
 * already holds that order, move it and every sibling after it down one so
 * the page takes the spot it asked for.
 */
function makeRoomFor(items = [], page = null) {
  if (!page) {
    return;
  }
  const parentId = parentOf(page);
  const wanted = orderOf(page);
  let taken = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (
      item &&
      item !== page &&
      parentOf(item) === parentId &&
      orderOf(item) === wanted
    ) {
      taken = true;
      break;
    }
  }
  if (!taken) {
    return;
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (
      item &&
      item !== page &&
      parentOf(item) === parentId &&
      orderOf(item) >= wanted
    ) {
      item.order = orderOf(item) + 1;
    }
  }
}

/** Highest order among the pages under a parent, -1 when it has none. */
function lastSiblingOrder(items = [], parentId = null, except = null) {
  let max = -1;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (
      item &&
      item !== except &&
      parentOf(item) === parentId &&
      orderOf(item) > max
    ) {
      max = orderOf(item);
    }
  }
  return max;
}

/**
 * Set every page's indent to its depth. A parent that is not in the outline
 * counts as one level; a parent chain that loops counts as the top level,
 * so this always ends.
 */
function syncIndentToDepth(items = []) {
  const byId = new Map();
  for (let i = 0; i < items.length; i++) {
    if (items[i] && items[i].id !== undefined && items[i].id !== null) {
      byId.set(String(items[i].id), items[i]);
    }
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item) {
      continue;
    }
    let depth = 0;
    let cursor = item;
    const visited = new Set();
    while (cursor) {
      const parentId = parentOf(cursor);
      if (parentId === null) {
        break;
      }
      const key = String(parentId);
      if (visited.has(key)) {
        depth = 0;
        break;
      }
      if (!byId.has(key)) {
        // a parent that is not in the outline still counts as one level
        depth++;
        break;
      }
      visited.add(key);
      depth++;
      cursor = byId.get(key);
    }
    item.indent = depth;
  }
}

/**
 * A page was deleted: its children (the pages in items whose parent is its
 * id) move up one level into the deleted page's place. They go under its
 * parent, starting at its order and keeping their own order among
 * themselves; the siblings after that slot move down to make room.
 * `deleted` is { id, parent, order } as the page was before it was removed.
 * Returns the pages that moved, so the caller can re-slug them and their
 * branches and set indents.
 */
function adoptChildren(items = [], deleted = null) {
  if (!deleted || deleted.id === undefined || deleted.id === null) {
    return [];
  }
  const id = String(deleted.id);
  const children = items
    .filter(
      (item) =>
        item && parentOf(item) !== null && String(parentOf(item)) === id,
    )
    .sort((a, b) => orderOf(a) - orderOf(b));
  if (children.length === 0) {
    return [];
  }
  const newParent = parentOf(deleted);
  const slot = orderOf(deleted);
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (
      item &&
      children.indexOf(item) === -1 &&
      parentOf(item) === newParent &&
      orderOf(item) > slot
    ) {
      item.order = orderOf(item) + children.length - 1;
    }
  }
  for (let i = 0; i < children.length; i++) {
    children[i].parent = newParent;
    children[i].order = slot + i;
  }
  return children;
}

/**
 * The page a site's home address (/) shows, by the rule the front end's
 * router uses: the site's homePageId when that page exists and is published,
 * otherwise the first page a reader sees in the outline (the top-level page
 * with the lowest order). site.json lists pages in any order (an import
 * writes children before parents), so its first entry is not the home page.
 * With no top-level page at all, the first entry, as before. Mirrors
 * haxcms-php OutlineUpkeep::homePageItem.
 */
function homePageItem(manifest) {
  const items = manifest && Array.isArray(manifest.items) ? manifest.items : [];
  if (items.length === 0) {
    return null;
  }
  const site =
    manifest.metadata && manifest.metadata.site ? manifest.metadata.site : {};
  if (site.homePageId) {
    const configured = items.find(
      (item) => item && String(item.id) === String(site.homePageId),
    );
    if (
      configured &&
      !(configured.metadata && configured.metadata.published === false)
    ) {
      return configured;
    }
  }
  const top = sortedSiblings(items, null).filter(
    (item) => item.id !== undefined && item.id !== null,
  );
  return top.length > 0 ? top[0] : items[0];
}

function isLocked(page) {
  return !!(
    page &&
    page.metadata &&
    (page.metadata.locked === true || page.metadata.locked === "true")
  );
}

/**
 * The level a page with this parent id sits at: 1 at the top level, the
 * parent's level + 1 below it. A chain that loops or reaches a parent not in
 * items stops there, so this always ends.
 */
function levelUnder(items = [], parentId = null) {
  const byId = new Map();
  for (const item of items) {
    if (item && item.id !== undefined && item.id !== null) {
      byId.set(String(item.id), item);
    }
  }
  let level = 1;
  const seen = new Set();
  let current = parentId;
  while (
    current !== null &&
    current !== undefined &&
    current !== "" &&
    byId.has(String(current)) &&
    !seen.has(String(current))
  ) {
    seen.add(String(current));
    level++;
    current = parentOf(byId.get(String(current)));
  }
  return level;
}

/**
 * How many levels page's branch spans: 1 for a page with no children.
 */
function branchHeight(items = [], page) {
  const children = new Map();
  for (const item of items) {
    const parentId = parentOf(item);
    if (parentId !== null) {
      const key = String(parentId);
      if (!children.has(key)) {
        children.set(key, []);
      }
      children.get(key).push(item);
    }
  }
  let height = 0;
  let level = [page];
  const seen = new Set([String(page.id)]);
  while (level.length > 0) {
    height++;
    const next = [];
    for (const node of level) {
      for (const child of children.get(String(node.id)) || []) {
        if (!seen.has(String(child.id))) {
          seen.add(String(child.id));
          next.push(child);
        }
      }
    }
    level = next;
  }
  return height;
}

/**
 * True when putting page under newParentId would leave a page of its branch
 * deeper than MAX_MENU_DEPTH and deeper than that branch sits now, so a
 * branch already past the cap (made before it) can still move up or
 * sideways. items is the outline before the move.
 */
function moveTooDeep(items, page, newParentId) {
  const height = branchHeight(items, page);
  const after = levelUnder(items, newParentId) + height - 1;
  const now = levelUnder(items, parentOf(page)) + height - 1;
  return after > MAX_MENU_DEPTH && after > now;
}

/**
 * True when a bulk create would put one of its new pages deeper than
 * MAX_MENU_DEPTH. Pages earlier in the list count as parents of later ones;
 * entries marked delete are skipped (createNode does not add them). Same as
 * haxcms-php OutlineUpkeep::bulkTooDeep.
 */
function bulkTooDeep(items = [], entries = []) {
  const sim = Array.isArray(items) ? items.slice() : [];
  let n = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== "object" || entry.delete == true) {
      continue;
    }
    const parent =
      typeof entry.parent === "string" && entry.parent !== ""
        ? entry.parent
        : null;
    if (parent !== null && levelUnder(sim, parent) > MAX_MENU_DEPTH) {
      return true;
    }
    const id =
      (typeof entry.id === "string" || typeof entry.id === "number") &&
      String(entry.id) !== ""
        ? String(entry.id)
        : "\u0000new-" + n++;
    sim.push({ id, parent });
  }
  return false;
}

/**
 * What a page says about itself, for telling whether a save changed it:
 * everything site.json holds for the page except the dates and the file list
 * a save rebuilds on its own. An absent value and an empty one (false, "",
 * null, an empty list or object) read the same, so a save that only writes a
 * default out in full is not a change. Its order and its depth (which follows
 * from its parent) are left out: a page added above it moves it down without
 * changing it. A page that itself changed place is found by movedAmongSiblings.
 * Same in haxcms-php
 * OutlineUpkeep::pageState.
 * @param {object} page an outline item
 * @returns {string}
 */
function pageState(page) {
  const tidy = (value) => {
    if (value === null || value === undefined || value === false) {
      return null;
    }
    if (value === "") {
      return null;
    }
    if (Array.isArray(value)) {
      return value.length ? value.map(tidy) : null;
    }
    if (typeof value === "object") {
      const out = {};
      for (const key of Object.keys(value).sort()) {
        const kept = tidy(value[key]);
        if (kept !== null) {
          out[key] = kept;
        }
      }
      return Object.keys(out).length ? out : null;
    }
    return String(value);
  };
  const metadata = { ...page.metadata };
  delete metadata.updated;
  delete metadata.created;
  delete metadata.files;
  return JSON.stringify(
    tidy({
      title: page.title,
      slug: page.slug,
      description: page.description,
      parent: page.parent,
      location: page.location,
      metadata,
    }),
  );
}

// the pages in the sequence a reader sees them: by order, then by position in
// the items array
function inReadingOrder(items) {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => orderOf(a.item) - orderOf(b.item) || a.index - b.index)
    .map((entry) => entry.item);
}

// for each entry, the length of the longest rising run (gaps allowed) that
// ends with it
function risingLengths(values) {
  const tails = [];
  return values.map((value) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (tails[middle] < value) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    tails[low] = value;
    return low + 1;
  });
}

/**
 * The pages that changed place among their siblings, not counting the ones
 * that only made room: of the pages that were under the same parent before,
 * those outside the longest run still in its old sequence. When that run can
 * be chosen in more than one way (two neighbors traded places), nothing says
 * which one was moved, so each page in doubt counts as moved. Same in
 * haxcms-php OutlineUpkeep::movedAmongSiblings.
 * @param {Array} items outline items after the save
 * @param {Map} known rememberPages() from before it
 * @returns {Set<string>} page ids
 */
function movedAmongSiblings(items, known) {
  const groups = new Map();
  for (const item of inReadingOrder(items)) {
    const before = known.get(String(item.id));
    const parent = parentOf(item);
    if (before && before.parent === parent) {
      if (!groups.has(parent)) {
        groups.set(parent, []);
      }
      groups.get(parent).push({ id: String(item.id), place: before.place });
    }
  }
  const moved = new Set();
  for (const pages of groups.values()) {
    const places = pages.map((page) => page.place);
    const upTo = risingLengths(places);
    const from = risingLengths(places.map((place) => -place).reverse());
    from.reverse();
    const longest = upTo.reduce((most, length) => Math.max(most, length), 0);
    const choices = new Map();
    pages.forEach((page, i) => {
      if (upTo[i] + from[i] - 1 === longest) {
        choices.set(upTo[i], (choices.get(upTo[i]) || 0) + 1);
      }
    });
    pages.forEach((page, i) => {
      if (upTo[i] + from[i] - 1 !== longest || choices.get(upTo[i]) !== 1) {
        moved.add(page.id);
      }
    });
  }
  return moved;
}

/**
 * The pages as they are before a bulk save: id -> { state, parent, place,
 * updated }, where place is its position in reading order.
 * @param {Array} items outline items
 * @returns {Map<string, {state: string, parent: *, place: number, updated: *}>}
 */
function rememberPages(items) {
  const known = new Map();
  inReadingOrder(items).forEach((item, place) => {
    known.set(String(item.id), {
      state: pageState(item),
      parent: parentOf(item),
      place,
      updated: item.metadata ? item.metadata.updated : undefined,
    });
  });
  return known;
}

/**
 * A bulk save sends every page, but "updated" says when a page last changed:
 * a page that comes out of the save as it went in, in the same place among its
 * siblings, gets its date back (haxtheweb/issues#3559). Same in haxcms-php
 * OutlineUpkeep::keepUnchangedDates.
 * @param {Array} items outline items after the save
 * @param {Map} known rememberPages() from before it
 * @param {Set<string>} rewritten ids of pages whose content this save wrote
 */
function keepUnchangedDates(items, known, rewritten) {
  const moved = movedAmongSiblings(items, known);
  for (const item of items) {
    const before = known.get(String(item.id));
    if (
      before &&
      before.updated !== undefined &&
      item.metadata &&
      !rewritten.has(String(item.id)) &&
      !moved.has(String(item.id)) &&
      before.state === pageState(item)
    ) {
      item.metadata.updated = before.updated;
    }
  }
}

module.exports = {
  pageState,
  rememberPages,
  movedAmongSiblings,
  keepUnchangedDates,
  bulkTooDeep,
  MAX_MENU_DEPTH,
  levelUnder,
  branchHeight,
  moveTooDeep,
  parentOf,
  orderOf,
  sortedSiblings,
  healSiblingOrder,
  compactSiblingOrders,
  makeRoomFor,
  lastSiblingOrder,
  syncIndentToDepth,
  adoptChildren,
  isLocked,
  homePageItem,
};
