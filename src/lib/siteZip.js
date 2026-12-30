"use strict";

const siteRedirects = require("./siteRedirects.js");
const fs = require("fs-extra");
const path = require("path");
const JSZip = require("jszip");
const { boundZipBuffer, hasZipSignature } = require("./boundedZip.js");
const { stageFileBuffer } = require("./stageRemoteFile.js");
const FileContentScanner = require("./FileContentScanner.js");
const themeSettingsForm = require("./themeSettingsForm.js");

// A HAXcms site zip is what Download site gives: site.json (JSON Outline
// Schema) with pages/, files/ and maybe custom/ beside it, either at the top
// of the zip or inside one folder. Reading one gives the same result as
// importing the site from its address (convertHaxcmsToSite): items with their
// page contents, files staged under the bulk-import root, and a filename.
//
// Security (SEC-UPLOAD, SEC-DOS, SEC-PATH): the zip is inflated under
// boundedZip's limits before anything reads it; only regular entries under
// the folder that holds site.json are read; a path named by site.json is
// used only when it stays inside that folder (no "..", no absolute path, no
// scheme). Nothing is written but the staged copies, which createSite takes
// through its own checks.

// A site zip can carry custom/build/custom.es6.js: the site's own
// JavaScript, which runs for everyone who opens the site and for its editors
// on this origin. So importing a site from a zip is off unless the operator
// turns it on: config security.siteZipImport = true, or the environment
// variable HAXCMS_SITE_ZIP_IMPORT=true. haxcms-browser turns it on, because
// there HAXcms runs in the person's own tab and serves only them.
// createSite applies the same setting to a custom/ .js file named by URL in
// build.siteFiles, so the address import cannot bring in what this refuses.
function siteZipImportEnabled() {
  if (process.env.HAXCMS_SITE_ZIP_IMPORT === "true") {
    return true;
  }
  const { HAXCMS } = require("./HAXCMS.js");
  return !!(
    HAXCMS &&
    HAXCMS.config &&
    HAXCMS.config.security &&
    HAXCMS.config.security.siteZipImport === true
  );
}

// The site config a downloaded site keeps in its public _config travels with
// the zip (json-outline-schema ENTITIES.md, "Importing a site zip carries its
// site config"): the site-scope region and template records, the active
// theme's settings, the lineage and the list of plugins the site had on (ids
// only, offered to the person; nothing here turns one on). Only these files are read, each name
// checked against its storage's own pattern; they are copied into a fresh
// folder and read back through the same storage classes a site uses, so the
// result is exactly what saving that site as a Kit would carry. Nothing from
// the zip is written into a site here: createSite saves it through the
// entity layer, checked like any save.
const CONFIG_FILE =
  /^_config\/(?:entities\/(?:regions|templates)\.json|(?:regions|templates)\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.html|themes\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.json|plugins\/enabled\.json|lineage\.json)$/;

async function readSiteConfig(zip, root, siteJson, stagingRoot) {
  const names = [];
  zip.forEach((entryPath, entry) => {
    if (!entry.dir && entryPath.startsWith(root)) {
      const relative = entryPath.slice(root.length);
      if (CONFIG_FILE.test(relative)) {
        names.push(relative);
      }
    }
  });
  if (names.length === 0) {
    return { config: null, lineage: null, plugins: null };
  }
  await fs.ensureDir(stagingRoot);
  const folder = await fs.mkdtemp(path.join(stagingRoot, "site-config-"));
  try {
    for (const name of names) {
      const target = path.join(folder, ...name.split("/"));
      await fs.ensureDir(path.dirname(target));
      await fs.writeFile(
        target,
        await zip.file(root + name).async("nodebuffer"),
      );
    }
    const { collectKitConfig } = require("./kitConfig.js");
    const lineageLib = require("./lineage.js");
    const site = {
      siteDirectory: folder,
      manifest: { id: siteJson.id, metadata: siteJson.metadata, items: [] },
    };
    let config = null;
    try {
      config = collectKitConfig(site, {});
    } catch {
      config = null;
    }
    const entries = lineageLib.entriesOf(site);
    const { importedPlugins } = require("./kitPlugins.js");
    return {
      config,
      plugins: importedPlugins(site),
      lineage:
        entries.length > 0 && lineageLib.lineageProblem(entries) === null
          ? entries
          : null,
    };
  } finally {
    await fs.remove(folder);
  }
}

// What the importer accepts lives in one dependency-free file that
// generators run too (haxtheweb/issues#3426), so they and this importer
// cannot disagree: lib/shared/hax-site-check.js, served by browser.hax.cloud
// as /hax-site-check.js.
const siteCheck = require("./shared/hax-site-check.js");
const { siteRelativePath, isSiteOutline, CUSTOM_BUILD } = siteCheck;
const BOILERPLATE_CUSTOM_ES6 = "// custom comment script here";

function siteZipError(message, code) {
  const err = new Error(message);
  err.status = 400;
  err.reason = code;
  return err;
}

// the folder in the zip that holds site.json: "" at the top, "name/" one
// folder down; anything deeper is not a site zip
function siteRoot(zip) {
  const paths = [];
  zip.forEach((entryPath, entry) => {
    if (!entry.dir) {
      paths.push(entryPath);
    }
  });
  return siteCheck.siteRoot(paths);
}

const FILE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// a theme element as a machine name (ConfigStorage's MACHINE_NAME)
const THEME_ELEMENT = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const isPlainObjectValue = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// files/files.json: the site's file records, as id -> files/ path
async function readFileIndex(read) {
  const entry = read("files/files.json");
  if (!entry) {
    return new Map();
  }
  let doc;
  try {
    doc = JSON.parse(await entry.async("string"));
  } catch {
    return new Map();
  }
  return fileIndexOf(doc);
}

// the id -> files/ path map from a files/files.json document
function fileIndexOf(doc) {
  const index = new Map();
  const records =
    doc && doc.data && Array.isArray(doc.data.files) ? doc.data.files : [];
  for (const record of records) {
    if (
      isPlainObjectValue(record) &&
      typeof record.uuid === "string" &&
      FILE_ID.test(record.uuid)
    ) {
      const filePath = siteRelativePath(record.path);
      if (/^files\/./.test(filePath)) {
        index.set(record.uuid, filePath);
      }
    }
  }
  return index;
}

// the files/ paths a page uses: what it lists, what its HTML names and its
// banner image
function pageFilePaths(item, fileIndex) {
  const found = new Set();
  const add = (value) => {
    const filePath = siteRelativePath(value);
    if (/^files\/./.test(filePath) && filePath !== "files/files.json") {
      found.add(filePath);
    }
  };
  const metadata = isPlainObjectValue(item.metadata) ? item.metadata : {};
  if (Array.isArray(metadata.files)) {
    for (const file of metadata.files) {
      if (typeof file === "string") {
        if (fileIndex.has(file)) {
          found.add(fileIndex.get(file));
        }
      } else if (isPlainObjectValue(file) && typeof file.url === "string") {
        add(file.url);
      }
    }
  }
  FileContentScanner.extractFileReferences(item.contents).forEach(add);
  if (typeof metadata.image === "string") {
    add(metadata.image);
  }
  return Array.from(found);
}

// a site's own theme's settings form and its defaults beside it, as site
// paths under custom/ (where createSite writes siteFiles), or []
function themeFormPaths(siteJson) {
  const theme =
    siteJson && siteJson.metadata && isPlainObjectValue(siteJson.metadata.theme)
      ? siteJson.metadata.theme
      : null;
  // the element names config documents and, in an address import, the
  // address its saved values are read from, so it must be a machine name
  // (the rule ConfigStorage keeps): a crafted name can't steer a fetch
  if (
    !theme ||
    typeof theme.element !== "string" ||
    !THEME_ELEMENT.test(theme.element) ||
    typeof theme.path !== "string" ||
    theme.path.startsWith("@")
  ) {
    return [];
  }
  const location = themeSettingsForm.formLocation(null, theme);
  if (!location || !location.file.startsWith("custom/")) {
    return [];
  }
  return [
    location.file,
    path.posix.join(
      path.posix.dirname(location.file),
      "settings.defaults.json",
    ),
  ];
}

/**
 * Read an uploaded HAXcms site zip.
 * @param {Buffer} buffer the upload
 * @param {string} stagingRoot bulk-import staging root
 * @returns {Promise<{items: Array, files: Object, siteFiles: Object, site: Object, filename: string, config: Object|null, lineage: Array|null, plugins: string[]|null}>}
 */
async function readSiteZip(buffer, stagingRoot) {
  if (!hasZipSignature(buffer)) {
    throw siteZipError("Uploaded file is not a valid .zip file.", "NOT_A_ZIP");
  }
  let bounded;
  try {
    bounded = await boundZipBuffer(buffer, "zip");
  } catch (e) {
    throw siteZipError(
      e && e.message ? e.message : "Uploaded file is not a valid .zip file.",
      e && e.code === "ZIP_BUDGET" ? "ZIP_BUDGET" : "NOT_A_ZIP",
    );
  }
  const zip = await JSZip.loadAsync(bounded, { createFolders: false });
  const root = siteRoot(zip);
  if (root === null) {
    throw siteZipError("Invalid site.json structure", "INVALID_SITE");
  }
  let siteJson;
  try {
    siteJson = JSON.parse(await zip.file(root + "site.json").async("string"));
  } catch {
    throw siteZipError("Invalid site.json structure", "INVALID_SITE");
  }
  if (!isSiteOutline(siteJson)) {
    throw siteZipError("Invalid site.json structure", "INVALID_SITE");
  }

  const read = (relative) => {
    const safe = siteRelativePath(relative);
    if (safe === "") {
      return null;
    }
    const entry = zip.file(root + safe);
    return entry && !entry.dir ? entry : null;
  };

  const files = {};
  const siteFiles = {};
  let stagingIdx = 0;
  const fileIndex = await readFileIndex(read);
  try {
    for (let i = 0; i < siteJson.items.length; i++) {
      const item = siteJson.items[i];
      if (!item || typeof item !== "object") {
        continue;
      }
      if (item.location) {
        const page = read(item.location);
        item.contents = page ? await page.async("string") : "";
      }
      // what the page uses from files/: the files it lists (a { url }, or
      // the id of a files/files.json record, as pages saved since
      // haxtheweb/issues#3043 list them), the files/ paths its HTML names
      // and its banner image, so a page that lists nothing still brings
      // what it shows
      for (const filePath of pageFilePaths(item, fileIndex)) {
        const entry = read(filePath);
        if (!entry || files[filePath]) {
          continue;
        }
        const staged = stageFileBuffer(
          await entry.async("nodebuffer"),
          stagingRoot,
          stagingIdx++,
          filePath,
        );
        if (staged) {
          files[filePath] = staged;
        }
      }
    }
    // the site's own code (a custom theme): carried as a staged file that
    // createSite writes to custom/build/custom.es6.js
    const custom = zip.file(root + CUSTOM_BUILD);
    if (custom && !custom.dir) {
      const code = await custom.async("nodebuffer");
      const text = code.toString("utf8").trim();
      if (text !== "" && text !== BOILERPLATE_CUSTOM_ES6) {
        const staged = stageFileBuffer(
          code,
          stagingRoot,
          stagingIdx++,
          "custom.es6.js",
        );
        if (staged) {
          siteFiles[CUSTOM_BUILD] = staged;
        }
      }
    }
    // the site's own theme's settings form and its defaults (Theme
    // settings, haxtheweb/issues#3467), so the site keeps its settings and
    // the form to change them; createSite writes them through the same
    // siteFiles checks
    for (const formPath of themeFormPaths(siteJson)) {
      const entry = read(formPath);
      if (!entry) {
        continue;
      }
      const staged = stageFileBuffer(
        await entry.async("nodebuffer"),
        stagingRoot,
        stagingIdx++,
        formPath,
      );
      if (staged) {
        siteFiles[formPath] = staged;
      }
    }
  } catch (e) {
    unlinkStaged(files);
    unlinkStaged(siteFiles);
    throw e;
  }
  const redirects = zip.file(`${root}_config/settings/redirects.json`);
  let redirectsDoc = null;
  try {
    redirectsDoc = redirects
      ? JSON.parse(await redirects.async("string"))
      : null;
  } catch {
    // not JSON: the site brings no old addresses
  }
  siteRedirects.carry(siteJson.items, redirectsDoc);
  const carried = await readSiteConfig(zip, root, siteJson, stagingRoot);
  const formPath = themeFormPaths(siteJson)[0];
  if (formPath && siteFiles[formPath]) {
    // which file is the form: the new site's theme names it once written
    const element = siteJson.metadata.theme.element;
    const config = carried.config || {};
    const settings = isPlainObjectValue(config.themeSettings)
      ? config.themeSettings
      : {};
    settings[element] = Object.assign(
      {},
      isPlainObjectValue(settings[element]) ? settings[element] : {},
      { form: formPath },
    );
    config.themeSettings = settings;
    carried.config = config;
  }

  const metadata =
    siteJson.metadata && typeof siteJson.metadata === "object"
      ? siteJson.metadata
      : {};
  const siteMeta =
    metadata.site && typeof metadata.site === "object" ? metadata.site : {};
  const theme =
    metadata.theme &&
    typeof metadata.theme === "object" &&
    typeof metadata.theme.element === "string"
      ? metadata.theme.element
      : null;
  const title = typeof siteJson.title === "string" ? siteJson.title : "";
  const filename =
    typeof siteMeta.name === "string" && siteMeta.name !== ""
      ? siteMeta.name
      : title !== ""
        ? title
        : root.replace(/\/$/, "") || "imported-site";
  return {
    items: siteJson.items,
    files,
    siteFiles,
    filename,
    config: carried.config,
    lineage: carried.lineage,
    plugins: carried.plugins,
    site: {
      title,
      description:
        typeof siteJson.description === "string" ? siteJson.description : "",
      theme,
    },
  };
}

function unlinkStaged(files) {
  for (const key of Object.keys(files || {})) {
    try {
      fs.unlinkSync(files[key]);
    } catch {
      // intentionally ignored
    }
  }
}

module.exports = {
  readSiteZip,
  fileIndexOf,
  pageFilePaths,
  themeFormPaths,
  siteRelativePath,
  isSiteOutline,
  siteZipImportEnabled,
  unlinkStaged,
  CUSTOM_BUILD,
};
