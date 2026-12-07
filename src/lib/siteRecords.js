"use strict";

// The site records listSites answers with, shared with the read-only `site`
// entity adapter (haxtheweb/issues#3055): each site's site.json with its
// location, slug, page count and page-check status, without its items.

const fs = require("fs");
const path = require("path");
const pageCheckStatus = require("./pageCheckStatus.js");

function readSiteRecord(haxcms, folderName) {
  const sitesRoot = path.join(haxcms.HAXCMS_ROOT, haxcms.sitesDirectory);
  const siteFolder = path.join(sitesRoot, folderName);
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
  site.location = `${haxcms.basePath}${haxcms.sitesDirectory}/${folderName}/`;
  site.slug = `${haxcms.basePath}${haxcms.sitesDirectory}/${folderName}/`;
  site.metadata.pageCount = site.items.length;
  const pageCheck = pageCheckStatus.summarize(
    pageCheckStatus.readRecord(haxcms.configDirectory, site.id),
    site.items,
  );
  if (pageCheck) {
    if (!site.metadata.site || typeof site.metadata.site !== "object") {
      site.metadata.site = {};
    }
    site.metadata.site.status = { pageCheck: pageCheck };
  }
  delete site.items;
  return site;
}

function listSiteRecords(haxcms) {
  const sitesRoot = path.join(haxcms.HAXCMS_ROOT, haxcms.sitesDirectory);
  if (!fs.existsSync(sitesRoot)) {
    fs.mkdirSync(sitesRoot);
  }
  const records = [];
  for (const folderName of fs.readdirSync(sitesRoot)) {
    const record = readSiteRecord(haxcms, folderName);
    if (record) {
      records.push(record);
    }
  }
  return records;
}

module.exports = { readSiteRecord, listSiteRecords };
