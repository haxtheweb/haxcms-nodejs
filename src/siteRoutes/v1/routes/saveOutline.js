const fs = require("fs-extra");
const path = require("path");
const { HAXCMS } = require("../../../lib/HAXCMS.js");
const pluginSystem = require("../../../lib/plugins/pluginSystem.js");
const { reserveSlugRoutes } = require("../../../lib/slugRules.js");
const { OutlineIndex } = require("../../../lib/outlineIndex.js");
const { sanitizeHTMLForStorage } = require("../../../lib/sanitizeContent.js");
const {
  isPathautoEnabled,
  reslugPageAndBranch,
} = require("../../../lib/nodeDetailOperations.js");
const {
  adoptChildren,
  isLocked,
  MAX_MENU_DEPTH,
  orderOf,
  parentOf,
  syncIndentToDepth,
  compactSiblingOrders,
  rememberPages,
  keepUnchangedDates,
} = require("../../../lib/outlineUpkeep.js");
const siteTrash = require("../../../lib/siteTrash.js");
const {
  getRequestHeaderValue,
  assertSiteFeature,
  loadRequestSite,
} = require("../siteRouteUtils.js");
const FileContentScanner = require("../../../lib/FileContentScanner.js");
const { resolveContainedPath } = require("../../../lib/pathConfinement.js");
const { stripTags } = require("../../../lib/phpStrings.js");
const {
  toPlainText,
  applyPageMetadata,
  applyNewPageFlags,
  isBlankPageTitle,
  DEFAULT_PAGE_TITLE,
} = require("../../../lib/sanitizePageMetadata.js");
/**
 * @OA\Post(
 *    path="/saveOutline",
 *    tags={"cms","authenticated","site"},
 *    @OA\Parameter(
 *         name="jwt",
 *         description="JSON Web token, obtain by using  /login",
 *         in="query",
 *         required=true,
 *         @OA\Schema(type="string")
 *    ),
 *    @OA\Response(
 *        response="200",
 *        description="Save an entire site outline"
 *   )
 * )
 */
async function saveOutline(req, res) {
  const siteToken = getRequestHeaderValue(req, "x-haxcms-site-token");
  // Security: use the per-request authenticated identity resolved by
  // validateSiteApiRouteAccess rather than a process-global username so a
  // token minted for one authenticated user cannot validate under another.
  const activeUserName =
    req.haxcmsSiteApiAuth && req.haxcmsSiteApiAuth.userName
      ? req.haxcmsSiteApiAuth.userName
      : "";
  if (
    siteToken &&
    req.body &&
    req.body.site &&
    req.body.site.name &&
    activeUserName &&
    HAXCMS.validateRequestToken(
      siteToken,
      activeUserName + ":" + req.body.site.name,
    )
  ) {
    // items from the POST
    let site = await loadRequestSite(req, req.body["site"]["name"]);
    if (
      !assertSiteFeature(
        site,
        res,
        "outlineDesigner",
        "Outline operations are disabled for this site",
      )
    ) {
      return;
    }
    // page lookups by id and slug answer from maps for this request (#3293)
    const outlineIndex = attachOutlineIndex(site);
    // Invariant: an invalid outline is rejected with a 400 before anything
    // is written (no page folder, no site.json change)
    let invalid;
    try {
      invalid = validateOutlineItems(site, req.body["items"]);
    } catch (e) {
      detachOutlineIndex(site, outlineIndex);
      throw e;
    }
    if (invalid) {
      detachOutlineIndex(site, outlineIndex);
      return saveOutlineError(res, 400, invalid);
    }
    // DRAFT plugin platform. An outline save is page events: each page it will add, change or remove goes to the
    // page before hooks, in one bulk transaction whose origin is "saveOutline". A veto refuses the whole save here,
    // before anything is written, like an invalid outline. With no active plugin none of this runs, and what the
    // hooks return is never applied, so the save itself is unchanged.
    const pluginOpts = {
      origin: "saveOutline",
      user: activeUserName
        ? {
            id: activeUserName,
            name: activeUserName,
            displayName: activeUserName,
            roles: ["admin"],
            avatar: null,
          }
        : null,
    };
    // spec/06: the whole save is one plugin transaction (before hooks, the writes, after hooks), so
    // transaction.after.end fires once, after the files are written. With no active plugin this is just the save.
    const saved = pluginSystem.operation(
      site,
      {
        ...pluginOpts,
        op: "saveOutline",
        lockWaitedMs: req.haxSiteLockWaitedMs,
        res,
      },
      async () => {
        const pluginChanges =
          process.env.HAXCMS_PLUGINS !== "off" &&
          (await pluginSystem.listening(site))
            ? pluginSystem.outlineChanges(
                site.manifest.items,
                req.body["items"],
              )
            : [];
        if (pluginChanges.length) {
          const pre = await pluginSystem.beforeMany(
            site,
            "page",
            pluginChanges,
            pluginOpts,
          );
          if (pre.veto) {
            return saveOutlineError(
              res,
              pre.veto.status || 409,
              pre.veto.message,
            );
          }
        }
        let original = [...site.manifest.items];
        // the pages as they are now, and the ids of the ones whose content this
        // save writes: a page the save does not change keeps its "updated" date
        const pagesBefore = rememberPages(original);
        const rewritten = new Set();
        let originalLocationMap = {};
        for (let originalKey in original) {
          let originalItem = original[originalKey];
          originalLocationMap[originalItem.id] = normalizeOutlineLocation(
            originalItem.location,
          );
        }
        // the pages of `original` with a given id, in order (#3293)
        const originalWithId = originalItemsById(original);
        let safeLocationMap = {};
        // #3114: the manifest is updated in memory per item and written, along
        // with the RSS / Atom / sitemap / llms.txt / search index rebuild, once
        // per request instead of once per item. These flags track what an
        // early error return must still flush so the persisted site.json and
        // generated files match what per-item saving used to leave behind.
        let manifestDirty = false;
        let alternateFormatsDirty = false;
        // savedItems is the array per-item saving last wrote to site.json and
        // feedItems the array its last rebuild read. (orderTree() no longer
        // re-sorts the manifest in place, so nothing reorders the items between
        // pages, the same as the PHP backend.)
        let savedItems = null;
        let feedItems = null;
        // Invariant: a page folder exists only for a page site.json lists.
        // createdFolders holds the folders this request created (page id ->
        // folder); listedItems is what site.json lists once a write of it
        // succeeded. A failure removes every created folder site.json does not
        // list (removeUnlistedPageFolders below).
        const createdFolders = new Map();
        let listedItems = null;
        // each write is attempted once, like per-item saving: a write that fails
        // is not retried by the error handler
        const withItems = async (items, fn) => {
          const live = site.manifest.items;
          if (items) {
            site.manifest.items = items;
          }
          try {
            await fn();
          } finally {
            site.manifest.items = live;
          }
        };
        const flushPending = async () => {
          if (manifestDirty) {
            manifestDirty = false;
            try {
              await withItems(savedItems, () => site.manifest.save(false));
              listedItems = savedItems;
            } catch (e) {
              // per-item saving never rebuilt after a failed site.json write,
              // so the feeds keep describing the site.json that is on disk
              alternateFormatsDirty = false;
              throw e;
            }
          }
          if (alternateFormatsDirty) {
            alternateFormatsDirty = false;
            await withItems(feedItems, () => site.updateAlternateFormats());
          }
        };
        let items = [...req.body["items"]];
        // client id -> server id; no prototype, so any client id is a plain key
        let itemMap = Object.create(null);
        // pages this save deletes, as they were: { id, parent, order }
        const deleted = [];
        // ids of the pages that were locked and stay locked through this save
        const keptLocked = new Set();
        // ids of the pages whose address this save changes: new pages, pages
        // given a new slug or a new parent. Only those, and the pages under
        // them, have their ancestor part re-checked below, so a page whose
        // branch this save leaves alone keeps its address even when it does
        // not follow the canonical slug rule (a Kit's starter pages)
        const addressChanged = new Set();
        // page id => the trash entry its folder went to
        const trashed = {};
        let pageAlternateContentMap = {};
        var page, bytes, cleanTitle;
        // Security (SEC-SANITIZE): incoming theme metadata is validated against this
        const themes = HAXCMS.getThemes();
        // a failure part-way through must not lose what per-item saving would
        // already have written: persist what is in memory, then fail as before
        try {
          // slugs answer from the index while pages are saved one by one
          if (outlineIndex) {
            outlineIndex.enableSlugs();
          }
          // items from the POST
          for (var key in items) {
            let item = items[key];
            page = site.loadNode(item.id);
            // a page that was locked and stays locked keeps its title and
            // content; it can still move (and get a new slug) like any page.
            // A save that locks or unlocks a page applies the rest of its
            // changes to it, as the outline designer showed them.
            const keepTitle = page
              ? isLocked(page) && lockedAfterSave(page, item)
              : false;
            if (keepTitle) {
              keptLocked.add(String(page.id));
            }
            // an existing page keeps the slug it has unless this save changes
            // its title or its parent (haxtheweb/issues#3466): outline-designer
            // sends every page, and regenerating untouched pages' slugs from
            // their titles changed addresses nobody asked to change
            const previousState = page
              ? {
                  title: typeof page.title === "string" ? page.title : "",
                  parent: String(parentOf(page) == null ? "" : parentOf(page)),
                  slug: typeof page.slug === "string" ? page.slug : "",
                }
              : null;
            // get a fake item of the existing
            if (!page) {
              page = HAXCMS.outlineSchema.newItem();
              // we don't trust the front end UUID if it wasn't existing already
              itemMap[item.id] = page.id;
            }
            // set a title if we have one
            if (item.title != "" && item.title && !keepTitle) {
              // Security (SEC-SANITIZE): titles are plain text, same as saveNode
              const plainTitle = toPlainText(item.title);
              if (plainTitle !== "") {
                // the text "null" or only white space is no title
                // stored without leading or trailing white space
                page.title = isBlankPageTitle(plainTitle)
                  ? DEFAULT_PAGE_TITLE
                  : plainTitle.trim();
              }
            }
            // description belongs to the JSON Outline Schema item; same handling
            // as the setDescription node operation
            if (typeof item.description === "string") {
              page.description =
                item.description === "" ? "" : stripTags(item.description);
            }
            cleanTitle = HAXCMS.cleanTitle(page.title);
            if (item.parent == null) {
              page.parent = null;
              page.indent = 0;
            } else {
              // check the item map as backend dictates unique ID
              if (typeof itemMap[item.parent] !== "undefined") {
                page.parent = itemMap[item.parent];
              } else {
                // set to the parent id
                page.parent = item.parent;
              }
              // move it one indentation below the parent; this can be changed later if desired
              page.indent = item.indent;
            }
            if (typeof item.order !== "undefined") {
              // an order that is not a whole number JSON can hold is 0, as in haxcms-php
              // (never a null in site.json)
              const sentOrder = parseInt(item.order);
              page.order = Number.isSafeInteger(sentOrder) ? sentOrder : 0;
            } else {
              page.order = parseInt(key);
            }
            // location is backend-controlled to prevent arbitrary writes
            if (originalLocationMap[page.id]) {
              page.location = originalLocationMap[page.id];
            } else {
              // generate a logical page slug
              page.location = "pages/" + page.id + "/index.html";
            }
            // Check for per-page overridePathauto flag
            let overridePathauto = false;
            if (item.metadata && item.metadata.overridePathauto === true) {
              overridePathauto = true;
            }
            let pathautoEnabled = isPathautoEnabled(site);
            const slugUnchanged =
              previousState !== null &&
              previousState.slug !== "" &&
              previousState.title === String(page.title) &&
              previousState.parent ===
                String(parentOf(page) == null ? "" : parentOf(page));
            // Determine slug based on pathauto and overridePathauto
            if (slugUnchanged && pathautoEnabled && !overridePathauto) {
              // nothing that builds the address changed: keep it
              page.slug = previousState.slug;
            } else if (pathautoEnabled && !overridePathauto) {
              // Pathauto is on and user has not overridden: auto-generate from title
              page.slug = normalizeOutlineSlug(site, cleanTitle, page, true);
            } else {
              // Pathauto is off, or user has overridden: use client-provided slug or generate from title
              if (typeof item.slug !== "undefined" && item.slug != "") {
                page.slug = normalizeOutlineSlug(site, item.slug, page, false);
              } else {
                page.slug = normalizeOutlineSlug(site, cleanTitle, page, true);
              }
            }
            // verify this exists, front end could have set what they wanted
            // or it could have just been renamed
            // if it doesn't exist currently make sure the name is unique
            let tmpLoad = site.loadNode(page.id);
            if (!tmpLoad) {
              await copyPageBoilerplate(site, page, createdFolders);
              pageAlternateContentMap[page.id] = "";
            }
            // this would imply existing item, lets see if it moved or needs moved
            else {
              let moved = false;
              const sameId = originalWithId(page.id);
              for (var moveKey in sameId) {
                let tmpItem = sameId[moveKey];
                // see if this is something moving as opposed to brand new
                if (tmpItem.id == page.id && tmpItem.slug != "") {
                  // core support for automatically managing paths to make them nice
                  if (slugUnchanged && pathautoEnabled && !overridePathauto) {
                    moved = true;
                  } else if (pathautoEnabled && !overridePathauto) {
                    moved = true;
                    page.slug = normalizeOutlineSlug(
                      site,
                      HAXCMS.cleanTitle(page.title),
                      page,
                      true,
                    );
                  } else if (tmpItem.slug != page.slug) {
                    moved = true;
                    page.slug = normalizeOutlineSlug(
                      site,
                      page.slug,
                      page,
                      false,
                    );
                  }
                }
              }
              // it wasn't moved and it doesn't exist... let's fix that
              // this is beyond an edge case
              if (
                !moved &&
                !fs.existsSync(site.siteDirectory + "/" + page.location)
              ) {
                let pAuto = pathautoEnabled && !overridePathauto;
                let tmpTitle = normalizeOutlineSlug(
                  site,
                  cleanTitle,
                  page,
                  pAuto,
                );
                page.location = "pages/" + page.id + "/index.html";
                page.slug = tmpTitle;
                await copyPageBoilerplate(site, page, createdFolders);
                pageAlternateContentMap[page.id] = "";
              }
            }
            if (typeof page.slug !== "string" || page.slug == "") {
              page.slug = normalizeOutlineSlug(site, cleanTitle, page, true);
            }
            if (
              previousState === null ||
              previousState.slug !== page.slug ||
              previousState.parent !==
                String(parentOf(page) == null ? "" : parentOf(page))
            ) {
              addressChanged.add(String(page.id));
            }
            safeLocationMap[page.id] = page.location;
            // check for any metadata keys that did come over
            // Security (SEC-SANITIZE): per-field sanitisation (same rules as
            // saveNode) instead of copying every client-supplied key verbatim
            applyPageMetadata(page, item.metadata, { themes: themes });
            // safety check for new things
            if (typeof page.metadata.created === "undefined") {
              page.metadata.created = Math.floor(Date.now() / 1000);
              page.metadata.images = [];
              page.metadata.videos = [];
            }
            // always update at this time
            page.metadata.updated = Math.floor(Date.now() / 1000);
            let tmp = site.loadNode(page.id);
            if (tmp) {
              await site.updateNode(page, false);
              alternateFormatsDirty = true;
            } else {
              // a new page: published, locked and hideInMenu are written
              // explicitly, as createNode and a Kit write them
              applyNewPageFlags(page);
              site.manifest.addItem(page);
            }
            manifestDirty = true;
            // what per-item saving had just written to site.json (and, for an
            // existing page, what its rebuild then read)
            savedItems = site.manifest.items.slice();
            if (tmp) {
              feedItems = savedItems;
            }
          }
          if (outlineIndex) {
            outlineIndex.disableSlugs();
          }
          // a page's address is built from its ancestors' as they were when the
          // page was processed. A save that lists a page before an ancestor it
          // renames or moves leaves that page under the ancestor's old address:
          // re-slug those, top-down. outline-designer sends parents first, so
          // its saves have nothing stale here and are written as before.
          if (isPathautoEnabled(site)) {
            const sentIds = new Set(
              req.body["items"].map((sent) =>
                String(
                  typeof itemMap[sent.id] !== "undefined"
                    ? itemMap[sent.id]
                    : sent.id,
                ),
              ),
            );
            const live = site.manifest.items;
            const depthOf = (item) => {
              let depth = 0;
              const seen = new Set([String(item.id)]);
              let up = item;
              while (
                up.parent != null &&
                up.parent !== "" &&
                (up = site.loadNode(up.parent)) &&
                !seen.has(String(up.id))
              ) {
                seen.add(String(up.id));
                depth++;
              }
              return depth;
            };
            live
              .filter((item) => item && sentIds.has(String(item.id)))
              .map((item, position) => ({
                item,
                position,
                depth: depthOf(item),
              }))
              .sort((x, y) => x.depth - y.depth || x.position - y.position)
              .forEach((entry) => {
                if (
                  inChangedBranch(site, entry.item, addressChanged) &&
                  hasStaleAncestorSlug(site, entry.item)
                ) {
                  reslugPageAndBranch(site, entry.item, live);
                }
              });
          }
          // siblings that share an order are told apart by their position in
          // the manifest; keep the order the request sent them in (the order the
          // outline showed), so a tie never depends on how the save ran. Only
          // tied siblings move, and only between the slots they already hold:
          // every other page keeps the position per-item saving left it in, so
          // saves without ties write exactly what they always did
          const requested = new Map();
          req.body["items"].forEach((sent, position) => {
            const id =
              typeof itemMap[sent.id] !== "undefined"
                ? itemMap[sent.id]
                : sent.id;
            if (!requested.has(id)) {
              requested.set(id, position);
            }
          });
          const tied = new Map();
          site.manifest.items.forEach((manifestItem, position) => {
            const key =
              String(manifestItem.parent == null ? "" : manifestItem.parent) +
              "\u0000" +
              String(manifestItem.order);
            if (!tied.has(key)) {
              tied.set(key, []);
            }
            tied.get(key).push(position);
          });
          const reordered = site.manifest.items.slice();
          tied.forEach((slots) => {
            // pages the request did not send keep their slot
            const sentSlots = slots.filter((slot) =>
              requested.has(site.manifest.items[slot].id),
            );
            if (sentSlots.length < 2) {
              return;
            }
            const group = sentSlots.map((slot) => site.manifest.items[slot]);
            group.sort((a, b) => requested.get(a.id) - requested.get(b.id));
            sentSlots.forEach((slot, k) => {
              reordered[slot] = group[k];
            });
          });
          // in place: anything holding the manifest's items array keeps seeing it
          reordered.forEach((manifestItem, position) => {
            site.manifest.items[position] = manifestItem;
          });
          // checkpoint: write the structure once here. Saving per item had
          // written all of it by this point, so a failure in the content or
          // delete phase below leaves the same site.json behind as before
          await flushPending();
          // process any duplicate / contents requests we had now that structure is sane
          // including potentially duplication of material from something
          // we are about to act on and now that we have the map
          items = [...req.body["items"]];
          for (let dupKey in items) {
            let item = items[dupKey];
            // load the item, or the item as built out of the itemMap
            // since we reset the UUID on creation
            page = site.loadNode(item.id);
            if (!page) {
              page = site.loadNode(itemMap[item.id]);
            }
            if (!page) {
              await flushPending();
              return saveOutlineError(res, 400, "invalid page reference");
            }
            let expectedLocation = safeLocationMap[page.id];
            if (!expectedLocation) {
              expectedLocation = normalizeOutlineLocation(page.location);
            }
            if (!expectedLocation) {
              await flushPending();
              return saveOutlineError(res, 400, "invalid page location");
            }
            // location is backend-controlled based on page id, ignore client input
            if (!getValidatedWritePath(site.siteDirectory, expectedLocation)) {
              await flushPending();
              return saveOutlineError(res, 400, "invalid write target");
            }
            page.location = expectedLocation;
            // a page that was locked before this save and is still locked after
            // it keeps its content
            const keepContent = keptLocked.has(String(page.id));
            let alternateContent = "";
            let shouldWriteAlternate = false;
            if (typeof pageAlternateContentMap[page.id] !== "undefined") {
              shouldWriteAlternate = true;
            }
            if (typeof item.duplicate !== "undefined" && !keepContent) {
              let nodeToDuplicate = site.loadNode(item.duplicate);
              // load the node we are duplicating with support for the same map needed for page loading
              if (!nodeToDuplicate) {
                nodeToDuplicate = site.loadNode(itemMap[item.duplicate]);
              }
              if (!nodeToDuplicate) {
                await flushPending();
                return saveOutlineError(res, 400, "invalid duplicate source");
              }
              let content = await site.getPageContent(nodeToDuplicate);
              if (!isLikelyHtmlContent(content)) {
                await flushPending();
                return saveOutlineError(res, 400, "invalid duplicate content");
              }
              // write it to the file system
              alternateContent = sanitizeHTMLForStorage(content);
              bytes = await page.writeLocation(
                alternateContent,
                site.siteDirectory,
              );
              if (bytes === false) {
                await flushPending();
                return saveOutlineError(res, 500, "failed to write");
              }
              shouldWriteAlternate = true;
            }
            // contents that were shipped across, and not null, take priority over a dup request
            if (
              !keepContent &&
              typeof item.contents !== "undefined" &&
              item.contents &&
              item.contents != ""
            ) {
              if (!isLikelyHtmlContent(item.contents)) {
                await flushPending();
                return saveOutlineError(res, 400, "invalid page contents");
              }
              // write it to the file system
              alternateContent = sanitizeHTMLForStorage(item.contents);
              bytes = await page.writeLocation(
                alternateContent,
                site.siteDirectory,
              );
              if (bytes === false) {
                await flushPending();
                return saveOutlineError(res, 500, "failed to write");
              }
              shouldWriteAlternate = true;
            }
            if (shouldWriteAlternate) {
              rewritten.add(String(page.id));
              site.writePageAlternateFormats(page, alternateContent);
            }
            // #3043: rebuild page.metadata.files from a content path-scan so
            // the uuid set stays in sync. If content was just written, scan that;
            // otherwise read the current on-disk content so moved pages keep
            // their uuid refs and legacy object-shape entries self-heal.
            let scanContent = shouldWriteAlternate ? alternateContent : "";
            if (
              scanContent === "" &&
              site &&
              typeof site.getPageContent === "function"
            ) {
              try {
                scanContent = String((await site.getPageContent(page)) || "");
              } catch {
                scanContent = "";
              }
            }
            await FileContentScanner.rebuildPageFilesUuids(
              site,
              page,
              scanContent,
            );
          }
          items = [...req.body["items"]];
          // now, we can finally delete as content operations have finished
          // (each deleted page as it was, for its children: see below)
          for (let delKey in items) {
            let item = items[delKey];
            // verify if we were told to delete this item via flag not in the real spec
            if (typeof item.delete !== "undefined" && item.delete === true) {
              // load the item, or the item as built out of the itemMap
              // since we reset the UUID on creation
              page = site.loadNode(item.id);
              if (!page) {
                page = site.loadNode(itemMap[item.id]);
              }
              deleted.push({
                id: page.id,
                parent: page.parent,
                order: page.order,
              });
              // its folder goes to the site's trash first and comes back if the
              // outline cannot be saved (haxtheweb/issues#3466). A folder that
              // cannot be moved leaves the page where it was, as before.
              const folder = siteTrash.pageFolder(
                site,
                page,
                site.manifest.items,
              );
              let trashId = null;
              try {
                trashId = siteTrash.trashPage(
                  site,
                  page,
                  "saveOutline",
                  site.manifest.items,
                  activeUserName,
                );
              } catch {
                trashId = null;
              }
              try {
                // haxtheweb/issues#3293: site.json is written per deleted
                // page as before; the generated files are rebuilt once,
                // after the last one (flushPending below), instead of once
                // per page. A failure part-way rebuilds them from the last
                // site.json written, as per-page rebuilding left them.
                await site.deleteNode(page, false);
              } catch (deleteError) {
                if (trashId !== null) {
                  siteTrash.undoTrashPage(site, trashId, folder);
                }
                throw deleteError;
              }
              alternateFormatsDirty = true;
              feedItems = site.manifest.items.slice();
              if (trashId !== null) {
                trashed[String(page.id)] = trashId;
              }
              await site.gitCommit(
                "Page deleted: " + page.title + " (" + page.id + ")",
              );
            }
          }
          // the generated files the deletes above put off, once
          await flushPending();
        } catch (e) {
          try {
            await flushPending();
          } catch {
            // the original failure is the one to report
          }
          removeUnlistedPageFolders(
            site,
            createdFolders,
            listedItems === null ? original : listedItems,
          );
          throw e;
        }
        await site.manifest.save();
        // a deleted page's children that this save keeps move up one level,
        // into its place, with addresses and depths to match. outline-designer
        // deletes a page's whole branch, so its saves leave no such children
        // and are written exactly as before. A deleted page inside another
        // deleted page hands its children on, so they end up under the nearest
        // page that is kept.
        // innermost first: a deleted page's children reach its deleted parent
        // before that parent hands all of its children on, once. Among deleted
        // pages at the same depth, the one furthest down goes first: taking
        // a page's place moves the siblings after it down, and a deleted page
        // is no longer in the outline to move with them, so handling the
        // first one first left the next one's children in a place that was
        // already taken (haxtheweb/issues#3542). Same in haxcms-php.
        const deletedIds = new Set(deleted.map((d) => String(d.id)));
        const deletedById = new Map(deleted.map((d) => [String(d.id), d]));
        const nesting = (d) => {
          let depth = 0;
          const seen = new Set([String(d.id)]);
          let p = d.parent;
          while (
            p !== null &&
            p !== undefined &&
            deletedIds.has(String(p)) &&
            !seen.has(String(p))
          ) {
            seen.add(String(p));
            depth++;
            p = deletedById.get(String(p)).parent;
          }
          return depth;
        };
        let adopted = [];
        deleted
          .map((d, position) => ({ d, position, depth: nesting(d) }))
          .sort(
            (x, y) =>
              y.depth - x.depth ||
              orderOf(y.d) - orderOf(x.d) ||
              x.position - y.position,
          )
          .forEach((entry) => {
            adopted = adopted.concat(
              adoptChildren(site.manifest.items, entry.d),
            );
          });
        if (adopted.length > 0) {
          const live = site.manifest.items;
          const seenAdopted = new Set();
          for (let a = 0; a < adopted.length; a++) {
            if (seenAdopted.has(adopted[a].id)) {
              continue;
            }
            seenAdopted.add(adopted[a].id);
            reslugPageAndBranch(site, adopted[a], live);
          }
          syncIndentToDepth(live);
          await site.manifest.save();
          // the feeds follow, as the orphan rescue below does, so a failure in
          // the managed files rebuild leaves feeds that match site.json
          await site.updateAlternateFormats();
        }
        // now, we need to look for orphans if we deleted anything
        let orphanCheck = [...site.manifest.items];
        // per-item saving rebuilt (and so sorted) after every rescued orphan
        let orphanFeedItems = null;
        for (let orKey in orphanCheck) {
          let item = orphanCheck[orKey];
          // just to be safe..
          page = site.loadNode(item.id);
          if (page && page.parent != null) {
            let parentPage = site.loadNode(page.parent);
            // ensure that parent is valid to rescue orphan items
            if (!parentPage) {
              page.parent = null;
              // force to bottom of things while still being in old order if lots of things got axed
              page.order =
                parseInt(page.order) + site.manifest.items.length - 1;
              // in memory only: the save and rebuild below cover every orphan
              await site.updateNode(page, false);
              orphanFeedItems = site.manifest.items.slice();
            }
          }
        }
        // the feeds as the last orphan's rebuild left them, so a failure in the
        // managed files rebuild below leaves the same feeds per-item saving did
        if (orphanFeedItems) {
          await withItems(orphanFeedItems, () => site.updateAlternateFormats());
        }
        // the pages under each parent are numbered 0..n-1, in the sequence a
        // reader sees them (by order, then position in site.json): an
        // indent, outdent, delete or rescued orphan leaves no gap or repeat
        // behind. Only order values change. Same in haxcms-php saveOutline.
        compactSiblingOrders(site.manifest.items);
        keepUnchangedDates(site.manifest.items, pagesBefore, rewritten);
        site.manifest.metadata.site.updated = Math.floor(Date.now() / 1000);
        await site.manifest.save();
        // rebuild managed files after manifest changes that may affect generated output
        await site.rebuildManagedFiles();
        // update alt formats like rss as we did massive changes
        await site.updateAlternateFormats();
        // one commit for the whole save: the outline changes (moves,
        // renames) belong to it, not to a separate "Managed files updated"
        // commit, so Page history names them as the outline save that made
        // them (haxtheweb/issues#3540). Same in haxcms-php saveOutline.
        await site.gitCommit("Outline updated in bulk");
        // DRAFT plugin platform: the page after hooks, with each page as it was stored (a new page under its server id),
        // in the save's transaction
        if (pluginChanges.length) {
          try {
            await pluginSystem.afterMany(
              site,
              "page",
              pluginChanges.map((c) => {
                if (c.op === "delete") {
                  return c;
                }
                const stored = site.loadNode(
                  itemMap[c.record.id] || c.record.id,
                );
                return stored
                  ? { ...c, record: JSON.parse(JSON.stringify(stored)) }
                  : c;
              }),
              pluginOpts,
            );
          } catch {
            // the outline is saved; a plugin failing afterwards never turns that into an error
          }
        }
        // new items get server ids; idMap (client id -> server id) lets
        // clients update their own references to the pages they created
        res.json({
          status: 200,
          // trashed: page id => trash entry id for each page this save deleted
          data: {
            items: site.manifest.items,
            idMap: itemMap,
            trashed: trashed,
          },
        });
      },
    );
    return saved.finally(() => detachOutlineIndex(site, outlineIndex));
  } else {
    res
      .status(403)
      .json({ status: 403, data: { message: "invalid site token" } });
  }
}
// copy the boilerplate page into a new page's folder, recording the folder
// in createdFolders when this request created it
async function copyPageBoilerplate(site, page, createdFolders) {
  const pageFolder =
    site.siteDirectory + "/" + page.location.replace("/index.html", "");
  const folderExisted = fs.existsSync(pageFolder);
  await HAXCMS.recurseCopy(
    HAXCMS.boilerplatePath + "page/default",
    pageFolder,
    [],
    // Security (SEC-PATH), PHP parity: confine the copy to the site dir
    site.siteDirectory,
  );
  if (!folderExisted && fs.existsSync(pageFolder)) {
    createdFolders.set(String(page.id), pageFolder);
  }
}
/**
 * Remove the page folders this request created (createdFolders, page id ->
 * folder) that site.json does not list (listedItems), so a failed save
 * leaves no page folder without its outline entry. Mirrors
 * removeUnlistedPageFolders() in haxcms-php saveOutline.php.
 */
function removeUnlistedPageFolders(site, createdFolders, listedItems) {
  const listed = new Set(listedItems.map((item) => String(item.id)));
  createdFolders.forEach((folder, pageId) => {
    if (!listed.has(pageId)) {
      site.removeCreatedPageFolder(folder);
    }
  });
}
/**
 * Checks a saveOutline payload before anything is written. Returns the 400
 * message for the first problem found, or null when the outline can be
 * saved. Mirrors validateOutlineItems() in haxcms-php
 * (lib/operations/saveOutline.php), with the same messages:
 *   - items must be an array
 *   - every item must be an object (not null, a number, a string or a list)
 *   - every item has an id: the server only maps the ids a client sent
 *     (idMap), so an item without one could never be referred to again.
 *     The id is a non-blank string, kept exactly as sent (never trimmed).
 *     Missing, null, blank (only whitespace) or not a string (a number
 *     included: site.json ids are strings, JSONOutlineSchema.load turns
 *     numeric ones into strings) is "Each outline item requires an id".
 *     These two per-item checks run over the whole payload before the checks
 *     below, so a payload with several problems reports the same first one
 *     on both backends.
 *   - a new page (an id the site does not have) is sent once: idMap can
 *     only map a client id to one server id. An existing id sent twice is
 *     one page, the last entry wins.
 *   - no page is its own ancestor in the outline the save would produce
 *     (the site's parents with the sent ones applied): a parent cycle would
 *     loop forever in every parent walk (slugs, breadcrumbs, menus)
 *   - the save does not make the outline deeper than MAX_MENU_DEPTH levels
 *   - every existing page the save sends has a stored location the outline
 *     can write (see normalizeOutlineLocation), or none at all; otherwise
 *     "invalid page location" and nothing changes
 * A parent that does not exist is allowed; the save rescues that page to
 * the top level.
 */
// whether an existing page is still locked once this save's metadata for it
// is applied: the metadata it sends wins, otherwise what site.json has
function lockedAfterSave(page, item) {
  if (
    item &&
    item.metadata &&
    typeof item.metadata === "object" &&
    Object.prototype.hasOwnProperty.call(item.metadata, "locked")
  ) {
    return isLocked({ metadata: { locked: item.metadata.locked } });
  }
  return isLocked(page);
}
// whether this save changed the address of the page or of one of its
// ancestors (haxtheweb/issues#3466)
function inChangedBranch(site, page, changed) {
  const seen = new Set();
  let up = page;
  while (up && !seen.has(String(up.id))) {
    if (changed.has(String(up.id))) {
      return true;
    }
    seen.add(String(up.id));
    if (up.parent == null || up.parent === "") {
      return false;
    }
    up = site.loadNode(up.parent);
  }
  return false;
}
// whether the ancestor part of a page's address no longer matches its
// ancestors: every segment before the last is an ancestor's last segment,
// nearest last (how getUniqueSlugName builds a pathauto address)
function hasStaleAncestorSlug(site, page) {
  if (page.parent == null || page.parent === "") {
    return false;
  }
  if (page.metadata && page.metadata.overridePathauto === true) {
    return false;
  }
  if (typeof page.slug !== "string" || page.slug === "") {
    return false;
  }
  const expected = [];
  const seen = new Set([String(page.id)]);
  let up = page;
  while ((up = site.loadNode(up.parent))) {
    if (seen.has(String(up.id))) {
      break;
    }
    seen.add(String(up.id));
    const segment = String(up.slug == null ? "" : up.slug)
      .split("/")
      .pop();
    if (segment !== "") {
      expected.unshift(segment);
    }
    if (up.parent == null || up.parent === "") {
      break;
    }
  }
  const actual = page.slug.split("/").slice(0, -1);
  return actual.join("/") !== expected.join("/");
}
function validateOutlineItems(site, items) {
  if (!Array.isArray(items)) {
    return "Outline payload requires an items array";
  }
  const parents = new Map();
  site.manifest.items.forEach((existing) => {
    parents.set(String(existing.id), existing.parent);
  });
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return "Each outline item must be an object";
    }
    if (!hasOutlineItemId(item)) {
      return "Each outline item requires an id";
    }
  }
  const newIds = new Set();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const id = String(item.id);
    if (!site.loadNode(item.id)) {
      if (newIds.has(id)) {
        return "Each new outline item requires its own id";
      }
      newIds.add(id);
    }
  }
  items.forEach((item) => {
    parents.set(String(item.id), item.parent);
  });
  // top level, or not an id at all
  const isTop = (parent) =>
    (typeof parent !== "string" && typeof parent !== "number") || parent === "";
  for (let i = 0; i < items.length; i++) {
    const seen = new Set();
    let current = String(items[i].id);
    while (parents.has(current)) {
      if (seen.has(current)) {
        return "Outline item parents cannot form a cycle";
      }
      seen.add(current);
      const parent = parents.get(current);
      if (isTop(parent)) {
        break;
      }
      current = String(parent);
    }
  }
  // Invariant: a save never makes the outline deeper than MAX_MENU_DEPTH
  // levels. An outline already deeper than that (made before the cap) can
  // still be saved as long as the save does not make it deeper still, so no
  // existing site is locked out. Same rule in haxcms-php.
  const before = new Map();
  site.manifest.items.forEach((existing) => {
    before.set(String(existing.id), existing.parent);
  });
  // pages this save deletes leave; their children move up into their place
  const after = new Map(parents);
  items.forEach((item) => {
    if (item.delete === true) {
      const id = String(item.id);
      const up = after.has(id) ? after.get(id) : null;
      after.delete(id);
      for (const [childId, childParent] of after) {
        if (!isTop(childParent) && String(childParent) === id) {
          after.set(childId, up);
        }
      }
    }
  });
  const deepestAfter = deepestLevel(after, isTop);
  if (
    deepestAfter > MAX_MENU_DEPTH &&
    deepestAfter > deepestLevel(before, isTop)
  ) {
    // the number is MAX_MENU_DEPTH
    return "Pages can be nested at most 10 levels deep";
  }
  // Invariant: a save never changes where an existing page's file is. A
  // page the save sends whose stored location is not one the outline can
  // write (a path under pages/ or content/ with no empty, "." or ".."
  // part) is refused here, before anything is written: carrying on gave the
  // page a new location with no file, so site.json stopped pointing at its
  // content. A page with no stored location has no file to lose and is
  // given one by the save, as before. Same rule and message in haxcms-php.
  for (let i = 0; i < items.length; i++) {
    const existing = site.loadNode(items[i].id);
    if (
      existing &&
      typeof existing.location === "string" &&
      existing.location.trim() !== "" &&
      !normalizeOutlineLocation(existing.location)
    ) {
      return "invalid page location";
    }
  }
  return null;
}
// the level of the deepest page in a map of page id => parent id (1 for a
// flat outline); a parent not in the map ends the chain there. Cycles are
// rejected before this runs.
function deepestLevel(parents, isTop) {
  let deepest = 0;
  for (const [id, first] of parents) {
    let level = 1;
    let parent = first;
    const seen = new Set([String(id)]);
    while (
      !isTop(parent) &&
      parents.has(String(parent)) &&
      !seen.has(String(parent))
    ) {
      seen.add(String(parent));
      level++;
      parent = parents.get(String(parent));
    }
    if (level > deepest) {
      deepest = level;
    }
  }
  return deepest;
}
// an outline item's id is a non-blank string (what every client sends: the
// ids the server gave existing pages, "item-<uuid>" for new ones). Ids are
// opaque: one with surrounding whitespace is that exact id, it is only
// checked for being blank. Blank is the whitespace String.prototype.trim
// removes; haxcms-php's isBlankOutlineId uses the same set.
function hasOutlineItemId(item) {
  return typeof item.id === "string" && item.id.trim() !== "";
}
function normalizeOutlineLocation(location) {
  if (typeof location !== "string") {
    return false;
  }
  let normalized = location.replace(/\\/g, "/").trim();
  if (normalized == "" || normalized.indexOf("\u0000") !== -1) {
    return false;
  }
  if (normalized.substring(0, 1) == "/") {
    return false;
  }
  let parts = normalized.split("/");
  for (let partKey in parts) {
    let part = parts[partKey];
    if (part == "" || part == "." || part == "..") {
      return false;
    }
  }
  if (parts[0] != "pages" && parts[0] != "content") {
    return false;
  }
  return parts.join("/");
}
function normalizeOutlineSlug(site, slug, page = null, pathAuto = false) {
  // no segment may be the reserved "x" route (getUniqueSlugName applies the
  // same rule); an empty slug becomes "blank"
  let normalizedSlug = reserveSlugRoutes(HAXCMS.generateSlugName(slug));
  if (normalizedSlug == "") {
    normalizedSlug = "blank";
  }
  return site.getUniqueSlugName(normalizedSlug, page, pathAuto);
}
// a page file saveOutline may write: an existing regular file (not a
// symlink) whose real path is inside the site's real directory. The same
// rule as the PHP backend's getValidatedOutlineWriteTarget(), so both
// answer "invalid write target" for the same site on disk (a page folder
// that is a symlink out of the site used to pass here and fail later as
// "failed to write", a 500 where PHP gives a 400)
function getValidatedWritePath(siteDirectory, location) {
  let normalizedLocation = normalizeOutlineLocation(location);
  if (!normalizedLocation) {
    return false;
  }
  let targetPath = path.resolve(siteDirectory, normalizedLocation);
  try {
    if (!fs.lstatSync(targetPath).isFile()) {
      return false;
    }
  } catch {
    return false;
  }
  return resolveContainedPath(siteDirectory, normalizedLocation);
}
function isLikelyHtmlContent(content) {
  if (typeof content !== "string") {
    return false;
  }
  let trimmed = content.trim();
  if (trimmed == "") {
    return false;
  }
  return /<([a-zA-Z][a-zA-Z0-9-]*)(\s[^>]*)?>/.test(trimmed);
}
// haxtheweb/issues#3293: the request's OutlineIndex answers site.loadNode and
// getUniqueSlugName from maps while saveOutline runs. HAXCMS_OUTLINE_INDEX=off
// leaves every lookup a scan.
function attachOutlineIndex(site) {
  if (!site || !OutlineIndex.enabled()) {
    return null;
  }
  const index = new OutlineIndex(site);
  site._outlineIndex = index;
  return index;
}
function detachOutlineIndex(site, index) {
  if (site && index && site._outlineIndex === index) {
    site._outlineIndex = null;
  }
}
// id -> the items of `original` whose id == it, in order: what scanning
// `original` for that id finds, from a map while every id is a distinct
// string
function originalItemsById(original) {
  const scan = (id) => original.filter((item) => item && item.id == id);
  if (!OutlineIndex.enabled()) {
    return scan;
  }
  const byId = new Map();
  for (let i = 0; i < original.length; i++) {
    const item = original[i];
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.id !== "string" ||
      byId.has(item.id)
    ) {
      return scan;
    }
    byId.set(item.id, [item]);
  }
  return (id) => {
    if (typeof id !== "string") {
      return scan(id);
    }
    const found = byId.get(id) || [];
    if (OutlineIndex.checking()) {
      const scanned = scan(id);
      if (
        scanned.length !== found.length ||
        scanned.some((item, k) => item !== found[k])
      ) {
        throw new Error("OutlineIndex mismatch: original " + id);
      }
    }
    return found;
  };
}
function saveOutlineError(res, status, message) {
  return res.status(status).json({
    status: status,
    data: { message: message },
  });
}
saveOutline.normalizeOutlineLocation = normalizeOutlineLocation;
saveOutline.normalizeOutlineSlug = normalizeOutlineSlug;
saveOutline.getValidatedWritePath = getValidatedWritePath;
saveOutline.isLikelyHtmlContent = isLikelyHtmlContent;
saveOutline.saveOutlineError = saveOutlineError;
saveOutline.validateOutlineItems = validateOutlineItems;
module.exports = saveOutline;
