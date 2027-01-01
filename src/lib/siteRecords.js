"use strict";

// The site records listSites answers with, shared with the read-only `site`
// entity adapter (haxtheweb/issues#3055): each site's site.json with its
// location, slug, page count and status (page check; the site it was
// remixed from), without its items.

const fs = require("fs");
const path = require("path");
const pageCheckStatus = require("./pageCheckStatus.js");
const lineage = require("./lineage.js");
const { singleSiteFolder } = require("./singleSite.js");

// the site it was remixed from (haxtheweb/issues#2743), for the Workbench's
// site card: the last lineage entry's title, source, author and license.
// Only a site with attribution on is read, so other sites cost nothing.
function remixedFrom(site, siteFolder) {
  const manifest = site;
  const record = { siteDirectory: siteFolder, manifest };
  if (!lineage.attributionOn(record)) {
    return null;
  }
  const entries = lineage.entriesOf(record);
  if (entries.length === 0) {
    return null;
  }
  const last = entries[entries.length - 1];
  return {
    title: String(last.title || ""),
    source: String(last.source || ""),
    author: last.author && last.author.name ? String(last.author.name) : "",
    license: last.license && last.license.id ? String(last.license.id) : "",
  };
}

function readSiteRecord(haxcms, folderName) {
  const sitesRoot = path.join(haxcms.HAXCMS_ROOT, haxcms.sitesDirectory);
  return readRecordIn(
    haxcms,
    folderName,
    path.join(sitesRoot, folderName),
    `${haxcms.basePath}${haxcms.sitesDirectory}/${folderName}/`,
  );
}

function readRecordIn(haxcms, folderName, siteFolder, address) {
  let stat;
  try {
    stat = fs.statSync(siteFolder);
  } catch {
    return null;
  }
  if (!stat.isDirectory() || folderName === ".git") {
    return null;
  }
  let site;
  try {
    site = JSON.parse(
      fs.readFileSync(path.join(siteFolder, "site.json"), "utf8"),
    );
  } catch {
    return null;
  }
  // listSites has always skipped a site.json it could not read this far
  if (
    !site ||
    typeof site !== "object" ||
    !site.metadata ||
    !Array.isArray(site.items)
  ) {
    return null;
  }
  site.location = address;
  site.slug = address;
  site.metadata.pageCount = site.items.length;
  const pageCheck = pageCheckStatus.summarize(
    pageCheckStatus.readRecord(haxcms.configDirectory, site.id),
    site.items,
  );
  const status = {};
  if (pageCheck) {
    status.pageCheck = pageCheck;
  }
  const remix = remixedFrom(site, siteFolder);
  if (remix) {
    status.remixedFrom = remix;
  }
  if (Object.keys(status).length > 0) {
    if (!site.metadata.site || typeof site.metadata.site !== "object") {
      site.metadata.site = {};
    }
    site.metadata.site.status = status;
  }
  delete site.items;
  return site;
}

function listSiteRecords(haxcms) {
  // a server of one site: that site, where this server is
  const oneSite = singleSiteFolder(haxcms);
  if (oneSite !== "") {
    const only = readRecordIn(
      haxcms,
      path.basename(oneSite),
      oneSite,
      haxcms.basePath,
    );
    return only ? [only] : [];
  }
  const sitesRoot = path.join(haxcms.HAXCMS_ROOT, haxcms.sitesDirectory);
  if (!fs.existsSync(sitesRoot)) {
    fs.mkdirSync(sitesRoot);
  }
  const records = [];
  for (const folderName of fs.readdirSync(sitesRoot)) {
    // hidden folders are not sites: one can be a site on its way in or out
    // (moveFolder.js)
    if (folderName.startsWith(".")) {
      continue;
    }
    const record = readSiteRecord(haxcms, folderName);
    if (record) {
      records.push(record);
    }
  }
  return records;
}

module.exports = { readSiteRecord, listSiteRecords, remixedFrom };
