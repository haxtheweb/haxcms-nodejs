// theme/ left the site boilerplate (haxtheweb/issues#3337) and is not a
// createSite siteFiles target; only the custom build carries over.
const SITE_FILES_TO_IMPORT = ["custom/build/custom.es6.js"];

// a JSON document at a URL, or null (not there, not JSON, over the cap)
const MAX_JSON_BYTES = 2 * 1024 * 1024;
async function fetchJson(url) {
  try {
    const response = await safeFetch(url);
    if (!response.ok) {
      return null;
    }
    const text = await response.text();
    return text.length > MAX_JSON_BYTES ? null : JSON.parse(text);
  } catch {
    return null;
  }
}
const fetchJsonOk = (doc) =>
  doc !== null && typeof doc === "object" && !Array.isArray(doc);

const BOILERPLATE_CUSTOM_ES6 = "// custom comment script here";
const siteRedirects = require("../../../../lib/siteRedirects.js");
const { safeFetch } = require("../../../../lib/safeFetch.js");
// files are staged locally so createSite can ingest them as file entities
const {
  getBulkImportStagingRoot,
  stageRemoteFile,
} = require("../../../../lib/stageRemoteFile.js");
// Security (SEC-ROUTE): client-safe exception text (no paths / stack internals)
const {
  clientSafeErrorDetail,
} = require("../../../../lib/clientErrorMessage.js");
const fs = require("fs-extra");
const {
  readSiteZip,
  siteZipImportEnabled,
  fileIndexOf,
  pageFilePaths,
  themeFormPaths,
  unlinkStaged,
} = require("../../../../lib/siteZip.js");
const siteCheck = require("../../../../lib/shared/hax-site-check.js");

// what an address import may bring in all: a site zip's limits (an object
// so tests can lower them)
const importLimits = {
  bytes: siteCheck.LIMITS.maxInflatedBytes,
  entries: siteCheck.LIMITS.maxZipEntries,
};
function importBudget() {
  let bytes = 0;
  let entries = 0;
  return {
    // count one more entry of this many bytes; false once over a limit
    take(size) {
      bytes += size;
      entries += 1;
      return bytes <= importLimits.bytes && entries <= importLimits.entries;
    },
  };
}
function stagedSize(stagedPath) {
  try {
    return fs.statSync(stagedPath).size;
  } catch {
    return 0;
  }
}
function importTooLarge(res) {
  // REQUEST_TOO_LARGE in the API message catalog
  return res.status(400).json({
    status: 400,
    data: {
      error: "File too large or too many files",
      items: [],
      filename: null,
    },
  });
}
const {
  getConversionUploadMaxBytes,
} = require("../../../../lib/uploadSecurity.js");
const { HAXCMS } = require("../../../../lib/HAXCMS.js");

/**
 * POST /system/api/v1/site/import/:platform
 * Convert a remote HAXcms site into a JSON Outline Schema items array.
 *
 * Expects a JSON body with { repoUrl: string }.
 * Returns { status: 200, data: { items: [...], filename: string, files: {}, siteFiles: {} } }.
 */
async function convertHaxcmsToSite(req, res) {
  let body = {};
  if (
    req &&
    req.body &&
    typeof req.body === "object" &&
    !Array.isArray(req.body)
  ) {
    body = req.body;
  }

  // an uploaded site zip (what Download site gives) instead of an address
  if (req && Array.isArray(req.files) && req.files.length > 0) {
    return convertHaxcmsZipToSite(req.files[0], res);
  }

  if (!body || !body.repoUrl) {
    return res.status(400).json({
      status: 400,
      data: {
        error: "missing `repoUrl` param",
        items: [],
        filename: null,
      },
    });
  }

  // a repoUrl that is not text is no address (haxcms-php answers it the same)
  if (typeof body.repoUrl !== "string") {
    return res.status(400).json({
      status: 400,
      data: {
        error: "Invalid repoUrl",
        items: [],
        filename: null,
      },
    });
  }
  let url = body.repoUrl.replace("/site.json", "");
  if (url.endsWith("/")) {
    url = url.slice(0, -1);
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return res.status(400).json({
      status: 400,
      data: {
        error: "Invalid repoUrl",
        items: [],
        filename: null,
      },
    });
  }

  if (!parsedUrl.pathname || !parsedUrl.host) {
    return res.status(400).json({
      status: 400,
      data: {
        error: "Invalid repoUrl",
        items: [],
        filename: null,
      },
    });
  }

  parsedUrl.host = parsedUrl.host.replace("iam.", "oer.");
  const base =
    `${parsedUrl.protocol}//${parsedUrl.host}${parsedUrl.pathname}`.replace(
      /\/+$/,
      "",
    );

  let site;
  try {
    const response = await safeFetch(`${base}/site.json`);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    site = await response.json();
  } catch (e) {
    return res.status(400).json({
      status: 400,
      data: {
        error: `Unable to fetch site.json: ${clientSafeErrorDetail(e)}`,
        items: [],
        filename: null,
      },
    });
  }

  if (!site || !Array.isArray(site.items)) {
    return res.status(400).json({
      status: 400,
      data: {
        error: "Invalid site.json structure",
        items: [],
        filename: null,
      },
    });
  }

  const downloads = {};
  const siteFiles = {};
  const stagingRoot = getBulkImportStagingRoot();
  let stagingIdx = 0;
  // the site's file records, so a page that lists files by id (as pages
  // saved since haxtheweb/issues#3043 do) brings them too
  const fileIndex = fileIndexOf(await fetchJson(`${base}/files/files.json`));
  // Security (SEC-DOS): an address import brings no more than a site zip
  // may hold: the same total bytes (pages and files together) and the same
  // number of entries, so a site.json can't make this server download
  // without end. Over either limit the import stops, removes what it staged
  // and answers an error, as an oversized zip does.
  const budget = importBudget();

  for (let i = 0; i < site.items.length; i++) {
    const item = site.items[i];
    if (!item || typeof item !== "object") {
      continue;
    }
    if (item.location) {
      try {
        const response = await safeFetch(`${base}/${item.location}`);
        item.contents = response.ok ? await response.text() : "";
      } catch {
        item.contents = "";
      }
      if (!budget.take(Buffer.byteLength(item.contents, "utf8"))) {
        unlinkStaged(downloads);
        return importTooLarge(res);
      }
    }
    // the same files a site zip brings: what the page lists, the files/
    // paths its HTML names and its banner image
    for (const filePath of pageFilePaths(item, fileIndex)) {
      if (downloads[filePath]) {
        continue;
      }
      const stagedPath = await stageRemoteFile(
        `${base}/${filePath}`,
        stagingRoot,
        stagingIdx++,
        filePath,
      );
      if (stagedPath) {
        downloads[filePath] = stagedPath;
        if (!budget.take(stagedSize(stagedPath))) {
          unlinkStaged(downloads);
          return importTooLarge(res);
        }
      }
    }
  }

  for (let i = 0; i < SITE_FILES_TO_IMPORT.length; i++) {
    const filePath = SITE_FILES_TO_IMPORT[i];
    try {
      const resp = await safeFetch(`${base}/${filePath}`);
      if (resp.ok) {
        const text = await resp.text();
        if (text && text.trim() !== "") {
          if (
            filePath === "custom/build/custom.es6.js" &&
            text.trim() === BOILERPLATE_CUSTOM_ES6
          ) {
            continue;
          }
          siteFiles[filePath] = `${base}/${filePath}`;
        }
      }
    } catch {
      // intentionally ignored
    }
  }

  // the site's own theme's settings form and its defaults, and the values the
  // site published for it, so the new site keeps its settings (as a site zip
  // does); createSite fetches the form through its siteFiles checks
  let config = null;
  const formPaths = themeFormPaths(site);
  for (const formPath of formPaths) {
    if (fetchJsonOk(await fetchJson(`${base}/${formPath}`))) {
      siteFiles[formPath] = `${base}/${formPath}`;
    }
  }
  if (formPaths.length > 0 && siteFiles[formPaths[0]]) {
    const element = site.metadata.theme.element;
    const doc = { form: formPaths[0] };
    const published = await fetchJson(`${base}/_config/themes/${element}.json`);
    if (
      published &&
      typeof published.values === "object" &&
      published.values !== null &&
      !Array.isArray(published.values)
    ) {
      doc.values = published.values;
    }
    config = { themeSettings: { [element]: doc } };
  }

  // old addresses the site published redirects for (haxtheweb/issues#3580); a
  // live HAXcms server doesn't serve the file, so there are none from there
  siteRedirects.carry(
    site.items,
    await fetchJson(`${base}/_config/settings/redirects.json`),
  );

  const metadata =
    site.metadata && typeof site.metadata === "object" ? site.metadata : {};
  const filename =
    metadata.site && metadata.site.name
      ? metadata.site.name
      : parsedUrl.pathname.split("/").pop();

  return res.json({
    status: 200,
    data: {
      items: site.items,
      filename: filename,
      files: downloads,
      siteFiles: siteFiles,
      config: config,
      site: {
        title: typeof site.title === "string" ? site.title : "",
        description:
          typeof site.description === "string" ? site.description : "",
        theme:
          metadata.theme &&
          typeof metadata.theme === "object" &&
          typeof metadata.theme.element === "string"
            ? metadata.theme.element
            : null,
      },
    },
  });
}

/**
 * The same import from an uploaded HAXcms site zip (multipart, one file).
 * Returns the URL import's shape plus `site` ({ title, description, theme })
 * so a caller can keep the site's look. The site's custom build
 * (custom/build/custom.es6.js) comes back in siteFiles as a staged file,
 * which createSite writes only while site zip import is on. The site config
 * kept in the zip's _config (config: regions, templates, the active theme's
 * settings, shaped like a Kit's build.config), its lineage and the plugins it
 * had on (plugins: ids) come back too, null when the zip has none, for the
 * caller to pass to createSite; plugins only as far as the person agrees.
 */
async function convertHaxcmsZipToSite(file, res) {
  // off unless the operator turns it on (see siteZipImportEnabled)
  if (!siteZipImportEnabled()) {
    return res.status(403).json({
      status: 403,
      data: {
        error: "site-zip-import is disabled",
        reason: "DISABLED",
        items: [],
        filename: null,
      },
    });
  }
  // Security (SEC-DOS): the conversion upload cap, not the general one; the
  // zip is read into memory
  const maxBytes = getConversionUploadMaxBytes(HAXCMS.config);
  if (typeof file.size === "number" && file.size > maxBytes) {
    return res.status(400).json({
      status: 400,
      data: {
        error: `File exceeds the maximum upload size of ${Math.round(maxBytes / (1024 * 1024))} MB`,
        reason: "ZIP_BUDGET",
        items: [],
        filename: null,
      },
    });
  }
  let buffer;
  try {
    buffer = fs.readFileSync(file.path);
  } catch (e) {
    return res.status(400).json({
      status: 400,
      data: {
        error: `Unable to read uploaded file: ${clientSafeErrorDetail(e)}`,
        items: [],
        filename: null,
      },
    });
  }
  try {
    const read = await readSiteZip(buffer, getBulkImportStagingRoot());
    return res.json({
      status: 200,
      data: {
        items: read.items,
        filename: read.filename,
        files: read.files,
        siteFiles: read.siteFiles,
        site: read.site,
        config: read.config,
        lineage: read.lineage,
        plugins: read.plugins,
      },
    });
  } catch (e) {
    return res.status(400).json({
      status: 400,
      data: {
        error: clientSafeErrorDetail(e),
        reason: e && typeof e.reason === "string" ? e.reason : "INVALID_SITE",
        items: [],
        filename: null,
      },
    });
  }
}

module.exports = { convertHaxcmsToSite, importLimits };
