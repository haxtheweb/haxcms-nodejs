const { stripTags } = require("./phpStrings.js");
const { HAXCMS } = require("./HAXCMS.js");
const { reserveSlugRoutes } = require("./slugRules.js");
const {
  sanitizeURLValue,
  sanitizeMetadataValue,
} = require("./sanitizeContent.js");
const { planItemSave, checkParent, checkSlug } = require("./itemSave.js");
const { platformAllows } = require("./platformFeatures.js");
const { describePageImage } = require("./pageImageInfo.js");
const FileContentScanner = require("./FileContentScanner.js");
const {
  toPlainText,
  isBlankPageTitle,
  DEFAULT_PAGE_TITLE,
} = require("./sanitizePageMetadata.js");

const PAGE_DETAIL_OPERATIONS = new Set([
  "setTitle",
  "setDescription",
  "setTags",
  "setIcon",
  "setMedia",
  "setImage",
  "setRelatedItems",
  "setLocked",
  "setPublished",
  "setHideInMenu",
]);

const {
  parentOf,
  orderOf,
  sortedSiblings,
  compactSiblingOrders,
  makeRoomFor,
  lastSiblingOrder,
  syncIndentToDepth,
  isLocked,
  moveTooDeep,
} = require("./outlineUpkeep.js");

function createStatusError(
  status = 500,
  message = "Unable to complete node operation",
  options = {},
) {
  const statusError = new Error(message);
  statusError.status = status;
  if (options.featureDisabled === true) {
    statusError.featureDisabled = true;
  }
  if (typeof options.reason === "string") {
    statusError.reason = options.reason;
  }
  return statusError;
}

function normalizeOperation(operationValue) {
  if (typeof operationValue === "string") {
    const cleanOperation = operationValue.trim();
    if (cleanOperation !== "") {
      return cleanOperation;
    }
  }
  return null;
}

function ensureMetadataObject(page) {
  if (!page.metadata || typeof page.metadata !== "object") {
    page.metadata = {};
  }
}

function isPathautoEnabled(site) {
  return (
    site &&
    site.manifest &&
    site.manifest.metadata &&
    site.manifest.metadata.site &&
    site.manifest.metadata.site.settings &&
    site.manifest.metadata.site.settings.pathauto === true
  );
}

function isOverridePathauto(page) {
  return page && page.metadata && page.metadata.overridePathauto === true;
}

/**
 * Re-slug every descendant of the pages in changedIds from its own title,
 * so a parent's new slug segment reaches the whole branch. A descendant with
 * overridePathauto keeps its slug, and so does its own branch. Shared by
 * saveNodeDetails (setTitle / setParent) and saveNode; mirrors the
 * $changedIds loop in haxcms-php saveNode.php / saveNodeDetails.php.
 */
function cascadeSlugUpdates(site, items, changedIds) {
  let keepGoing = true;
  while (keepGoing) {
    keepGoing = false;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (
        item &&
        item.parent &&
        changedIds.indexOf(item.parent) !== -1 &&
        changedIds.indexOf(item.id) === -1
      ) {
        const childOverride = isOverridePathauto(item);
        if (!childOverride) {
          const childCleanTitle = HAXCMS.cleanTitle(item.title);
          item.slug = site.getUniqueSlugName(childCleanTitle, item, true);
          changedIds.push(item.id);
          keepGoing = true;
        }
      }
    }
  }
}

function applyMetadataMutation(
  page,
  details = {},
  operation = null,
  site = null,
  items = null,
) {
  switch (operation) {
    case "setTitle":
      if (
        Object.prototype.hasOwnProperty.call(details, "title") &&
        details.title !== ""
      ) {
        // stored without leading or trailing white space, like every
        // other write path and the CLI
        page.title = stripTags(details.title).trim();
        // white space or the text "null" is no title
        if (isBlankPageTitle(page.title)) {
          page.title = DEFAULT_PAGE_TITLE;
        }
        // If pathauto is on and overridePathauto is not set, regenerate the slug and cascade
        if (isPathautoEnabled(site) && !isOverridePathauto(page)) {
          const cleanTitle = HAXCMS.cleanTitle(page.title);
          page.slug = site.getUniqueSlugName(cleanTitle, page, true);
          if (items) {
            site.manifest.items = items;
            cascadeSlugUpdates(site, items, [page.id]);
          }
        }
      }
      break;
    case "setDescription":
      if (Object.prototype.hasOwnProperty.call(details, "description")) {
        if (details.description !== "") {
          page.description = stripTags(details.description);
        } else {
          page.description = "";
        }
      }
      break;
    case "setTags":
      ensureMetadataObject(page);
      if (Object.prototype.hasOwnProperty.call(details, "tags")) {
        if (details.tags !== "" && details.tags !== null) {
          page.metadata.tags = toPlainText(details.tags);
        } else {
          delete page.metadata.tags;
        }
      }
      break;
    case "setIcon":
      ensureMetadataObject(page);
      if (Object.prototype.hasOwnProperty.call(details, "icon")) {
        if (details.icon !== "" && details.icon !== null) {
          page.metadata.icon = sanitizeMetadataValue(details.icon, false);
        } else {
          delete page.metadata.icon;
        }
      }
      break;
    case "setMedia":
    case "setImage": {
      ensureMetadataObject(page);
      let imageValue = null;
      if (Object.prototype.hasOwnProperty.call(details, "image")) {
        imageValue = details.image;
      } else if (Object.prototype.hasOwnProperty.call(details, "media")) {
        imageValue = details.media;
      }
      if (imageValue !== null) {
        // a value that is blank once cleaned removes the image instead of
        // saving "" (haxcms-php does the same, haxtheweb/issues#3394)
        // only a string is an image: String() of a list would save its
        // items as a URL (haxcms-php refuses the same way)
        const cleanImage =
          typeof imageValue === "string" && imageValue !== ""
            ? sanitizeURLValue(imageValue, "")
            : "";
        const before = page.metadata.image;
        if (typeof cleanImage === "string" && cleanImage.trim() !== "") {
          page.metadata.image = cleanImage;
        } else {
          delete page.metadata.image;
        }
        // a framing belongs to the image it framed (haxtheweb/issues#2976)
        if (
          page.metadata.image !== before &&
          Object.prototype.hasOwnProperty.call(page.metadata, "imageFraming")
        ) {
          delete page.metadata.imageFraming;
        }
      }
      break;
    }
    case "setRelatedItems":
      ensureMetadataObject(page);
      if (Object.prototype.hasOwnProperty.call(details, "relatedItems")) {
        if (details.relatedItems !== "" && details.relatedItems !== null) {
          page.metadata.relatedItems = sanitizeMetadataValue(
            details.relatedItems,
          );
        } else {
          delete page.metadata.relatedItems;
        }
      }
      break;
    case "setLocked":
      ensureMetadataObject(page);
      if (Object.prototype.hasOwnProperty.call(details, "locked")) {
        page.metadata.locked = Boolean(details.locked);
      }
      break;
    case "setPublished":
      ensureMetadataObject(page);
      if (Object.prototype.hasOwnProperty.call(details, "published")) {
        page.metadata.published = Boolean(details.published);
      }
      break;
    case "setHideInMenu":
      ensureMetadataObject(page);
      if (Object.prototype.hasOwnProperty.call(details, "hideInMenu")) {
        page.metadata.hideInMenu = Boolean(details.hideInMenu);
      }
      break;
    case "setSlug":
      if (
        Object.prototype.hasOwnProperty.call(details, "slug") &&
        details.slug !== ""
      ) {
        // no segment may be the reserved "x" route
        page.slug = reserveSlugRoutes(HAXCMS.generateSlugName(details.slug));
        // When user manually sets a slug, mark it as overridden so pathauto won't overwrite it
        ensureMetadataObject(page);
        page.metadata.overridePathauto = true;
      }
      break;
    case "setOverridePathauto":
      ensureMetadataObject(page);
      if (Object.prototype.hasOwnProperty.call(details, "overridePathauto")) {
        page.metadata.overridePathauto = Boolean(details.overridePathauto);
      }
      break;
    default:
      break;
  }
}

const OUTLINE_OPERATIONS = new Set([
  "moveUp",
  "moveDown",
  "indent",
  "outdent",
  "setParent",
]);

/** Re-slug the page from its title under its current parent, then its branch. */
function reslugPageAndBranch(site, page, items) {
  if (isPathautoEnabled(site) && !isOverridePathauto(page)) {
    const cleanTitle = HAXCMS.cleanTitle(page.title);
    page.slug = site.getUniqueSlugName(cleanTitle, page, true);
    if (items) {
      site.manifest.items = items;
      cascadeSlugUpdates(site, items, [page.id]);
    }
  }
}

// a move that would nest a page deeper than the outline allows; nothing is
// written. The number is MAX_MENU_DEPTH (outlineUpkeep.js).
function tooDeepError() {
  return createStatusError(400, "Pages can be nested at most 10 levels deep", {
    reason: "tooDeep",
  });
}

function applyOutlineMutation(
  site,
  page,
  items = [],
  details = {},
  operation = null,
) {
  if (!OUTLINE_OPERATIONS.has(operation)) {
    return;
  }
  // number every group 0..n-1 first: siblings that share an order have no
  // defined neighbour, and an order the client sends counts positions
  compactSiblingOrders(items);
  const siblings = sortedSiblings(items, parentOf(page));
  const position = siblings.indexOf(page);
  switch (operation) {
    case "moveUp":
      if (position > 0) {
        const other = siblings[position - 1];
        const otherOrder = orderOf(other);
        other.order = orderOf(page);
        page.order = otherOrder;
      }
      break;
    case "moveDown":
      if (position !== -1 && position < siblings.length - 1) {
        const other = siblings[position + 1];
        const otherOrder = orderOf(other);
        other.order = orderOf(page);
        page.order = otherOrder;
      }
      break;
    case "indent":
      if (position > 0) {
        const previous = siblings[position - 1];
        if (moveTooDeep(items, page, previous.id)) {
          throw tooDeepError();
        }
        page.parent = previous.id;
        // the page is now one of previous's children: leave it out, or its
        // own old order counts as the last child's
        page.order = lastSiblingOrder(items, previous.id, page) + 1;
      }
      reslugPageAndBranch(site, page, items);
      break;
    case "outdent":
      if (page.parent !== undefined && page.parent !== null) {
        const parentNode = site.loadNode(page.parent);
        const newParent = parentNode ? parentNode.parent : null;
        const insertAfterOrder =
          parentNode && parentNode.order !== undefined
            ? parseInt(parentNode.order) + 1
            : 0;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const parentValue = item.parent !== undefined ? item.parent : null;
          if (
            parentValue === newParent &&
            item.order !== undefined &&
            parseInt(item.order) >= insertAfterOrder
          ) {
            item.order = parseInt(item.order) + 1;
          }
        }
        page.parent = newParent;
        page.order = insertAfterOrder;
      }
      reslugPageAndBranch(site, page, items);
      break;
    case "setParent": {
      let newParent = Object.prototype.hasOwnProperty.call(details, "parent")
        ? details.parent
        : null;
      if (!newParent || newParent === "") {
        newParent = null;
      }
      if (moveTooDeep(items, page, newParent)) {
        throw tooDeepError();
      }
      const requestedOrder = Object.prototype.hasOwnProperty.call(
        details,
        "order",
      )
        ? parseInt(details.order)
        : NaN;
      page.parent = newParent;
      if (Number.isFinite(requestedOrder)) {
        // the page takes the spot it asked for; whoever held it moves down
        page.order = requestedOrder;
        makeRoomFor(items, page);
      } else {
        // no order given: the page goes to the end of its new siblings
        page.order = lastSiblingOrder(items, newParent, page) + 1;
      }
      reslugPageAndBranch(site, page, items);
      break;
    }
    default:
      break;
  }
  // no gaps or repeats left behind in the old or the new group, and indent
  // is the page's depth, for the moved page and the branch under it
  compactSiblingOrders(items);
  syncIndentToDepth(items);
}

function assertOutlineSite(site) {
  if (!site || !site.manifest || !Array.isArray(site.manifest.items)) {
    throw createStatusError(404, "Unable to resolve site context");
  }
}

function assertOperationAllowed(site, operation) {
  if (!platformAllows(site, "outlineDesigner")) {
    throw createStatusError(
      403,
      "Outline operations are disabled for this site",
      { featureDisabled: true },
    );
  }
  if (
    PAGE_DETAIL_OPERATIONS.has(operation) &&
    !platformAllows(site, "pageBreak")
  ) {
    throw createStatusError(
      403,
      "Page details editing is disabled for this site",
      { featureDisabled: true },
    );
  }
}

// change the page in memory; nothing is written
function mutatePage(site, page, details, operation) {
  const originalItemCount = site.manifest.items.length;
  const items = site.manifest.items;

  applyOutlineMutation(site, page, items, details, operation);
  applyMetadataMutation(page, details, operation, site, items);
  // a page details change is a change to the page: its updated time moves,
  // the same as a content save (a move in the outline is not)
  if (PAGE_DETAIL_OPERATIONS.has(operation)) {
    ensureMetadataObject(page);
    page.metadata.updated = Math.floor(Date.now() / 1000);
  }

  site.manifest.items = items;
  if (site.manifest.items.length !== originalItemCount) {
    throw createStatusError(
      500,
      `Item count mismatch: expected ${originalItemCount} but got ${site.manifest.items.length}. Operation aborted to prevent data loss.`,
    );
  }
}

async function writePage(site, page, message) {
  // #3043: rebuild page.metadata.files from a content path-scan so the
  // uuid set stays in sync (and legacy object-shape entries self-heal to
  // uuids on the next details save). Reads the current on-disk content.
  let pageContentForScan = "";
  if (site && typeof site.getPageContent === "function") {
    try {
      pageContentForScan = String((await site.getPageContent(page)) || "");
    } catch {
      pageContentForScan = "";
    }
  }
  await FileContentScanner.rebuildPageFilesUuids(
    site,
    page,
    pageContentForScan,
  );

  // the page image's size and small copy (haxtheweb/issues#3578)
  await describePageImage(site.siteDirectory, page.metadata);
  site.manifest.metadata.site.updated = Math.floor(Date.now() / 1000);
  await site.manifest.save(false);
  await site.updateAlternateFormats();
  await site.gitCommit(message);
}

async function applyNodeDetailOperation(site, nodeId, details = {}) {
  assertOutlineSite(site);

  const normalizedNodeId = String(nodeId || "").trim();
  if (normalizedNodeId === "") {
    throw createStatusError(400, "Missing node id");
  }

  const operation = normalizeOperation(details.operation);
  assertOperationAllowed(site, operation);

  const page = site.loadNode(normalizedNodeId);
  if (!page) {
    throw createStatusError(404, "Node not found");
  }

  // a lock keeps a page's title and content; it can still move, the same as
  // an outline save moves it. Anything else waits for it to be unlocked.
  if (
    isLocked(page) &&
    operation !== "setLocked" &&
    !OUTLINE_OPERATIONS.has(operation)
  ) {
    throw createStatusError(423, "Page is locked", { reason: "locked" });
  }

  // the same refusals as a page save by its values (itemSave.js), before
  // anything changes: no parent that loses the page, no address used twice
  if (operation === "setParent") {
    checkParent(site.manifest.items, page, details.parent || null);
  }
  if (operation === "setSlug" && details.slug) {
    checkSlug(
      site.manifest.items,
      page,
      reserveSlugRoutes(HAXCMS.generateSlugName(details.slug)),
    );
  }

  mutatePage(site, page, details, operation);
  await writePage(site, page, nodeOperationMessage(operation, page));

  const updatedNode = site.loadNode(page.id);
  return {
    operation,
    item: updatedNode,
  };
}

/**
 * Save one page by its values (itemSave.js works out the operations). They
 * run in memory and the page is written once, as one commit and one page save
 * for plugins. `opts.beforeSave(page, previous, operation)` is called before
 * anything is written; a veto refuses the save.
 * @returns {Promise<{item: object, veto?: object}>}
 */
async function saveItem(site, nodeId, changes, opts = {}) {
  assertOutlineSite(site);
  const page = site.loadNode(String(nodeId || "").trim());
  if (!page) {
    throw createStatusError(404, "Node not found");
  }
  const plan = planItemSave(site.manifest.items, page, changes, (slug) =>
    reserveSlugRoutes(HAXCMS.generateSlugName(slug)),
  );
  assertOperationAllowed(site, null);
  if (plan.length === 0) {
    return { item: page };
  }
  for (const { operation } of plan) {
    assertOperationAllowed(site, operation);
  }
  const previous = JSON.parse(JSON.stringify(page));
  for (const step of plan) {
    mutatePage(site, page, step, step.operation);
  }
  // one change is named in Page history as that change
  const operation = plan.length === 1 ? plan[0].operation : null;
  const pluginSave =
    typeof opts.beforeSave === "function"
      ? await opts.beforeSave(page, previous, operation)
      : null;
  if (pluginSave && pluginSave.veto) {
    return { item: previous, veto: pluginSave.veto };
  }
  await writePage(site, page, nodeOperationMessage(operation, page));
  const item = site.loadNode(page.id);
  if (pluginSave) {
    await pluginSave.after(item);
  }
  return { item };
}

/**
 * The commit message for a page details change, in words a person reads in
 * Page history ("Page locked: Syllabus"), not the operation's code name.
 * haxcms-php saveNodeDetails writes the same messages.
 * @param {string} operation
 * @param {object} page the page after the change
 * @returns {string}
 */
function nodeOperationMessage(operation, page) {
  const phrase = nodeOperationPhrase(operation, page) || "Page details updated";
  return `${phrase}: ${page && page.title ? page.title : ""}`;
}

/**
 * What a page detail operation did, in plain words ("Page locked"), or null
 * for an operation that has no phrase of its own. The commit message and the
 * activity log both use it (haxtheweb/issues#3546).
 * @param {string} operation
 * @param {object} page the page after the change
 * @returns {string|null}
 */
function nodeOperationPhrase(operation, page) {
  const md = (page && page.metadata) || {};
  const on = (flag) => md[flag] === true || md[flag] === "true";
  const phrases = {
    setTitle: "Page renamed",
    setDescription: "Page description changed",
    setTags: "Page tags changed",
    setIcon: "Page icon changed",
    setMedia: "Page image changed",
    setImage: "Page image changed",
    setRelatedItems: "Related pages changed",
    setLocked: on("locked") ? "Page locked" : "Page unlocked",
    setPublished:
      md.published === false || md.published === "false"
        ? "Page unpublished"
        : "Page published",
    setHideInMenu: on("hideInMenu")
      ? "Page hidden from the menu"
      : "Page shown in the menu",
    setSlug: "Page address changed",
    setOverridePathauto: "Page address setting changed",
    moveUp: "Page moved up",
    moveDown: "Page moved down",
    indent: "Page moved in a level",
    outdent: "Page moved out a level",
    setParent: "Page moved",
  };
  return Object.prototype.hasOwnProperty.call(phrases, operation)
    ? phrases[operation]
    : null;
}

module.exports = {
  nodeOperationMessage,
  nodeOperationPhrase,
  applyNodeDetailOperation,
  saveItem,
  PAGE_DETAIL_OPERATIONS,
  createStatusError,
  isPathautoEnabled,
  cascadeSlugUpdates,
  reslugPageAndBranch,
};
