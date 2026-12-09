"use strict";

// The kinds of long-running job this backend runs (haxtheweb/issues#3460).
// Every module that can run a job (the routes that start one, and the job
// routes, which run queued jobs a finished one made room for) requires this
// file, so a kind is always registered before a job of that kind runs.
// Mirrored in haxcms-php system/backend/php/lib/HAXCMSJobKinds.php.
//
// site-download: zip a site into the published directory.
// - Input is { siteName } only. Who may download the site was checked by the
//   route that started the job; the job runs as the person who started it.
// - Steps: collect (load the site), zip (build the archive).
// - Result: { link, name }, the same as the download route's direct answer.
// - The archive keeps its unguessable name and is swept like any other
//   download (lib/uploadSecurity.js); removing the job removes it too.

const fs = require("fs-extra");
const path = require("path");
const jobs = require("./jobs.js");

// a published archive name: <site>-<32 hex>.zip (downloadSite.js)
const ARCHIVE_NAME = /^[A-Za-z0-9._-]+-[0-9a-f]{32}\.zip$/;

function archivePathFromLink(link) {
  const { HAXCMS } = require("./HAXCMS.js");
  const name = path.basename(String(link || ""));
  if (!ARCHIVE_NAME.test(name)) {
    return null;
  }
  return path.join(HAXCMS.HAXCMS_ROOT, HAXCMS.publishedDirectory, name);
}

jobs.registerKind("site-download", {
  steps: ["collect", "zip"],
  async run(input, ctx) {
    const { HAXCMS } = require("./HAXCMS.js");
    const downloadSite = require("../systemRoutes/v1/routes/downloadSite.js");
    const pluginSystem = require("./plugins/pluginSystem.js");
    await ctx.step("collect");
    const siteName = String((input && input.siteName) || "");
    const site = siteName ? await HAXCMS.loadSite(siteName) : null;
    if (!site || !site.manifest) {
      throw new jobs.JobError("This site could not be found.");
    }
    await ctx.step("zip");
    const archive = await downloadSite.buildSiteArchive(site);
    await pluginSystem.event(
      site,
      "site.after.export",
      pluginSystem.siteSummary(site),
      {
        user: pluginSystem.userRecord(ctx.owner || ""),
        extra: { format: "zip" },
      },
    );
    return { link: archive.link, name: archive.name };
  },
  cleanup(job) {
    const file = archivePathFromLink(job && job.result && job.result.link);
    if (file) {
      fs.remove(file).catch(() => {});
    }
  },
});

module.exports = { archivePathFromLink };
