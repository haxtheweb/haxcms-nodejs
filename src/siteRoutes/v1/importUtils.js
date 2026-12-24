const { parse } = require("node-html-parser");
const { htmlFromEl } = require("../../lib/convertUtils.js");
const JSONOutlineSchemaItem = require("../../lib/JSONOutlineSchemaItem.js");
const { HAXCMS } = require("../../lib/HAXCMS.js");

function getHighestHeadingLevel(doc) {
  for (let level = 1; level <= 4; level++) {
    const headings = doc.querySelectorAll(`h${level}`);
    if (headings.length > 0) {
      return level;
    }
  }
  return null;
}

// elements that sit inside a line of text, so text beside them belongs to
// the same paragraph. Same list as haxcms-php HAXCMS_IMPORT_INLINE_TAGS.
const INLINE_TAGS = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "br",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "font",
  "i",
  "img",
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
]);

/**
 * haxtheweb/issues#3542 A9: text written straight into the body ("<p>One</p>
 * Two<br>Three") is page content too. Every run of text and inline elements
 * between blocks that holds any text becomes one paragraph, so importing
 * keeps it instead of keeping the blocks only. A run with no text (an image
 * or a link on its own) stays as it was. Same rule as haxcms-php
 * haxcmsImportSimpleHtmlToElements.
 * @param {string} html the import's HTML
 * @returns {string} the same HTML with loose text in paragraphs
 */
// the ASCII white space HTML trims (space, tab, LF, CR, FF) off both ends,
// by index (PHP trim with the same list)
const ASCII_SPACE = " \t\n\r\f";
function trimAsciiSpace(text) {
  let start = 0;
  let end = text.length;
  while (start < end && ASCII_SPACE.indexOf(text.charAt(start)) !== -1) {
    start++;
  }
  while (end > start && ASCII_SPACE.indexOf(text.charAt(end - 1)) !== -1) {
    end--;
  }
  return text.substring(start, end);
}

function wrapLooseText(html) {
  const doc = parse(`<div id="import-wrapper">${html}</div>`);
  const wrapper = doc.querySelector("#import-wrapper");
  if (!wrapper) {
    return html;
  }
  let out = "";
  let run = [];
  let runHasText = false;
  const flush = () => {
    if (runHasText) {
      const inner = trimAsciiSpace(run.map((node) => node.toString()).join(""));
      out += `<p>${inner}</p>`;
    } else {
      run.forEach((node) => {
        out += node.toString();
      });
    }
    run = [];
    runHasText = false;
  };
  let changed = false;
  for (const child of wrapper.childNodes) {
    if (child.nodeType === 3) {
      run.push(child);
      if (child.rawText.replace(/[ \t\n\r\f]+/g, "") !== "") {
        runHasText = true;
        changed = true;
      }
    } else if (
      child.nodeType === 1 &&
      INLINE_TAGS.has(String(child.rawTagName || "").toLowerCase())
    ) {
      run.push(child);
    } else {
      flush();
      if (child.nodeType === 1) {
        out += child.toString();
      }
    }
  }
  flush();
  return changed ? out : html;
}

function processSinglePageContent(wrapperEl) {
  if (!wrapperEl) {
    return "<p></p>";
  }
  let content = "";
  for (const child of wrapperEl.childNodes) {
    if (child && child.tagName) {
      content += htmlFromEl(child);
    }
  }
  return content !== "" ? content : wrapperEl.innerHTML;
}

function importSinglePage(title, content, pValue) {
  let item = new JSONOutlineSchemaItem();
  item.title = title;
  item.slug = HAXCMS.cleanTitle(item.title);
  item.order = 0;
  item.parent = pValue;
  item.contents = content;
  return item;
}

async function nextUntilElement(elem, tagMatches) {
  var siblings = [];
  elem = elem.nextElementSibling;
  while (elem) {
    if (tagMatches.includes(elem.tagName)) {
      break;
    }
    siblings.push(elem);
    elem = elem.nextElementSibling;
  }
  return {
    siblings: siblings,
    lastEl: elem,
  };
}

// a paragraph with nothing in it, such as the blank lines Word puts at the top
const EMPTY_PARAGRAPH = /^<p[^>]*>[ \t\r\n]*<\/p>$/i;

/**
 * The HTML of everything before `heading`, in document order, up to
 * `wrapper`. Splitting a document at its headings starts at the first one, so
 * what comes before it goes at the top of the first page: an import never
 * drops content. Empty paragraphs are left out. Same rule as haxcms-php
 * haxcmsImportContentBefore.
 */
function contentBefore(heading, wrapper) {
  const levels = [];
  let at = heading;
  while (at && at !== wrapper && at.parentNode) {
    const before = [];
    for (const child of at.parentNode.childNodes) {
      if (child === at) {
        break;
      }
      if (child.tagName && !EMPTY_PARAGRAPH.test(child.toString())) {
        before.push(htmlFromEl(child));
      }
    }
    levels.unshift(before.join(""));
    at = at.parentNode;
  }
  return levels.join("");
}

/**
 * Add what follows the elements `heading` sits in to the last page made from
 * it. A heading's siblings end where its container does, so with
 * <header><h1>Title</h1></header><p>Body</p> the body is beside the header,
 * not beside the heading. Stops at the next `stopTag` heading, keeping what
 * its container holds before it. Nothing to do for a heading that is a direct
 * child of `wrapper`.
 */
function addContentAfter(item, heading, stopTag, wrapper) {
  let html = "";
  let at = heading;
  // the heading's own siblings reach another heading first: they were split
  for (
    let next = heading.nextElementSibling;
    next;
    next = next.nextElementSibling
  ) {
    if (next.tagName === stopTag) {
      return;
    }
  }
  at = at.parentNode;
  while (at && at !== wrapper && at.parentNode) {
    for (
      let next = at.nextElementSibling;
      next;
      next = next.nextElementSibling
    ) {
      const stop =
        next.tagName === stopTag
          ? next
          : next.querySelector(stopTag.toLowerCase());
      if (stop) {
        item.contents = joinContents(
          item.contents,
          html + (stop === next ? "" : contentBefore(stop, next)),
        );
        return;
      }
      html += htmlFromEl(next);
    }
    at = at.parentNode;
  }
  item.contents = joinContents(item.contents, html);
}

function joinContents(contents, added) {
  if (added === "") {
    return contents;
  }
  return contents === "<p></p>" ? added : contents + added;
}

function getFallbackContent(type) {
  switch (type) {
    case "portfolio":
      return `<p>Enjoy my portfolio and let me know if you have questions.</p>
<lesson-overview>
  <lesson-highlight smart="pages"></lesson-highlight>
</lesson-overview>`;
    case "course":
      return `<p>Welcome to the lesson.</p>
<lesson-overview>
  <lesson-highlight smart="pages"></lesson-highlight>
  <lesson-highlight smart="readTime"></lesson-highlight>
  <lesson-highlight smart="selfChecks"></lesson-highlight>
  <lesson-highlight smart="audio"></lesson-highlight>
  <lesson-highlight smart="video"></lesson-highlight>
</lesson-overview>
<p>Let's begin!</p>`;
    default:
      return "<p></p>";
  }
}

const HEADING_TAGS = ["H1", "H2", "H3", "H4", "H5", "H6"];

/**
 * The item id -> parent id map a site export carries in data-item-parents on
 * its container, or {} when it's missing or not a JSON object of strings.
 */
function readItemParents(el) {
  const raw = el ? el.getAttribute("data-item-parents") : null;
  if (!raw) {
    return {};
  }
  try {
    const value = JSON.parse(raw);
    const parents = {};
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const key of Object.keys(value)) {
        if (typeof value[key] === "string") {
          parents[key] = value[key];
        }
      }
    }
    return parents;
  } catch {
    return {};
  }
}

/**
 * Pages of a HAXcms site export, or null when the HTML isn't one.
 *
 * Two export shapes carry their pages as blocks: the document export
 * (main[data-haxcms-export="site"] > article[data-item-id], each article's
 * first heading its title) and the wrapped export (a container with
 * data-item-parents around a heading followed by div[data-jos-item-id] for
 * each page). The container's data-item-parents (exports made since it was
 * added) says each page's parent, so the outline comes back as it was; older
 * document exports import flat in order. div[data-jos-item-id] blocks without
 * that container (older wrapped exports, hand-made files) are left to the
 * heading-based import. haxcms-php haxcmsImportSiteExportBlocks keeps the
 * same rules.
 */
function readSiteExportBlocks(doc) {
  const blocks = [];
  const main = doc.querySelector('main[data-haxcms-export="site"]');
  const articles = main
    ? main.childNodes.filter(
        (n) => n && n.tagName === "ARTICLE" && n.hasAttribute("data-item-id"),
      )
    : [];
  if (articles.length > 0) {
    const parents = readItemParents(main);
    for (const article of articles) {
      let title = "";
      let contents = "";
      for (const child of article.childNodes) {
        if (!child || !child.tagName) {
          continue;
        }
        if (title === "" && HEADING_TAGS.includes(child.tagName)) {
          title = child.text.trim();
        } else {
          contents += htmlFromEl(child);
        }
      }
      const id = article.getAttribute("data-item-id") || "";
      blocks.push({
        id: id,
        parent: parents[id] || "",
        title: title,
        contents: contents,
      });
    }
    return blocks;
  }
  const container = doc.querySelector("[data-item-parents]");
  const divs = container
    ? container.querySelectorAll("div[data-jos-item-id]")
    : [];
  if (divs.length === 0) {
    return null;
  }
  const parents = readItemParents(container);
  for (const div of divs) {
    const heading = div.previousElementSibling;
    if (!heading || !HEADING_TAGS.includes(heading.tagName)) {
      return null;
    }
    let contents = "";
    for (const child of div.childNodes) {
      if (child && child.tagName) {
        contents += htmlFromEl(child);
      }
    }
    const id = div.getAttribute("data-jos-item-id") || "";
    blocks.push({
      id: id,
      parent: parents[id] || "",
      title: heading.text.trim(),
      contents: contents,
    });
  }
  return blocks;
}

function importSiteExportBlocks(blocks, parentId, type) {
  // an export lists pages in outline order, which can put a page before its
  // parent, so make every page first and link parents second
  const items = [];
  const byExportId = {};
  for (const block of blocks) {
    const item = new JSONOutlineSchemaItem();
    item.title = block.title.replace(/\s+/g, " ") || "Untitled";
    item.contents = block.contents;
    if (block.id && !byExportId[block.id]) {
      byExportId[block.id] = item;
    }
    items.push(item);
  }
  const parentOf = new Map();
  blocks.forEach((block, i) => {
    const parentItem = block.parent ? byExportId[block.parent] : null;
    parentOf.set(
      items[i],
      parentItem && parentItem !== items[i] ? parentItem : null,
    );
  });
  // in a parent chain that loops back on itself the first page found becomes
  // top level (haxcms-php haxcmsImportSiteExportItems keeps the same rule)
  const depthOf = (item) => {
    let depth = 0;
    let at = parentOf.get(item);
    while (at && depth <= items.length) {
      depth++;
      at = parentOf.get(at);
    }
    return at ? -1 : depth;
  };
  const slugOf = (item) => {
    const parentItem = parentOf.get(item);
    return (
      (parentItem ? slugOf(parentItem) + "/" : "") +
      HAXCMS.cleanTitle(item.title)
    );
  };
  const order = {};
  for (const item of items) {
    if (depthOf(item) < 0) {
      parentOf.set(item, null);
    }
  }
  for (const item of items) {
    const parentItem = parentOf.get(item);
    item.parent = parentItem ? parentItem.id : parentId;
    item.indent = depthOf(item);
    item.slug = slugOf(item);
    const key = item.parent || "";
    item.order = order[key] || 0;
    order[key] = item.order + 1;
    if (item.contents === "") {
      item.contents = parentItem ? "<p></p>" : getFallbackContent(type);
    }
  }
  return items;
}

/**
 * Parse HTML from an import wrapper into a JSON Outline Schema items array.
 *
 * @param {string} html - raw HTML string
 * @param {object} options
 * @param {string} options.titleValue - base title for single-page imports
 * @param {string} options.method - 'site' | 'branch' | 'page'
 * @param {string} options.type - 'course' | 'portfolio' | ''
 * @param {string|null} options.parentId
 * @returns {Promise<Array>} items array
 */
async function importHtmlToItems(html, options) {
  const doc = parse(`<div id="import-wrapper">${wrapLooseText(html)}</div>`);
  const method = options.method || "site";
  const type = options.type || "";
  const parentId = options.parentId || null;
  const titleValue = options.titleValue || "import";
  let items = [];

  switch (method) {
    case "site": {
      const exportBlocks = readSiteExportBlocks(doc);
      if (exportBlocks && exportBlocks.length > 0) {
        items = importSiteExportBlocks(exportBlocks, parentId, type);
        break;
      }
      const highestLevel = getHighestHeadingLevel(doc);
      const rootTag = highestLevel ? `h${highestLevel}` : null;
      const childTag =
        highestLevel && highestLevel < 4 ? `h${highestLevel + 1}` : null;
      const rootTagName = rootTag ? rootTag.toUpperCase() : null;
      const childTagName = childTag ? childTag.toUpperCase() : null;

      if (!rootTag) {
        items.push(
          importSinglePage(
            titleValue,
            processSinglePageContent(doc.querySelector("#import-wrapper")),
            parentId,
          ),
        );
      } else {
        const rootHeadings = doc.querySelectorAll(rootTag);
        let rootOrder = 0;
        const rootStopTags = [rootTagName];
        const childStopTags = childTagName
          ? [...rootStopTags, childTagName]
          : rootStopTags;

        for await (const rootHeading of rootHeadings) {
          let item = new JSONOutlineSchemaItem();
          item.title = rootHeading.text
            .trim()
            .replace("  ", " ")
            .replace("  ", " ");
          item.slug = HAXCMS.cleanTitle(item.title);
          item.order = rootOrder;
          item.parent = parentId;
          rootOrder += 1;
          let tmp = await nextUntilElement(rootHeading, rootStopTags);
          let rootChildren = tmp.siblings;
          let contents =
            items.length === 0
              ? contentBefore(rootHeading, doc.querySelector("#import-wrapper"))
              : "";
          let childHeading = null;
          for await (const rootChild of rootChildren) {
            if (childTagName && rootChild.tagName === childTagName) {
              childHeading = rootChild;
              break;
            } else if (childHeading === null) {
              contents += htmlFromEl(rootChild);
            }
          }
          item.contents = contents !== "" ? contents : getFallbackContent(type);
          items.push(item);
          if (childHeading) {
            let childOrder = 0;
            while (
              childHeading !== null &&
              childHeading.tagName === childTagName
            ) {
              let item2 = new JSONOutlineSchemaItem();
              item2.title = childHeading.text
                .trim()
                .replace("  ", " ")
                .replace("  ", " ");
              item2.slug = item.slug + "/" + HAXCMS.cleanTitle(item2.title);
              item2.order = childOrder;
              childOrder += 1;
              item2.indent = 1;
              item2.parent = item.id;
              let tmp = await nextUntilElement(childHeading, childStopTags);
              let childChildren = tmp.siblings;
              childHeading = tmp.lastEl;
              let contents2 = "";
              for await (const childChild of childChildren) {
                contents2 += htmlFromEl(childChild);
              }
              item2.contents = contents2 !== "" ? contents2 : "<p></p>";
              items.push(item2);
            }
          }
          addContentAfter(
            items[items.length - 1],
            rootHeading,
            rootTagName,
            doc.querySelector("#import-wrapper"),
          );
        }
      }
      break;
    }
    case "branch": {
      const highestLevel = getHighestHeadingLevel(doc);
      const rootTag = highestLevel ? `h${highestLevel}` : null;
      const rootTagName = rootTag ? rootTag.toUpperCase() : null;

      if (!rootTag) {
        items.push(
          importSinglePage(
            titleValue,
            processSinglePageContent(doc.querySelector("#import-wrapper")),
            parentId,
          ),
        );
      } else {
        const rootHeadings = doc.querySelectorAll(rootTag);
        let order = 0;
        const rootStopTags = [rootTagName];

        for await (const rootHeading of rootHeadings) {
          let item = new JSONOutlineSchemaItem();
          item.title = rootHeading.text
            .trim()
            .replace("  ", " ")
            .replace("  ", " ");
          item.slug = HAXCMS.cleanTitle(item.title);
          item.order = order;
          item.parent = parentId;
          order += 1;
          let tmp = await nextUntilElement(rootHeading, rootStopTags);
          let rootChildren = tmp.siblings;
          let contents =
            items.length === 0
              ? contentBefore(rootHeading, doc.querySelector("#import-wrapper"))
              : "";
          for await (const rootChild of rootChildren) {
            contents += htmlFromEl(rootChild);
          }
          item.contents = contents !== "" ? contents : getFallbackContent(type);
          items.push(item);
          addContentAfter(
            item,
            rootHeading,
            rootTagName,
            doc.querySelector("#import-wrapper"),
          );
        }
      }
      break;
    }
    case "page":
    default: {
      items.push(
        importSinglePage(
          titleValue,
          processSinglePageContent(doc.querySelector("#import-wrapper")),
          parentId,
        ),
      );
      break;
    }
  }

  return items;
}

module.exports = {
  importHtmlToItems,
  wrapLooseText,
  getHighestHeadingLevel,
  processSinglePageContent,
  importSinglePage,
  nextUntilElement,
  contentBefore,
  addContentAfter,
  getFallbackContent,
};
