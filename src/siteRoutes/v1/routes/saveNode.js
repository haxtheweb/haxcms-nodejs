const {
  isLocked,
  orderOf,
  makeRoomFor,
  compactSiblingOrders,
} = require("../../../lib/outlineUpkeep.js");
const { HAXCMS } = require("../../../lib/HAXCMS.js");
const path = require("path");
const { reserveSlugRoutes } = require("../../../lib/slugRules.js");
const { stripTags } = require("../../../lib/phpStrings.js");
const {
  toPlainText,
  pageDescriptionFromBody,
  isBlankPageTitle,
  DEFAULT_PAGE_TITLE,
} = require("../../../lib/sanitizePageMetadata.js");
const {
  sanitizeHTMLForStorage,
  sanitizeURLValue,
  sanitizeMetadataValue,
  sanitizeSettingText,
} = require("../../../lib/sanitizeContent.js");
const {
  getRequestHeaderValue,
  assertSiteFeature,
} = require("../siteRouteUtils.js");
const {
  isPathautoEnabled,
  cascadeSlugUpdates,
} = require("../../../lib/nodeDetailOperations.js");
const FileContentScanner = require("../../../lib/FileContentScanner.js");
const {
  pageDetailsSnapshot,
  pageSaveSummary,
} = require("../../../lib/pageSaveSummary.js");
const {
  cutPageImages,
  cutPageImageFraming,
} = require("../../../lib/pageImageCuts.js");
const { describePageImage } = require("../../../lib/pageImageInfo.js");
const { serializeFraming } = require("../../../lib/imageFraming.js");
// plugin platform: page.before.save / page.after.save around the write
const pluginSystem = require("../../../lib/plugins/pluginSystem.js");
const pluginsOn = () => process.env.HAXCMS_PLUGINS !== "off";
/**
 * @OA\Post(
 *    path="/saveNode",
 *    tags={"cms","authenticated","node"},
 *    @OA\Parameter(
 *         name="jwt",
 *         description="JSON Web token, obtain by using  /login",
 *         in="query",
 *         required=true,
 *         @OA\Schema(type="string")
 *    ),
 *    @OA\Response(
 *        response="200",
 *        description="Save a node"
 *   )
 * )
 */
async function saveNode(req, res) {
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
    let bodyParams = req.body;
    let site = await HAXCMS.loadSite(req.body["site"]["name"]);
    let schema = [];
    let body;
    if (bodyParams["node"]["body"]) {
      body = bodyParams["node"]["body"];
      // we ship the schema with the body
      if (bodyParams["node"]["schema"]) {
        schema = bodyParams["node"]["schema"];
      }
    }
    let details = {};
    // if we have details object then merge configure and advanced
    if (bodyParams["node"]["details"]) {
      if (
        bodyParams["node"]["details"]["node"] &&
        bodyParams["node"]["details"]["node"]["configure"]
      ) {
        for (var key in bodyParams["node"]["details"]["node"]["configure"]) {
          details[key] =
            bodyParams["node"]["details"]["node"]["configure"][key];
        }
      }
      if (
        bodyParams["node"]["details"]["node"] &&
        bodyParams["node"]["details"]["node"]["advanced"]
      ) {
        for (let key in bodyParams["node"]["details"]["node"]["advanced"]) {
          details[key] = bodyParams["node"]["details"]["node"]["advanced"][key];
        }
      }
    }
    // update the page's content, using manifest to find it
    // this ensures that writing is always to what the file system
    // determines to be the correct page
    // @todo review this step by step
    let page = site.loadNode(bodyParams["node"]["id"]);
    // a locked page is changed by nothing but unlocking it (the setLocked
    // item operation); the lock a save carries applies to an unlocked page
    if (isLocked(page)) {
      return res.status(423).json({
        status: 423,
        data: { message: "Page is locked", reason: "locked" },
      });
    }
    if (page) {
      // convert web location for loading into file location for writing
      if (body) {
        let bytes = 0;
        // see if we have multiple pages / this page has been told to split into multiple
        let pageData = HAXCMS.pageBreakParser(body);
        // only content after a <page-break> is written; without one nothing
        // would be saved, so say so instead of answering 200
        if (pageData.length === 0) {
          return res.status(400).json({
            status: 400,
            data: {
              message:
                "body must contain a <page-break> element; only content after it is saved",
            },
          });
        }
        // haxtheweb/issues#3542 A4: the POSTed page is written once, from
        // its own page-break: the one naming its id, else the first one with
        // no id. Any other page-break with no id is a new page after it (when
        // pages can be added), never another write over the POSTed page, so
        // a page-break appended to the content can't replace the page's
        // content, title or tags. Same rule in haxcms-php.
        const postedId = String(page.id);
        const postedPage = page;
        let postedClaimed = pageData.some(
          (data) =>
            data["attributes"]["item-id"] &&
            String(data["attributes"]["item-id"]) === postedId,
        );
        for (const data of pageData) {
          if (!data["attributes"]["item-id"]) {
            if (!postedClaimed) {
              data["attributes"]["item-id"] = postedId;
              postedClaimed = true;
            } else {
              delete data["attributes"]["item-id"];
            }
          }
        }
        // refused before anything is written: a page-break naming another
        // page that is locked, or a new page when pages can't be added
        for (const data of pageData) {
          const target = data["attributes"]["item-id"]
            ? site.loadNode(data["attributes"]["item-id"])
            : null;
          if (target && isLocked(target)) {
            return res.status(423).json({
              status: 423,
              data: { message: "Page is locked", reason: "locked" },
            });
          }
          if (
            !target &&
            !assertSiteFeature(
              site,
              res,
              "addPage",
              "Adding pages is disabled for this site",
            )
          ) {
            return;
          }
        }
        // new pages go right after the POSTed page, under the same parent
        let addedAfter = 0;
        // whether this save wrote the POSTed page (a body can name only others)
        const postedWritten = pageData.some(
          (data) =>
            data["attributes"]["item-id"] &&
            String(data["attributes"]["item-id"]) === postedId,
        );
        for (var i in pageData) {
          let data = pageData[i];
          // a page-break with no title attribute at all says nothing about
          // the title: an existing page keeps its own (agents, imports and
          // the API can send one). A blank title, or the text "null", is a
          // title that was cleared and saves the default, as does a new page
          // with none. Same rule in haxcms-php.
          if (
            !Object.prototype.hasOwnProperty.call(data["attributes"], "title")
          ) {
            const existing = data["attributes"]["item-id"]
              ? site.loadNode(data["attributes"]["item-id"])
              : null;
            if (existing && !isBlankPageTitle(existing.title)) {
              data["attributes"]["title"] = existing.title;
            }
          }
          if (isBlankPageTitle(toPlainText(data["attributes"]["title"]))) {
            data["attributes"]["title"] = DEFAULT_PAGE_TITLE;
          }
          if (
            !data["attributes"]["path"] ||
            data["attributes"]["path"] == "#"
          ) {
            data["attributes"]["path"] = data["attributes"]["title"];
          }
          // verify this pages does not exist; this is only possible if we parse multiple page-break
          // a capability that is not supported currently beyond experiments
          page = data["attributes"]["item-id"]
            ? site.loadNode(data["attributes"]["item-id"])
            : null;
          if (!page) {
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
            // generate a new item based on the site
            let nodeParams = {
              node: {
                title: data["attributes"]["title"],
                id: data["attributes"]["item-id"],
                location: data["attributes"]["path"],
              },
            };
            if (!data["attributes"]["item-id"]) {
              // split from the POSTed page: placed right after it
              addedAfter++;
              if (
                typeof postedPage.parent === "string" &&
                postedPage.parent !== ""
              ) {
                nodeParams.parent = postedPage.parent;
                nodeParams.indent = postedPage.indent;
              }
              nodeParams.order =
                (parseInt(postedPage.order, 10) || 0) + addedAfter;
            }
            // strict-mode fix: `item` was an undeclared (implicit global)
            // assignment — a ReferenceError in the babel-built dist/ and a
            // shared global across concurrent requests in src/
            const item = site.itemFromParams(nodeParams);
            // generate the boilerplate to fill this page
            // Security (SEC-PATH), PHP parity: the copy must land inside this site's
            // directory; refuse rather than writing anywhere else.
            const copied = await HAXCMS.recurseCopy(
              HAXCMS.boilerplatePath + "page/default",
              path.join(
                site.siteDirectory,
                item.location.replace("/index.html", ""),
              ),
              [],
              site.siteDirectory,
            );
            if (copied === false) {
              return res.status(400).json({
                status: 400,
                data: { message: "Invalid node location" },
              });
            }
            // add the item back into the outline schema; pages after a split
            // move down one place for it
            if (!data["attributes"]["item-id"]) {
              compactSiblingOrders(site.manifest.items);
              item.order = orderOf(postedPage) + addedAfter;
            }
            site.manifest.addItem(item);
            const placed = site.loadNode(item.id);
            if (!data["attributes"]["item-id"] && placed) {
              makeRoomFor(site.manifest.items, placed);
              compactSiblingOrders(site.manifest.items);
            }
            await site.manifest.save();
            await site.gitCommit(
              "Page added: " + item.title + " (" + item.id + ")",
            );
            // possible the item-id had to be made by back end
            data["attributes"]["item-id"] = item.id;
          }
          // now this should exist if it didn't a minute ago
          page = site.loadNode(data["attributes"]["item-id"]);
          let sanitizedContent = sanitizeHTMLForStorage(data["content"]);
          // what the page was before this save, for the commit summary
          const sendsDescription = !!(
            data["attributes"]["description"] &&
            data["attributes"]["description"] != ""
          );
          const detailsBeforeSave = pageDetailsSnapshot(page, sendsDescription);
          const contentBeforeSave =
            (typeof site.getPageContent === "function"
              ? await site.getPageContent(page)
              : "") || "";
          // DRAFT plugin platform: page.before.save (entity.before.update on page) may change the content or the
          // plugin's own metadata.plugins.<id> fields, or veto the save before anything is written
          let pluginPrevious = null;
          let pluginRecord = null;
          if (pluginsOn()) {
            pluginPrevious = {
              ...JSON.parse(JSON.stringify(page)),
              content:
                (typeof site.getPageContent === "function"
                  ? await site.getPageContent(page)
                  : "") || "",
            };
            const proposed = {
              ...JSON.parse(JSON.stringify(page)),
              title: data["attributes"]["title"]
                ? toPlainText(data["attributes"]["title"])
                : page.title,
              content: sanitizedContent,
            };
            const pre = await pluginSystem.before(
              site,
              "page",
              proposed,
              pluginPrevious,
              {
                user: activeUserName
                  ? {
                      id: activeUserName,
                      name: activeUserName,
                      displayName: activeUserName,
                      roles: ["admin"],
                      avatar: null,
                    }
                  : null,
              },
            );
            if (pre.veto) {
              return res.status(pre.veto.status || 409).json({
                status: pre.veto.status || 409,
                data: { message: pre.veto.message, plugin: pre.veto.plugin },
              });
            }
            pluginRecord = pre.record;
            // core sanitizes whatever plugins hand back, as it does for authors
            sanitizedContent = sanitizeHTMLForStorage(
              String(pluginRecord.content ?? sanitizedContent),
            );
          }
          // @todo make sure that we stripped off page-break
          // and now save WITHOUT the top level page-break
          // to avoid duplication issues
          bytes = await page.writeLocation(
            sanitizedContent,
            site.siteDirectory,
          );
          if (bytes === false) {
            return res.status(500).json({
              status: 500,
              data: { message: "failed to write" },
            });
          } else {
            // framed photos (ddd-hero) and simple-img variants are served
            // from files made at save time; a photo that can't be cut shows
            // as the original (best effort, never fails the save)
            await cutPageImages(site.siteDirectory, sanitizedContent);
            // sanity check
            if (!page.metadata) {
              page.metadata = {};
            }
            // the title as stored before this save: pathauto below only
            // regenerates the slug when this save renames the page
            const titleBeforeSave = page.title ? String(page.title) : "";
            // update attributes in the page
            if (data["attributes"]["title"]) {
              // Security (SEC-SANITIZE): decode entities THEN strip tags so
              // `&lt;img onerror&gt;` can't decode into markup after the strip
              // stored without leading or trailing white space
              page.title = toPlainText(data["attributes"]["title"]).trim();
            }
            if (
              Object.prototype.hasOwnProperty.call(
                data["attributes"],
                "override-pathauto",
              )
            ) {
              const val = data["attributes"]["override-pathauto"];
              page.metadata.overridePathauto = val !== false && val !== "false";
            } else {
              // attribute absent means the user unchecked the override toggle
              // (Lit reflect removes the attribute when the Boolean is false).
              // Clear it so the page returns to automatic slug behavior.
              page.metadata.overridePathauto = false;
            }
            if (data["attributes"]["slug"]) {
              // machine name should more aggressively scrub the slug than
              // clean title; no segment may be the reserved "x" route
              // @todo need to verify this doesn't already exist
              page.slug = reserveSlugRoutes(
                HAXCMS.generateSlugName(data["attributes"]["slug"]),
              );
            }
            // a content save never moves the page: the page-break's parent,
            // order and depth are ignored. The client renumbers sibling
            // orders when it loads the outline, so those values need not
            // match the outline; pages move through the item operations.
            // allow setting theme via page break
            if (
              data["attributes"]["developer-theme"] &&
              data["attributes"]["developer-theme"] != ""
            ) {
              let themes = HAXCMS.getThemes();
              let value = sanitizeSettingText(
                data["attributes"]["developer-theme"],
              );
              // support for removing the custom theme or applying none
              if (
                value == "_none_" ||
                value == "" ||
                !value ||
                !themes[value]
              ) {
                delete page.metadata.theme;
              }
              // ensure it exists
              else if (themes[value]) {
                // a copy: setting key must not change the shared
                // HAXCMS.config.themes entry
                page.metadata.theme = JSON.parse(JSON.stringify(themes[value]));
                page.metadata.theme.key = value;
              }
            } else if (page.metadata.theme) {
              delete page.metadata.theme;
            }
            // Canonical slug rule (praw KNOWLEDGE.md, haxtheweb/issues#3292):
            // a slug is regenerated only when the page's title or parent
            // changes, so shared URLs never move on a plain content save. A
            // content save never changes the parent, so only a rename counts
            // here (haxtheweb/issues#3520: a Kit page shipped as "home" was
            // renamed on its first body save). Same as haxcms-php saveNode.
            const pathautoEnabled = isPathautoEnabled(site);
            const renamedThisSave =
              String(page.title ?? "") !== titleBeforeSave;
            if (
              pathautoEnabled &&
              !page.metadata.overridePathauto &&
              renamedThisSave
            ) {
              const cleanTitle = HAXCMS.cleanTitle(page.title);
              page.slug = site.getUniqueSlugName(cleanTitle, page, true);
              // descendants carry the parent's segment; re-slug the branch
              // (overridePathauto children keep theirs), as haxcms-php does
              if (Array.isArray(site.manifest.items)) {
                cascadeSlugUpdates(site, site.manifest.items, [page.id]);
              }
            }
            // boolean so these are either there or not
            // historically we are published if this value is not set
            // and that will remain true however as we save / update pages
            // this will ensure that we set things to published
            if (data["attributes"]["published"]) {
              page.metadata.published = true;
            } else {
              page.metadata.published = false;
            }
            // support for defining and updating page type
            if (
              data["attributes"]["page-type"] &&
              data["attributes"]["page-type"] != ""
            ) {
              page.metadata.pageType = data["attributes"]["page-type"];
            }
            // they sent across nothing but we had something previously
            else if (page.metadata.pageType) {
              delete page.metadata.pageType;
            }
            // support for defining and updating hideInMenu which behaves strangely on DOM side for whatever reason
            if (typeof data["attributes"]["hide-in-menu"] !== "undefined") {
              page.metadata.hideInMenu = true;
            } else {
              page.metadata.hideInMenu = false;
            }
            // "Hide page title" (page-break hide-title): the title shows unless
            // the page hides it, so it is only stored while it is on
            if (typeof data["attributes"]["hide-title"] !== "undefined") {
              page.metadata.hideTitle = true;
            } else if (
              Object.prototype.hasOwnProperty.call(page.metadata, "hideTitle")
            ) {
              delete page.metadata.hideTitle;
            }
            // support for defining and updating related-items
            if (
              data["attributes"]["related-items"] &&
              data["attributes"]["related-items"] != ""
            ) {
              page.metadata.relatedItems = sanitizeMetadataValue(
                data["attributes"]["related-items"],
              );
            }
            // they sent across nothing but we had something previously
            else if (page.metadata.relatedItems) {
              delete page.metadata.relatedItems;
            }
            // support for defining and updating image
            if (
              data["attributes"]["image"] &&
              data["attributes"]["image"] != ""
            ) {
              page.metadata.image = sanitizeURLValue(
                data["attributes"]["image"],
                "",
              );
            }
            // they sent across nothing but we had something previously
            else if (page.metadata.image) {
              delete page.metadata.image;
            }
            // support for defining and updating page type
            if (
              data["attributes"]["tags"] &&
              data["attributes"]["tags"] != ""
            ) {
              page.metadata.tags = toPlainText(data["attributes"]["tags"]);
            }
            // they sent across nothing but we had something previously
            else if (page.metadata.tags) {
              delete page.metadata.tags;
            }
            // support for defining and updating page accentColor
            if (
              data["attributes"]["accent-color"] &&
              data["attributes"]["accent-color"] != ""
            ) {
              page.metadata.accentColor = sanitizeMetadataValue(
                data["attributes"]["accent-color"],
              );
            }
            // they sent across nothing but we had something previously
            else if (page.metadata.accentColor) {
              delete page.metadata.accentColor;
            }
            // support for defining and updating page type
            if (
              data["attributes"]["icon"] &&
              data["attributes"]["icon"] != ""
            ) {
              page.metadata.icon = sanitizeMetadataValue(
                data["attributes"]["icon"],
                false,
              );
            }
            // they sent across nothing but we had something previously
            else if (page.metadata.icon) {
              delete page.metadata.icon;
            }
            // support for defining an image to represent the page
            if (
              data["attributes"]["image"] &&
              data["attributes"]["image"] != ""
            ) {
              page.metadata.image = sanitizeURLValue(
                data["attributes"]["image"],
                "",
              );
            }
            // they sent across nothing but we had something previously
            else if (page.metadata.image) {
              delete page.metadata.image;
            }
            // how the page image is framed at each screen size, for themes
            // that show it as a banner (page-break image-framing;
            // haxtheweb/issues#2976): only well-formed rects are kept, and
            // only while the page has an image. Mirrors haxcms-php saveNode.
            // (attribute values arrive entity-encoded: decode before parsing)
            const imageFraming =
              page.metadata.image &&
              typeof data["attributes"]["image-framing"] === "string"
                ? serializeFraming(
                    toPlainText(data["attributes"]["image-framing"]),
                  )
                : "";
            if (imageFraming !== "") {
              page.metadata.imageFraming = imageFraming;
            } else if (
              Object.prototype.hasOwnProperty.call(
                page.metadata,
                "imageFraming",
              )
            ) {
              delete page.metadata.imageFraming;
            }
            // support for defining and updating linkUrl (page redirect)
            if (
              data["attributes"]["link-url"] &&
              data["attributes"]["link-url"] != ""
            ) {
              page.metadata.linkUrl = sanitizeURLValue(
                data["attributes"]["link-url"],
                "",
              );
            }
            // they sent across nothing but we had something previously
            else if (page.metadata.linkUrl) {
              delete page.metadata.linkUrl;
            }
            // support for defining and updating linkTarget (redirect window target)
            if (
              data["attributes"]["link-target"] &&
              data["attributes"]["link-target"] != ""
            ) {
              page.metadata.linkTarget = sanitizeMetadataValue(
                data["attributes"]["link-target"],
              );
            }
            // they sent across nothing but we had something previously
            else if (page.metadata.linkTarget) {
              delete page.metadata.linkTarget;
            }
            if (!data["attributes"]["locked"]) {
              page.metadata.locked = false;
            } else {
              page.metadata.locked = true;
            }
            // update the updated timestamp
            page.metadata.updated = Math.floor(Date.now() / 1000);
            let clean = stripTags(body);
            // auto generate a text only description from first 200 chars
            // unless we were sent one to use
            if (
              data["attributes"]["description"] &&
              data["attributes"]["description"] != ""
            ) {
              // Security (SEC-SANITIZE): decode then strip (see title)
              page.description = toPlainText(data["attributes"]["description"]);
            } else {
              // Security (SEC-SANITIZE): description is plain text derived
              // from this page's body as saved (sanitized content, never the
              // <page-break> element or its attributes)
              page.description = pageDescriptionFromBody(sanitizedContent);
            }
            let readtime = Math.round(countWords(clean) / 200);
            // account for uber small body
            if (readtime == 0) {
              readtime = 1;
            }
            page.metadata.readtime = readtime;
            // reset because we rebuild this each page save
            page.metadata.videos = [];
            page.metadata.images = [];
            // pull schema apart and see if we have any media
            // that other things could use for metadata / theming purposes
            let schemaElements = [];
            if (Array.isArray(schema)) {
              schemaElements = schema;
            } else if (schema && typeof schema === "object") {
              for (var schemaKey in schema) {
                if (schema[schemaKey]) {
                  schemaElements.push(schema[schemaKey]);
                }
              }
            }
            for (var elementKey in schemaElements) {
              let element = schemaElements[elementKey];
              if (!element || !element["tag"]) {
                continue;
              }
              if (!element["properties"]) {
                element["properties"] = {};
              }
              switch (element["tag"]) {
                case "img":
                  if (element["properties"]["src"]) {
                    page.metadata.images.push(element["properties"]["src"]);
                  }
                  break;
                case "a11y-gif-player":
                  if (element["properties"]["src"]) {
                    page.metadata.images.push(element["properties"]["src"]);
                  }
                  break;
                case "media-image":
                  if (element["properties"]["source"]) {
                    page.metadata.images.push(element["properties"]["source"]);
                  }
                  break;
                case "video-player":
                  if (element["properties"]["source"]) {
                    page.metadata.videos.push(element["properties"]["source"]);
                  }
                  break;
              }
            }
            // #3043: rebuild page.metadata.files as a deduped uuid-string
            // array from a content path-scan. A file removed from the
            // content drops out of the set automatically.
            await FileContentScanner.rebuildPageFilesUuids(
              site,
              page,
              sanitizedContent,
            );
            // DRAFT plugin platform: keep the plugin-owned fields the before hooks set (core drops undeclared ones)
            if (
              pluginRecord &&
              pluginRecord.metadata &&
              pluginRecord.metadata.plugins
            ) {
              page.metadata.plugins = pluginRecord.metadata.plugins;
            }
            // haxtheweb/issues#3293: site.json is written once, then the
            // generated files are rebuilt from it (it was written, rebuilt
            // from, then written again with the new timestamp). The feeds'
            // build date is now this save's; a failed site.json write
            // leaves site.json and the generated files as they were.
            // the page image's framing cuts, best effort like the content's
            await cutPageImageFraming(site.siteDirectory, page.metadata);
            // and its size and small copy, for themes that list pages
            await describePageImage(site.siteDirectory, page.metadata);
            await site.updateNode(page, false);
            await site.writePageAlternateFormats(page, sanitizedContent);
            // stamp the site as updated and save site.json in tree order
            // (orderTree), the same order every reordering save writes;
            // mirrors saveNode in haxcms-php
            site.manifest.metadata.site.updated = Math.floor(Date.now() / 1000);
            await site.manifest.save();
            await site.updateAlternateFormats();
            await site.gitCommit(
              pageSaveSummary(
                page,
                detailsBeforeSave,
                pageDetailsSnapshot(page, sendsDescription),
                contentBeforeSave !== sanitizedContent,
              ),
            );
            if (pluginsOn()) {
              await pluginSystem.after(
                site,
                "page",
                {
                  ...JSON.parse(JSON.stringify(page)),
                  content: sanitizedContent,
                },
                pluginPrevious,
              );
            }
          }
        }
        // the answer is the POSTed page, never a page split from it; a body
        // that only names other pages answers the last one written, as before
        return res.send({
          status: 200,
          data: postedWritten ? site.loadNode(postedId) || postedPage : page,
        });
      } else {
        // Mirror PHP behavior: if body is missing, treat as failed write instead of hanging
        return res.status(500).json({
          status: 500,
          data: { message: "failed to write" },
        });
      }
    } else {
      return res
        .status(500)
        .json({ status: 500, data: { message: "Server error" } });
    }
  } else {
    res
      .status(403)
      .json({ status: 403, data: { message: "invalid site token" } });
  }
}
function countWords(str) {
  return str.trim().split(/\s+/).length;
}
module.exports = saveNode;
