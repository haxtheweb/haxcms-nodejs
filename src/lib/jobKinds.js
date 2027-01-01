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
// - Result: { link, name, title }: link and name as in the download route's
//   direct answer, and the site's title, which is what the bell calls it.
// - The archive keeps its unguessable name and is swept like any other
//   download (lib/uploadSecurity.js); removing the job removes it too.
//
// site-export: a whole-site pdf, docx or epub into the published directory.
// - Input is { siteName, format, ancestor, baseUrl }. The export route that
//   started it already refused anonymous callers; baseUrl is the absolute
//   site address it worked out, which the PDF renderer resolves images
//   against, and is only ever http(s).
// - Steps: collect (load the site), pages (each page, with progress done of
//   total), convert (make the file), save (write it).
// - Result: { link, name, format }: link to <site>-<32 hex>.<format>, and the
//   name the browser saves it as (<site title>.<format>), the same name the
//   route's direct answer gives. Swept and removed like a download archive.

const fs = require("fs-extra");
const path = require("path");
const jobs = require("./jobs.js");

// a published file name: <site>-<32 hex>.zip (downloadSite.js), or
// .pdf/.docx/.epub (site-export)
const ARCHIVE_NAME = /^[A-Za-z0-9._-]+-[0-9a-f]{32}\.(zip|pdf|docx|epub)$/;
const EXPORT_FORMATS = ["pdf", "docx", "epub"];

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
    return {
      link: archive.link,
      name: archive.name,
      title: String(site.manifest.title || ""),
    };
  },
  cleanup(job) {
    const file = archivePathFromLink(job && job.result && job.result.link);
    if (file) {
      fs.remove(file).catch(() => {});
    }
  },
});

jobs.registerKind("site-export", {
  steps: ["collect", "pages", "convert", "save"],
  async run(input, ctx) {
    const { HAXCMS } = require("./HAXCMS.js");
    const crypto = require("crypto");
    const exportsRoute = require("../siteRoutes/v1/exports.js");
    const pluginSystem = require("./plugins/pluginSystem.js");
    await ctx.step("collect");
    const format = String((input && input.format) || "");
    if (EXPORT_FORMATS.indexOf(format) === -1) {
      throw new jobs.JobError(`Unsupported export format "${format}"`);
    }
    const siteName = String((input && input.siteName) || "");
    const site = siteName ? await HAXCMS.loadSite(siteName) : null;
    if (!site || !site.manifest) {
      throw new jobs.JobError("This site could not be found.");
    }
    // only an http(s) address ever reaches the PDF renderer
    let pdfBase = "";
    try {
      const url = new URL(String((input && input.baseUrl) || ""));
      if (url.protocol === "http:" || url.protocol === "https:") {
        pdfBase = url.href;
      }
    } catch {
      pdfBase = "";
    }
    await ctx.step("pages", { done: 0, total: null });
    let buffer;
    try {
      buffer = await exportsRoute.buildSiteExportBinary(site, format, {
        ancestor: String((input && input.ancestor) || ""),
        pdfBase,
        onPage: async (done, total) => {
          await ctx.step("pages", { done, total });
          if (done === total) {
            await ctx.step("convert");
          }
        },
      });
    } catch (e) {
      if (e && e.name === "JobStopped") {
        throw e;
      }
      // a refusal the route would have sent (no Chrome for PDF, a bad page)
      // is the person's message; anything else is logged and answered with
      // the fixed message haxcms-php uses
      if (e && e.status && typeof e.message === "string" && e.message) {
        throw new jobs.JobError(e.message);
      }
      console.error("site export job failed:", e && e.message ? e.message : e);
      throw new jobs.JobError("Export conversion failed");
    }
    if (!buffer || buffer.length < 1) {
      throw new jobs.JobError("The export came back empty.");
    }
    await ctx.step("save");
    const dir = path.join(HAXCMS.HAXCMS_ROOT, HAXCMS.publishedDirectory);
    await fs.ensureDir(dir);
    // Security: an unguessable name, like a download archive's
    const file = `${site.name}-${crypto.randomBytes(16).toString("hex")}.${format}`;
    await fs.writeFile(path.join(dir, file), buffer);
    await pluginSystem.event(
      site,
      "site.after.export",
      pluginSystem.siteSummary(site),
      {
        user: pluginSystem.userRecord(ctx.owner || ""),
        extra: { format },
      },
    );
    return {
      link: HAXCMS.basePath + HAXCMS.publishedDirectory + "/" + file,
      name: `${exportsRoute.getSiteExportFileBaseName(site)}.${format}`,
      format,
    };
  },
  cleanup(job) {
    const file = archivePathFromLink(job && job.result && job.result.link);
    if (file) {
      fs.remove(file).catch(() => {});
    }
  },
});

module.exports = { archivePathFromLink };
