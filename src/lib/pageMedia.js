const { parse } = require("node-html-parser");

/**
 * The image and video lists each page keeps in site.json: metadata.images and
 * metadata.videos, the addresses as written, in page order
 * (haxtheweb/issues#3574).
 *
 * Invariants:
 * - The lists come from the page's stored HTML, never from what a client says
 *   is in it, so a page saved in the editor, an imported page and a rebuilt
 *   one list the same things. Media inside other blocks is listed too.
 * - A data: address is not listed: it is the file itself, not where it is.
 * - A page that has no media and no lists is left without lists.
 * Reports counts the same tags and attributes (insights-analyzer.js,
 * mediaIndex). Mirrors haxcms-php lib/PageMedia.php.
 */

// tag: [list, attribute that holds the address]
const MEDIA = {
  img: ["images", "src"],
  "a11y-gif-player": ["images", "src"],
  "media-image": ["images", "source"],
  "video-player": ["videos", "source"],
};
const LISTS = ["images", "videos"];

/** The media in a page's HTML: { images: [address], videos: [address] }. */
function extractPageMedia(html) {
  const found = { images: [], videos: [] };
  if (typeof html !== "string" || html === "") {
    return found;
  }
  // only script and style hold text; the default also skips <pre> and <noscript>
  parse(`<div>${html}</div>`, {
    blockTextElements: { script: true, style: true },
  })
    .querySelectorAll(Object.keys(MEDIA).join(","))
    .forEach((element) => {
      const [list, attribute] = MEDIA[element.rawTagName.toLowerCase()];
      const address = String(element.getAttribute(attribute) || "").trim();
      if (address !== "" && !/^data:/i.test(address)) {
        found[list].push(address);
      }
    });
  return found;
}

/**
 * Set a page's lists from its HTML.
 * @returns {boolean} whether either list changed
 */
function rebuildPageMedia(page, html) {
  const found = extractPageMedia(html);
  let changed = false;
  LISTS.forEach((list) => {
    const metadata =
      page.metadata && typeof page.metadata === "object" ? page.metadata : {};
    const has = metadata[list] !== undefined;
    if (
      (!has && found[list].length === 0) ||
      (has && JSON.stringify(metadata[list]) === JSON.stringify(found[list]))
    ) {
      return;
    }
    metadata[list] = found[list];
    page.metadata = metadata;
    changed = true;
  });
  return changed;
}

module.exports = { extractPageMedia, rebuildPageMedia };
