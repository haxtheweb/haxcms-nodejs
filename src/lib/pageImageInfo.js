/**
 * What a theme needs to draw a page's own image (metadata.image) without
 * loading the original first: its size, and a smaller copy to show in lists
 * (haxtheweb/issues#3578). Kept beside it as
 *
 *   metadata.imageInfo = { image, width, height, small }
 *
 * - image: the metadata.image this describes. A reader uses the rest only
 *   while the two match, so an image changed by anything that doesn't write
 *   this (an older backend, a hand edit) is never drawn with another
 *   image's size.
 * - width, height: as the photo displays, EXIF orientation applied.
 * - small: a copy under files/haxcms-managed/simple-img/, at most
 *   PAGE_IMAGE_WIDTH x PAGE_IMAGE_HEIGHT. Only there when the file is.
 *
 * Every page save writes it (saveNode, details, restore, addPage), and so do
 * createSite once a Kit's or import's files are in, and rebuildPageImages.
 *
 * Invariants:
 * - Best effort: an image that can't be read or copied never fails the write
 *   that asked; the page keeps its image and has no imageInfo or no copy.
 * - Security (SEC-PATH): only a plain files/ image inside the site is read,
 *   through resolveContainedPath. Nothing is fetched from another host.
 * - A copy is a jpeg, so an image that can be see-through never gets one.
 *
 * Mirrors haxcms-php lib/PageImageInfo.php.
 */
const fs = require("fs-extra");
const { resolveContainedPath } = require("./pathConfinement.js");
const { framingPhoto } = require("./imageFraming.js");
// called through the module object so a test can make it fail
const simpleImgVariants = require("./simpleImgVariants.js");

// about two rows of a photo wall on a dense screen
const PAGE_IMAGE_WIDTH = 1600;
const PAGE_IMAGE_HEIGHT = 800;

/** the simple-img values of a page image's small copy */
function pageImageAttributes(image) {
  return {
    src: image,
    width: PAGE_IMAGE_WIDTH,
    height: PAGE_IMAGE_HEIGHT,
    fit: "inside",
    format: "jpg",
    quality: 80,
  };
}

/** where a page image's small copy lives, or null when it can't have one */
function pageImageSmall(image) {
  return simpleImgVariants.simpleImgVariantUrl(pageImageAttributes(image));
}

/**
 * Whether an image may have see-through parts, from its header: any gif, a
 * png with an alpha channel or a palette, a webp whose header says so.
 * Unreadable counts as yes.
 */
function maybeTransparent(file, ext) {
  if (ext === "jpg" || ext === "jpeg") return false;
  let fd = null;
  try {
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(32);
    if (fs.readSync(fd, head, 0, 32, 0) < 32) return true;
    if (ext === "png") {
      // color type: 0 gray and 2 RGB have no alpha channel or palette
      return head[25] !== 0 && head[25] !== 2;
    }
    if (ext === "webp") {
      const chunk = head.toString("latin1", 12, 16);
      if (chunk === "VP8 ") return false;
      if (chunk === "VP8L") return (head[24] & 0x10) !== 0;
      if (chunk === "VP8X") return (head[20] & 0x10) !== 0;
    }
    return true;
  } catch {
    return true;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** the small copy's location once it is there, or "" */
async function makeSmall(siteDirectory, image, source, file, options) {
  const location = pageImageSmall(image);
  const target = location && resolveContainedPath(siteDirectory, location);
  if (!target || maybeTransparent(file, source.ext)) return "";
  // a photo replaced under the same name gets a new copy
  if (
    fs.pathExistsSync(target) &&
    fs.statSync(file).mtimeMs > fs.statSync(target).mtimeMs
  ) {
    fs.removeSync(target);
  }
  if (!fs.pathExistsSync(target)) {
    const a = pageImageAttributes(image);
    // image is a plain files/ path (simpleImgSource), so it needs no escaping
    await simpleImgVariants.cutSimpleImgVariants(
      siteDirectory,
      `<simple-img src="${image}" width="${a.width}" height="${a.height}" fit="${a.fit}" format="${a.format}" quality="${a.quality}"></simple-img>`,
      options,
    );
  }
  // a copy that came out no lighter than the original isn't worth using
  return fs.pathExistsSync(target) &&
    fs.statSync(target).size < fs.statSync(file).size
    ? location
    : "";
}

/**
 * Write metadata.imageInfo for metadata.image, or remove it when the page
 * has no image this can describe. `options.maxSeconds` limits the copying
 * (0 records the size alone). Returns whether the metadata changed.
 */
async function describePageImage(siteDirectory, metadata, options) {
  if (!siteDirectory || !metadata || typeof metadata !== "object") return false;
  const before = JSON.stringify(metadata.imageInfo);
  let info = null;
  try {
    const image = metadata.image;
    const source = simpleImgVariants.simpleImgSource(image);
    const file =
      source && source.path === image
        ? resolveContainedPath(siteDirectory, image)
        : false;
    const size = file ? await framingPhoto(file, source.ext) : null;
    if (size) {
      info = { image, width: size.width, height: size.height };
      if (size.width > PAGE_IMAGE_WIDTH || size.height > PAGE_IMAGE_HEIGHT) {
        const small = await makeSmall(
          siteDirectory,
          image,
          source,
          file,
          options,
        );
        if (small) info.small = small;
      }
    }
  } catch {
    // never fail a write over a picture; what was measured still holds
  }
  if (info) {
    metadata.imageInfo = info;
  } else {
    delete metadata.imageInfo;
  }
  return JSON.stringify(metadata.imageInfo) !== before;
}

/**
 * describePageImage for every page in `items`, spending at most `maxSeconds`
 * on copies in all; a later save or rebuild makes the rest. Returns how many
 * pages changed.
 */
async function describePageImages(
  siteDirectory,
  items,
  maxSeconds = simpleImgVariants.SIMPLE_IMG_MAX_SECONDS,
) {
  let changed = 0;
  const deadline = Date.now() + maxSeconds * 1000;
  for (const item of Array.isArray(items) ? items : []) {
    if (item && item.metadata) {
      const left = Math.max(0, (deadline - Date.now()) / 1000);
      if (
        await describePageImage(siteDirectory, item.metadata, {
          maxSeconds: left,
        })
      ) {
        changed++;
      }
    }
  }
  return changed;
}

module.exports = {
  PAGE_IMAGE_WIDTH,
  PAGE_IMAGE_HEIGHT,
  pageImageSmall,
  maybeTransparent,
  describePageImage,
  describePageImages,
};
