/**
 * The image files a page's content asks for: ddd-hero framings
 * (imageFraming.js) and simple-img variants (simpleImgVariants.js).
 *
 * Every write of page content makes them: saveNode, createNode, addPage
 * (items import, skeletons, the CLI) and the site:rebuild walk. A page
 * written any other way would ask for files that are not there
 * (haxtheweb/issues#3439).
 *
 * Invariant: cutting is best effort. A photo that can't be cut, a cut that
 * throws, or a cut that runs out of time never fails the write that called
 * it; the element falls back to the original photo and a later write or
 * site:rebuild carries on. Files already there are kept, so calling this
 * again is cheap. Mirrors haxcms-php lib/PageImageCuts.php.
 */
const fs = require("fs-extra");
const { resolveContainedPath } = require("./pathConfinement.js");
// called through the module objects so a test can make either one fail
const imageFraming = require("./imageFraming.js");
const simpleImgVariants = require("./simpleImgVariants.js");

/**
 * Make the framing cuts and simple-img variants `html` asks for, inside
 * `siteDirectory`. Returns { framings, variants }: the locations written.
 */
async function cutPageImages(siteDirectory, html) {
  const written = { framings: [], variants: [] };
  if (!siteDirectory || typeof html !== "string" || html === "") {
    return written;
  }
  try {
    written.framings = await imageFraming.cutFramings(siteDirectory, html);
  } catch {
    // never fail a write over a cut
  }
  try {
    written.variants = await simpleImgVariants.cutSimpleImgVariants(
      siteDirectory,
      html,
    );
  } catch {
    // never fail a write over a variant
  }
  return written;
}

/**
 * Cut for every page in the site, reading each page's stored content.
 * Covers pages written before createNode cut, and photos copied into files/
 * by hand. Returns { pages, framings, variants }: how many pages were read
 * and the locations written.
 */
async function rebuildPageImages(site) {
  const result = { pages: 0, framings: [], variants: [] };
  const items =
    site && site.manifest && Array.isArray(site.manifest.items)
      ? site.manifest.items
      : [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item.location !== "string") {
      continue;
    }
    // Security (SEC-PATH): only a page file inside the site is read
    const file = resolveContainedPath(site.siteDirectory, item.location);
    if (file === false || !fs.pathExistsSync(file)) {
      continue;
    }
    let html = "";
    try {
      html = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    result.pages++;
    const written = await cutPageImages(site.siteDirectory, html);
    result.framings = result.framings.concat(written.framings);
    result.variants = result.variants.concat(written.variants);
  }
  return result;
}

module.exports = { cutPageImages, rebuildPageImages };
