const {
  parentOf,
  compactSiblingOrders,
  makeRoomFor,
  lastSiblingOrder,
  syncIndentToDepth,
  bulkTooDeep,
  levelUnder,
  MAX_MENU_DEPTH,
} = require("../../../lib/outlineUpkeep.js");
const { HAXCMS } = require("../../../lib/HAXCMS.js");
// DRAFT plugin platform: page.before.save / page.after.save (entity create on page) around new pages
const pluginSystem = require("../../../lib/plugins/pluginSystem.js");
const pluginsOn = () => process.env.HAXCMS_PLUGINS !== "off";
const pluginUser = (name) =>
  name
    ? { id: name, name, displayName: name, roles: ["admin"], avatar: null }
    : null;
const JSONOutlineSchema = require("../../../lib/JSONOutlineSchema.js");
const path = require("path");
const fs = require("fs-extra");
const { sanitizeHTMLForStorage } = require("../../../lib/sanitizeContent.js");
const {
  materializeInlineImages,
} = require("../../../lib/materializeInlineImages.js");
const { cutPageImages } = require("../../../lib/pageImageCuts.js");
const { rebuildPageMedia } = require("../../../lib/pageMedia.js");
const {
  getRequestHeaderValue,
  assertSiteFeature,
} = require("../siteRouteUtils.js");
/**
 * The id a create request asks for that is already taken, or "" when none is.
 * A page's id is also its folder (pages/<id>/index.html), so creating a page
 * under an id the site already has would leave two outline items on one file
 * and replace the first page's content. Checked for the whole request before
 * anything is written: against the pages the site has, and against the other
 * new pages in the same request. Ids are compared as they are stored
 * (generateMachineName), so two spellings of one id count as the same.
 * Mirrors haxcms-php createNode.
 */
function findRequestedPageIdConflict(site, nodeParams) {
  const taken = new Set();
  const items =
    site && site.manifest && Array.isArray(site.manifest.items)
      ? site.manifest.items
      : [];
  for (let i = 0; i < items.length; i++) {
    if (items[i] && items[i].id !== undefined && items[i].id !== null) {
      taken.add(String(items[i].id));
    }
  }
  const requested = [];
  if (Array.isArray(nodeParams["items"]) && nodeParams["items"].length > 0) {
    for (let i = 0; i < nodeParams["items"].length; i++) {
      const entry = nodeParams["items"][i];
      if (!entry || typeof entry !== "object") {
        continue;
      }
      // entries marked delete are skipped by the create loop
      if (entry["delete"] && entry["delete"] == true) {
        continue;
      }
      // same reading of the id as addPage: a whole number is its string
      requested.push(JSONOutlineSchema.normalizeOutlineId(entry["id"]));
    }
  } else if (nodeParams["node"] && typeof nodeParams["node"] === "object") {
    requested.push(nodeParams["node"]["id"]);
  }
  for (let i = 0; i < requested.length; i++) {
    const raw = requested[i];
    // no id asked for: the server makes a new one
    if (!raw) {
      continue;
    }
    const id = HAXCMS.generateMachineName(raw);
    if (taken.has(id)) {
      return id;
    }
    taken.add(id);
  }
  return "";
}
// what a page to be created says about itself, as text (or a number)
const PAGE_TEXT_FIELDS = [
  "id",
  "title",
  "slug",
  "location",
  "content",
  "contents",
  "duplicate",
];
/**
 * The first field of a page to be created that holds a list or an object
 * where text (or a number) belongs, or "" when all are fine. A single page's
 * parent and description are not looked at: anything but text there counts
 * as none (haxtheweb/issues#3394). Mirrors haxcms-php createNode.
 */
function findPageFieldNotText(nodeParams, hasItems) {
  const pages = hasItems ? nodeParams["items"] : [nodeParams["node"]];
  const fields = hasItems ? [...PAGE_TEXT_FIELDS, "parent"] : PAGE_TEXT_FIELDS;
  for (const page of pages) {
    for (const field of fields) {
      if (page[field] !== null && typeof page[field] === "object") {
        return field;
      }
    }
  }
  return "";
}
/**
 * @OA\Post(
 *     path="/createNode",
 *     tags={"cms","authenticated","node"},
 *     @OA\Parameter(
 *         name="jwt",
 *         description="JSON Web token, obtain by using  /login",
 *         in="query",
 *         required=true,
 *         @OA\Schema(type="string")
 *     ),
 *     @OA\RequestBody(
 *        @OA\MediaType(
 *             mediaType="application/json",
 *             @OA\Schema(
 *                 @OA\Property(
 *                     property="site",
 *                     type="object"
 *                 ),
 *                 @OA\Property(
 *                     property="node",
 *                     type="object"
 *                 ),
 *                 @OA\Property(
 *                     property="indent",
 *                     type="number"
 *                 ),
 *                 @OA\Property(
 *                     property="order",
 *                     type="number"
 *                 ),
 *                 @OA\Property(
 *                     property="parent",
 *                     type="string"
 *                 ),
 *                 @OA\Property(
 *                     property="description",
 *                     type="string"
 *                 ),
 *                 @OA\Property(
 *                     property="metadata",
 *                     type="object"
 *                 ),
 *                 required={"site","node"},
 *                 example={
 *                    "site": {
 *                      "name": "mysite"
 *                    },
 *                    "node": {
 *                      "id": null,
 *                      "title": "Cool post",
 *                      "location": null
 *                    },
 *                    "indent": null,
 *                    "order": null,
 *                    "parent": null,
 *                    "description": "An example description for the post",
 *                    "metadata": {"tags": "metadata,can,be,whatever,you,want","other":"stuff"}
 *                 }
 *             )
 *         )
 *     ),
 *    @OA\Response(
 *        response="200",
 *        description="object with full properties returned"
 *   )
 * )
 */
async function createNode(req, res) {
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
    let nodeParams = req.body;
    let item;
    let site = await HAXCMS.loadSite(req.body.site.name.toLowerCase());
    if (
      !assertSiteFeature(
        site,
        res,
        "addPage",
        "Adding pages is disabled for this site",
      )
    ) {
      return;
    }
    // implies we've been TOLD to create nodes
    // this is typically from a docx import
    // (same test as the items route: an empty items array is no bulk payload)
    const hasItems =
      Array.isArray(nodeParams["items"]) && nodeParams["items"].length > 0;
    if (
      !hasItems &&
      (!nodeParams["node"] ||
        typeof nodeParams["node"] !== "object" ||
        Array.isArray(nodeParams["node"]))
    ) {
      return res.status(400).json({
        status: 400,
        data: { message: "Node payload is required" },
      });
    }
    // every item of a bulk create is a page object: anything else is
    // refused before anything is written (same in haxcms-php)
    if (
      hasItems &&
      nodeParams["items"].some(
        (entry) => !entry || typeof entry !== "object" || Array.isArray(entry),
      )
    ) {
      return res.status(400).json({
        status: 400,
        data: { message: "Invalid items payload" },
      });
    }
    // a page's own fields are text (or left out): a list or an object there
    // is refused before anything is written (same in haxcms-php)
    const notText = findPageFieldNotText(nodeParams, hasItems);
    if (notText !== "") {
      return res.status(400).json({
        status: 400,
        data: { message: "Invalid " + notText + " value" },
      });
    }
    // a page id that is already taken is refused before anything is written
    // (the same answer saveOutline gives a new id sent twice)
    if (findRequestedPageIdConflict(site, nodeParams) !== "") {
      return res.status(400).json({
        status: 400,
        data: { message: "Each new outline item requires its own id" },
      });
    }
    // the outline is never deeper than MAX_MENU_DEPTH levels: a bulk create
    // that would put a page deeper is refused before anything is written,
    // the same as one page (haxtheweb/issues#3520)
    if (hasItems && bulkTooDeep(site.manifest.items, nodeParams["items"])) {
      return res.status(400).json({
        status: 400,
        data: {
          message: "Pages can be nested at most 10 levels deep",
          reason: "tooDeep",
        },
      });
    }
    if (hasItems) {
      // spec/06: a bulk create is one plugin transaction for the request (before hooks, the writes, after hooks)
      return pluginSystem.operation(
        site,
        {
          origin: "createNode",
          op: "createNode",
          user: pluginUser(activeUserName),
          lockWaitedMs: req.haxSiteLockWaitedMs,
          res,
        },
        async () => {
          // create pages; site.json is written and the generated files rebuilt
          // once for the whole request, not once per page (haxtheweb/issues#3248)
          // DRAFT plugin platform: every page about to be added goes to the before hooks first, as one bulk
          // transaction; a veto refuses the whole request before a folder is made
          const pluginChanges = pluginsOn()
            ? pluginSystem.outlineChanges([], nodeParams["items"])
            : [];
          if (pluginChanges.length) {
            const pre = await pluginSystem.beforeMany(
              site,
              "page",
              pluginChanges,
              {
                origin: "createNode",
                user: pluginUser(activeUserName),
              },
            );
            if (pre.veto) {
              return res.status(pre.veto.status || 409).json({
                status: pre.veto.status || 409,
                data: { message: pre.veto.message, plugin: pre.veto.plugin },
              });
            }
          }
          const bulk = { createdFolders: [] };
          let added = 0;
          try {
            for (let i = 0; i < nodeParams["items"].length; i++) {
              // outline-designer allows delete + confirmation but we don't have anything
              // so instead, just don't process the thing in question if asked to delete it
              if (
                nodeParams["items"][i]["delete"] &&
                nodeParams["items"][i]["delete"] == true
              ) {
                // do nothing
              } else {
                item = await site.addPage(
                  nodeParams["items"][i]["parent"],
                  nodeParams["items"][i]["title"],
                  "html",
                  // no slug: "" so addPage makes it from the title, as
                  // haxcms-php does (undefined would take its "welcome" default)
                  typeof nodeParams["items"][i]["slug"] === "string"
                    ? nodeParams["items"][i]["slug"]
                    : "",
                  nodeParams["items"][i]["id"],
                  nodeParams["items"][i]["indent"],
                  nodeParams["items"][i]["content"] ||
                    nodeParams["items"][i]["contents"] ||
                    "",
                  nodeParams["items"][i]["order"],
                  nodeParams["items"][i]["metadata"]
                    ? nodeParams["items"][i]["metadata"]
                    : null,
                  bulk,
                );
                added++;
              }
            }
          } catch (e) {
            // a page failed part way: keep the pages added before it, as the
            // per-page writes did, then report the error
            if (added > 0 || bulk.createdFolders.length > 0) {
              await site.finishBulkAddPages(bulk);
            }
            throw e;
          }
          if (added > 0) {
            await site.finishBulkAddPages(bulk);
          }
          // every entry was marked delete: nothing was created or committed
          if (!item) {
            return res.status(400).json({
              status: 400,
              data: {
                message: "Invalid items payload (every item is marked delete)",
              },
            });
          }
          await site.gitCommit(nodeParams["items"].length + " pages added");
          if (pluginChanges.length) {
            await pluginSystem.afterMany(site, "page", pluginChanges, {
              origin: "createNode",
              user: pluginUser(activeUserName),
            });
          }
          res.send({
            status: 200,
            data: item,
          });
        },
      );
    } else {
      // generate a new item based on the site
      // a copy of a page visitors can't open, or can't find in the menu,
      // starts out the same way unless the request says otherwise. Same rule
      // in haxcms-php (haxtheweb/issues#3596)
      const copyOf = nodeParams["node"]["duplicate"]
        ? site.loadNode(nodeParams["node"]["duplicate"])
        : null;
      if (copyOf) {
        const asked = { ...nodeParams["metadata"] };
        const kept = { published: false, hideInMenu: true };
        for (const [flag, value] of Object.entries(kept)) {
          if (!(flag in asked) && copyOf.metadata?.[flag] === value) {
            asked[flag] = value;
            nodeParams["metadata"] = asked;
          }
        }
      }
      item = site.itemFromParams(nodeParams);
      // the outline is never deeper than MAX_MENU_DEPTH levels; a page under
      // a parent already at the last level is refused before anything is
      // written, the same as an outline save (haxtheweb/issues#3466)
      if (
        item.parent != null &&
        item.parent !== "" &&
        levelUnder(site.manifest.items, item.parent) > MAX_MENU_DEPTH
      ) {
        return res.status(400).json({
          status: 400,
          data: {
            message: "Pages can be nested at most 10 levels deep",
            reason: "tooDeep",
          },
        });
      }
      item.metadata.images = [];
      item.metadata.videos = [];
      // DRAFT plugin page.before.save for the new page: a veto refuses it before anything is copied
      if (pluginsOn()) {
        const pre = await pluginSystem.before(
          site,
          "page",
          JSON.parse(JSON.stringify(item)),
          null,
          { user: pluginUser(activeUserName) },
        );
        if (pre.veto) {
          return res.status(pre.veto.status || 409).json({
            status: pre.veto.status || 409,
            data: { message: pre.veto.message, plugin: pre.veto.plugin },
          });
        }
      }
      // generate the boilerplate to fill this page
      // Security (SEC-PATH), PHP parity: the copy must land inside this site's
      // directory; refuse rather than writing anywhere else.
      const pageFolder = path.join(
        site.siteDirectory,
        item.location.replace("/index.html", ""),
      );
      const folderExisted = fs.existsSync(pageFolder);
      const copied = await HAXCMS.recurseCopy(
        HAXCMS.boilerplatePath + "page/default",
        pageFolder,
        [],
        site.siteDirectory,
      );
      if (copied === false) {
        return res.status(400).json({
          status: 400,
          data: { message: "Invalid node location" },
        });
      }
      // add the item back into the outline schema
      site.manifest.addItem(item);
      // place it among its siblings: at the order asked for (whoever held
      // that spot moves down), or at the end when no order was sent, so no
      // two siblings share an order; indent is the page's depth
      const placed = site.loadNode(item.id);
      if (placed) {
        const requestedOrder = Object.prototype.hasOwnProperty.call(
          nodeParams,
          "order",
        )
          ? parseInt(nodeParams["order"])
          : NaN;
        // the client counts orders as positions among the other pages, so
        // number those 0..n-1 before reading the order it sent
        compactSiblingOrders(site.manifest.items, placed);
        if (Number.isFinite(requestedOrder)) {
          placed.order = requestedOrder;
          makeRoomFor(site.manifest.items, placed);
        } else {
          placed.order =
            lastSiblingOrder(site.manifest.items, parentOf(placed), placed) + 1;
        }
        compactSiblingOrders(site.manifest.items);
        syncIndentToDepth(site.manifest.items);
        item.order = placed.order;
        item.indent = placed.indent;
      }
      try {
        await site.manifest.save();
      } catch (e) {
        // no page folder without its outline entry
        if (!folderExisted) {
          site.removeCreatedPageFolder(pageFolder);
        }
        throw e;
      }
      let alternateContent = "";
      // support for duplicating the content of another item
      if (nodeParams["node"]["duplicate"]) {
        // verify we can load this id
        let nodeToDuplicate;
        if (
          (nodeToDuplicate = site.loadNode(nodeParams["node"]["duplicate"]))
        ) {
          let content = await site.getPageContent(nodeToDuplicate);
          let page;
          // verify we actually have the id of an item that we just created
          if ((page = site.loadNode(item.id))) {
            // the copy keeps what the page says about itself, unless the
            // request says otherwise. Same list in haxcms-php
            const from = nodeToDuplicate.metadata || {};
            const copied = [
              "tags",
              "icon",
              "image",
              "accentColor",
              "pageType",
            ].filter((detail) => from[detail] && !page.metadata[detail]);
            copied.forEach((detail) => {
              page.metadata[detail] = from[detail];
            });
            // write it to the file system
            // this all seems round about but it's more secure
            alternateContent = sanitizeHTMLForStorage(content);
            if (rebuildPageMedia(page, alternateContent) || copied.length) {
              await site.manifest.save();
            }
            await page.writeLocation(alternateContent, site.siteDirectory);
          }
        }
      }
      // implies front end was told to generate a page with set content
      // this is possible when importing and processing a file to generate
      // html which becomes the boilerplated content in effect
      else if (nodeParams["node"]["contents"]) {
        let page;
        if ((page = site.loadNode(item.id))) {
          // write it to the file system
          const { html: rewritten, uuids } = await materializeInlineImages(
            nodeParams["node"]["contents"],
            site,
            {
              pageTitle:
                item.title ||
                (nodeParams["node"] && nodeParams["node"]["title"]),
            },
          );
          alternateContent = sanitizeHTMLForStorage(rewritten);
          await page.writeLocation(alternateContent, site.siteDirectory);
          // #3043: imported files are referenced by their FileEntity uuid
          // (the same source saveNode uses), returned directly by
          // materializeInlineImages from the Entity API. Set
          // page.metadata.files from those uuids rather than re-scanning:
          // mammoth docx output carries images as data URIs (which the
          // helper just saved), not pre-existing files/ refs.
          // only a page that brought files gets the list (same rule as
          // addPage and haxcms-php)
          const mediaChanged = rebuildPageMedia(page, alternateContent);
          if (uuids.length > 0) {
            if (!page.metadata) {
              page.metadata = {};
            }
            page.metadata.files = uuids;
          }
          if (mediaChanged || uuids.length > 0) {
            await site.manifest.save();
          }
        }
      }
      // the framing cuts and simple-img variants the content asks for, the
      // same as saveNode makes (haxtheweb/issues#3439); best effort
      await cutPageImages(site.siteDirectory, alternateContent);
      let createdPage = site.loadNode(item.id);
      if (createdPage) {
        site.writePageAlternateFormats(createdPage, alternateContent);
      }
      await site.gitCommit("Page added: " + item.title + " (" + item.id + ")");
      // update the alternate formats as a new page exists
      await site.updateAlternateFormats();
      if (pluginsOn()) {
        await pluginSystem.after(
          site,
          "page",
          JSON.parse(JSON.stringify(site.loadNode(item.id) || item)),
          null,
          { user: pluginUser(activeUserName) },
        );
      }
    }
    res.send({
      status: 200,
      data: item,
    });
  } else {
    res
      .status(403)
      .json({ status: 403, data: { message: "invalid site token" } });
  }
}
module.exports = createNode;
