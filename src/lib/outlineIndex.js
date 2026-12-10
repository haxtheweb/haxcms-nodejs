/**
 * Lookup maps for one saveOutline request (haxtheweb/issues#3293).
 *
 * saveOutline looks pages up by id and checks slugs for uniqueness once or
 * more per page it saves. Each of those scanned every page in the outline,
 * so a save cost grew with the square of the page count. An OutlineIndex
 * answers the same questions from maps.
 *
 * Invariant: every answer is the one the scan would give, for the outline
 * as it is at that moment. The index never decides anything itself:
 * - by id: used only while every page id is a distinct string. Otherwise,
 *   and for an id that is not a string, the scan answers (loose == matching
 *   between numbers and strings, duplicate ids: the scan's first match).
 *   A hit is checked against the live outline before it is returned; a page
 *   that moved, was replaced or is gone rebuilds the map.
 * - by slug: only while saveOutline's item loop runs (enableSlugs /
 *   disableSlugs). Candidates come back in outline order and are checked
 *   against their live slug, so the uniqueness loop is replayed step for
 *   step, with the same numbering and the same "this page already has it"
 *   early return. A page's slug can change between lookups only through
 *   the page being saved, which is re-read on every lookup (touch).
 * - check mode (HAXCMS_OUTLINE_INDEX_CHECK=1, on by default under node
 *   --test): every answer is also computed by the scan and a difference
 *   throws, so the test suites prove the two agree.
 * - HAXCMS_OUTLINE_INDEX=off turns the index off; every lookup scans.
 *
 * Mirrors OutlineIndex in haxcms-php.
 */
class OutlineIndex {
  constructor(site) {
    this.site = site;
    this.check = OutlineIndex.checking();
    this.items = null;
    this.length = -1;
    // id -> { item, pos }
    this.byId = null;
    this.idsUsable = false;
    // slug index (item loop only)
    this.slugsEnabled = false;
    this.slugItems = null;
    this.slugLength = -1;
    // slug (string) -> ascending positions
    this.bySlug = null;
    // positions whose slug is not a string: always compared with ==
    this.looseSlugs = null;
    // position -> slug as indexed
    this.indexedSlug = null;
    // position -> item as indexed
    this.indexedItem = null;
    // the page the last slug lookup was for
    this.lastPage = null;
  }

  static enabled() {
    return process.env.HAXCMS_OUTLINE_INDEX !== "off";
  }

  static checking() {
    if (process.env.HAXCMS_OUTLINE_INDEX_CHECK === "1") {
      return true;
    }
    if (process.env.HAXCMS_OUTLINE_INDEX_CHECK === "0") {
      return false;
    }
    // node --test runs each test file with NODE_TEST_CONTEXT set
    return typeof process.env.NODE_TEST_CONTEXT === "string";
  }

  liveItems() {
    const manifest = this.site && this.site.manifest;
    return manifest && Array.isArray(manifest.items) ? manifest.items : null;
  }

  rebuildIds() {
    const items = this.liveItems();
    this.items = items;
    this.length = items ? items.length : -1;
    this.byId = new Map();
    this.idsUsable = !!items;
    if (!items) {
      return;
    }
    this.indexIds(items, 0);
  }

  indexIds(items, from) {
    for (let pos = from; pos < items.length; pos++) {
      const item = items[pos];
      if (
        !item ||
        typeof item !== "object" ||
        typeof item.id !== "string" ||
        this.byId.has(item.id)
      ) {
        this.idsUsable = false;
        this.byId = null;
        return;
      }
      this.byId.set(item.id, { item: item, pos: pos });
    }
  }

  /**
   * The entry for a string id, or null when the map cannot answer.
   * undefined: no page has this id.
   */
  entryFor(id) {
    const items = this.liveItems();
    if (
      items &&
      items === this.items &&
      this.idsUsable &&
      items.length > this.length
    ) {
      // pages appended (manifest.addItem): index just those. A page that
      // replaced one already indexed is caught when its id is looked up
      const from = this.length;
      this.length = items.length;
      this.indexIds(items, from);
    } else if (items !== this.items || !items || items.length !== this.length) {
      this.rebuildIds();
    }
    if (!this.idsUsable) {
      return null;
    }
    let entry = this.byId.get(id);
    if (entry && items[entry.pos] !== entry.item) {
      // moved or replaced since the map was built
      this.rebuildIds();
      if (!this.idsUsable) {
        return null;
      }
      entry = this.byId.get(id);
    }
    return entry;
  }

  /**
   * site.loadNode(uuid): the first page whose id == uuid, or false
   */
  loadNode(uuid, scan) {
    let answer;
    const entry = typeof uuid === "string" ? this.entryFor(uuid) : null;
    if (entry === null) {
      return scan();
    }
    answer = entry ? entry.item : false;
    if (this.check) {
      const scanned = scan();
      if (scanned !== answer) {
        throw new Error("OutlineIndex mismatch: loadNode(" + uuid + ")");
      }
    }
    return answer;
  }

  /**
   * manifest.getItemById(id): the first page whose id === id, or false
   */
  getItemById(id, scan) {
    if (typeof id !== "string") {
      return scan();
    }
    const entry = this.entryFor(id);
    if (entry === null) {
      return scan();
    }
    const answer = entry ? entry.item : false;
    if (this.check) {
      if (scan() !== answer) {
        throw new Error("OutlineIndex mismatch: getItemById(" + id + ")");
      }
    }
    return answer;
  }

  enableSlugs() {
    this.slugsEnabled = true;
    this.slugItems = null;
    this.lastPage = null;
  }

  disableSlugs() {
    this.slugsEnabled = false;
    this.slugItems = null;
    this.bySlug = null;
    this.looseSlugs = null;
    this.indexedSlug = null;
    this.indexedItem = null;
    this.lastPage = null;
  }

  addSlugPosition(pos) {
    const item = this.slugItems[pos];
    const slug = item && typeof item === "object" ? item.slug : undefined;
    this.indexedItem[pos] = item;
    this.indexedSlug[pos] = slug;
    if (typeof slug === "string") {
      let list = this.bySlug.get(slug);
      if (!list) {
        list = [];
        this.bySlug.set(slug, list);
      }
      insertSorted(list, pos);
    } else {
      insertSorted(this.looseSlugs, pos);
    }
  }

  removeSlugPosition(pos) {
    const slug = this.indexedSlug[pos];
    const list =
      typeof slug === "string" ? this.bySlug.get(slug) : this.looseSlugs;
    if (list) {
      const at = list.indexOf(pos);
      if (at !== -1) {
        list.splice(at, 1);
      }
    }
  }

  rebuildSlugs(items) {
    this.slugItems = items;
    this.slugLength = items.length;
    this.bySlug = new Map();
    this.looseSlugs = [];
    this.indexedSlug = new Array(items.length);
    this.indexedItem = new Array(items.length);
    for (let pos = 0; pos < items.length; pos++) {
      this.addSlugPosition(pos);
    }
  }

  /**
   * Bring the slug index up to date with the live outline: pages appended
   * since are added, and `page` (the page being saved, whose slug changes
   * between lookups) is re-read. Returns false when it cannot be trusted.
   */
  syncSlugs(page) {
    const items = this.liveItems();
    if (!items) {
      return false;
    }
    // the page being saved is found by id: without the id map its slug
    // could not be re-read, so the slug index does not answer
    this.entryFor("");
    if (!this.idsUsable) {
      return false;
    }
    if (
      items !== this.slugItems ||
      items.length < this.slugLength ||
      this.bySlug === null
    ) {
      this.rebuildSlugs(items);
    } else if (items.length > this.slugLength) {
      // pages appended (manifest.addItem)
      const from = this.slugLength;
      this.slugLength = items.length;
      for (let pos = from; pos < items.length; pos++) {
        this.addSlugPosition(pos);
      }
    }
    // between two lookups only the page being saved changes its slug: the
    // one before it got its final slug after its last lookup, so re-read it
    if (this.lastPage && this.lastPage !== page) {
      this.touch(this.lastPage);
    }
    if (page && typeof page === "object") {
      this.touch(page);
      this.lastPage = page;
    }
    return true;
  }

  /**
   * Re-read the slug of a page that may have changed since it was indexed
   */
  touch(page) {
    if (!this.bySlug || typeof page.id !== "string") {
      return;
    }
    const entry = this.entryFor(page.id);
    if (!entry || entry.item !== page) {
      return;
    }
    const pos = entry.pos;
    if (pos >= this.slugLength) {
      return;
    }
    if (this.indexedItem[pos] === page && this.indexedSlug[pos] === page.slug) {
      return;
    }
    this.removeSlugPosition(pos);
    this.addSlugPosition(pos);
  }

  /**
   * Positions, ascending, of the pages whose slug == candidate (a string),
   * read from the live outline. null: rebuild needed.
   */
  candidates(candidate) {
    const items = this.slugItems;
    const exact = this.bySlug.get(candidate) || [];
    const loose = this.looseSlugs;
    const merged = [];
    let a = 0;
    let b = 0;
    while (a < exact.length || b < loose.length) {
      let pos;
      if (b >= loose.length || (a < exact.length && exact[a] < loose[b])) {
        pos = exact[a++];
      } else {
        pos = loose[b++];
      }
      const item = items[pos];
      if (item !== this.indexedItem[pos]) {
        // replaced in place since indexed
        return null;
      }
      if (candidate == item.slug) {
        merged.push(pos);
      }
    }
    return merged;
  }

  /**
   * The uniqueness loop of getUniqueSlugName, from maps: returns the slug
   * the scan would return, or undefined when the index cannot answer.
   */
  uniqueSlug(slug, rSlug, page, scan) {
    if (!this.slugsEnabled || !this.syncSlugs(page)) {
      return undefined;
    }
    let answer = this.replayUniqueSlug(slug, rSlug, page);
    if (answer === undefined) {
      // an item was replaced in place: rebuild once and replay
      this.rebuildSlugs(this.liveItems());
      if (page && typeof page === "object") {
        this.touch(page);
      }
      answer = this.replayUniqueSlug(slug, rSlug, page);
      if (answer === undefined) {
        return undefined;
      }
    }
    if (this.check) {
      const scanned = scan();
      if (scanned !== answer) {
        throw new Error(
          "OutlineIndex mismatch: getUniqueSlugName(" +
            rSlug +
            ") " +
            answer +
            " != " +
            scanned,
        );
      }
    }
    return answer;
  }

  replayUniqueSlug(slug, rSlug, page) {
    const items = this.slugItems;
    let loop = 0;
    // the scan walks the outline in passes; `after` is the position of the
    // last match in this pass
    let after = -1;
    let bumped = false;
    for (;;) {
      const list = this.candidates(rSlug);
      if (list === null) {
        return undefined;
      }
      let next = -1;
      for (let k = 0; k < list.length; k++) {
        if (list[k] > after) {
          next = list[k];
          break;
        }
      }
      if (next === -1) {
        // the rest of this pass matches nothing
        if (!bumped) {
          return rSlug;
        }
        // another pass from the top
        after = -1;
        bumped = false;
        continue;
      }
      const item = items[next];
      if (page != null && item.id == page.id) {
        return rSlug;
      }
      loop++;
      rSlug = slug + "-" + loop;
      bumped = true;
      after = next;
    }
  }
}

function insertSorted(list, value) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid] < value) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  list.splice(lo, 0, value);
}

module.exports = { OutlineIndex };
