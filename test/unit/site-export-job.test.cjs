"use strict";

// Site export (pdf, docx, epub) as a job (haxtheweb/issues#3460, step 3).
//
// Runs the REAL export route and the REAL site-export job kind:
//   - without ?job=true the answer is the file, as before;
//   - with ?job=true the answer is a site-export job at once, which reports
//     each page (done of total), then convert and save, and ends done with
//     { link, name, format }; the file at link is the same bytes the route
//     sends;
//   - epub runs the real epub-gen-memory, pdf and docx converters are
//     stubbed (no Chrome);
//   - a converter failure fails the job with the route's message;
//   - only the person who started it can read it;
//   - removing the job removes its file.
//
// Parity: haxcms-php tests/Unit/SiteExportJobTest.php.

const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const JSZip = require("jszip");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-export-job-"));
process.env.HAXCMS_ROOT = testRoot + "/";

const convertUtils = require("../../src/lib/convertUtils.js");
let pdfFixture = Buffer.from("pdf-bytes");
convertUtils.convertHtmlToDocxBuffer = async () => Buffer.from("docx-bytes");
convertUtils.htmlToPdfBuffer = async () => {
  if (pdfFixture instanceof Error) {
    throw pdfFixture;
  }
  return pdfFixture;
};

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const { siteExport } = require("../../src/siteRoutes/v1/exports.js");
const jobs = require("../../src/lib/jobs.js");
// keep each kind's spec as jobKinds.js registers it, to run one with a
// recording ctx and to call its cleanup
const kindSpecs = {};
const realRegisterKind = jobs.registerKind;
jobs.registerKind = (kind, spec) => {
  kindSpecs[kind] = spec;
  return realRegisterKind(kind, spec);
};
const { archivePathFromLink } = require("../../src/lib/jobKinds.js");
jobs.registerKind = realRegisterKind;
const jobRoutes = require("../../src/systemRoutes/v1/routes/jobs.js");
const { sweepPublishedArchives } = require("../../src/lib/uploadSecurity.js");

function stubRes() {
  return {
    statusCode: 200,
    body: null,
    sent: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      return this;
    },
    send(value) {
      this.sent = value;
      return this;
    },
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    setHeader(name, value) {
      this.headers[name] = value;
      return this;
    },
  };
}

function exportReq(format, user, query = {}) {
  return {
    headers: { host: "cms.example.com" },
    query,
    params: { format },
    body: {},
    user,
    haxcmsSiteApiAuth: {
      authenticated: true,
      securityLevel: "authenticated-site",
      userName: user,
      siteName: "demo",
    },
  };
}

const items = [
  {
    id: "item-1",
    title: "First Page",
    slug: "first-page",
    parent: null,
    indent: 0,
    order: 0,
    location: "pages/item-1/index.html",
    metadata: { published: true },
  },
  {
    id: "item-2",
    title: "Second Page",
    slug: "second-page",
    parent: "item-1",
    indent: 1,
    order: 1,
    location: "pages/item-2/index.html",
    metadata: {},
  },
  {
    id: "item-3",
    title: "Third Page",
    slug: "third-page",
    parent: null,
    indent: 0,
    order: 2,
    location: "pages/item-3/index.html",
    metadata: {},
  },
];

function fakeSite() {
  return {
    siteDirectory: path.join(testRoot, "_sites", "demo"),
    name: "demo",
    manifest: {
      title: "Demo Site",
      description: "A demo site",
      metadata: {
        site: { name: "demo", updated: 1700000000, lang: "en" },
        author: { name: "Test Author" },
      },
      items,
      findBranch() {
        return items;
      },
    },
    loadNode(id) {
      return items.find((i) => i.id === id) || null;
    },
    async getPageContent(page) {
      return `<p>${page.title} content</p>`;
    },
  };
}

async function settle(id, user) {
  for (let i = 0; i < 1000; i++) {
    const res = stubRes();
    await jobRoutes.getJob({ params: { jobId: id }, user }, res);
    const body = res.body || res.sent;
    assert.equal(res.statusCode, 200, JSON.stringify(body));
    const job = body.data.job;
    if (["done", "failed", "cancelled"].indexOf(job.state) !== -1) {
      return job;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("job did not finish");
}

async function startExport(format, user = "ada") {
  const res = stubRes();
  await siteExport(exportReq(format, user, { job: "true" }), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return res.body.data.job;
}

describe("site export as a job", () => {
  let saved;
  before(() => {
    saved = {
      configDirectory: HAXCMS.configDirectory,
      user: HAXCMS.getRequestAuthenticatedUserName,
      loadSite: HAXCMS.loadSite,
    };
    HAXCMS.configDirectory = path.join(testRoot, "_config");
    fs.ensureDirSync(HAXCMS.configDirectory);
    HAXCMS.getRequestAuthenticatedUserName = (r) => (r && r.user) || "";
    HAXCMS.loadSite = async (name) => (name === "demo" ? fakeSite() : null);
  });
  after(() => {
    HAXCMS.configDirectory = saved.configDirectory;
    HAXCMS.getRequestAuthenticatedUserName = saved.user;
    HAXCMS.loadSite = saved.loadSite;
    fs.removeSync(testRoot);
  });

  test("without job, the answer is the file, as before", async () => {
    const res = stubRes();
    await siteExport(exportReq("pdf", "ada"), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Content-Type"], "application/pdf");
    assert.equal(res.sent.toString(), "pdf-bytes");
  });

  test("a pdf job reports its pages and ends with the file", async () => {
    const started = await startExport("pdf");
    assert.equal(started.kind, "site-export");
    assert.match(started.id, /^job-[0-9a-f]{20}$/);
    assert.deepEqual(started.steps, ["collect", "pages", "convert", "save"]);
    assert.equal(started.input, undefined, "the client never sees the input");
    const done = await settle(started.id, "ada");
    assert.equal(done.state, "done", JSON.stringify(done));
    assert.equal(done.step, "save");
    assert.equal(done.result.format, "pdf");
    assert.equal(done.result.name, "demo.pdf");
    assert.match(done.result.link, /^.*_published\/demo-[0-9a-f]{32}\.pdf$/);
    const file = archivePathFromLink(done.result.link);
    assert.equal(fs.readFileSync(file).toString(), "pdf-bytes");
  });

  test("progress counts every page before convert", async () => {
    const steps = [];
    const ctx = {
      owner: "ada",
      async step(name, progress) {
        steps.push(
          progress ? `${name} ${progress.done}/${progress.total}` : name,
        );
      },
    };
    const result = await kindSpecs["site-export"].run(
      { siteName: "demo", format: "docx", baseUrl: "https://cms.example.com/" },
      ctx,
    );
    assert.equal(result.name, "demo.docx");
    assert.deepEqual(steps, [
      "collect",
      "pages 0/null",
      "pages 1/3",
      "pages 2/3",
      "pages 3/3",
      "convert",
      "save",
    ]);
    kindSpecs["site-export"].cleanup({ result });
  });

  test("an epub job makes a real epub", async () => {
    const started = await startExport("epub");
    const done = await settle(started.id, "ada");
    assert.equal(done.state, "done", JSON.stringify(done));
    const zip = await JSZip.loadAsync(
      fs.readFileSync(archivePathFromLink(done.result.link)),
    );
    assert.ok(zip.file("mimetype"), "an epub container");
  });

  test("a converter failure fails the job with the route's message", async () => {
    pdfFixture = new Error("Chrome is not available");
    pdfFixture.status = 503;
    try {
      const started = await startExport("pdf");
      const failed = await settle(started.id, "ada");
      assert.equal(failed.state, "failed");
      assert.equal(failed.error, "Chrome is not available");
    } finally {
      pdfFixture = Buffer.from("pdf-bytes");
    }
  });

  test("only the person who started it can read it", async () => {
    const started = await startExport("pdf");
    await settle(started.id, "ada");
    const other = stubRes();
    await jobRoutes.getJob(
      { params: { jobId: started.id }, user: "bob" },
      other,
    );
    assert.equal(other.statusCode, 404);
  });

  test("anonymous callers still get 401, job or not", async () => {
    const req = exportReq("pdf", "", { job: "true" });
    req.haxcmsSiteApiAuth = {
      authenticated: false,
      securityLevel: "public",
      userName: "",
      siteName: "demo",
    };
    const res = stubRes();
    await siteExport(req, res);
    assert.equal(res.statusCode, 401);
  });

  test("an unknown format or a site that is gone fails for people", async () => {
    const store = jobs.jobsFor(HAXCMS);
    const a = (
      await store.start(
        "site-export",
        { siteName: "demo", format: "rtf" },
        "ada",
      )
    ).job;
    jobs.runLater(store, [a.id]);
    // with the code and params every language's text is found by
    const unknown = await settle(a.id, "ada");
    assert.equal(unknown.error, 'Unsupported export format "rtf"');
    assert.equal(unknown.errorCode, "EXPORT_FORMAT_UNSUPPORTED");
    assert.deepEqual(unknown.errorParams, { format: "rtf" });
    const b = (
      await store.start(
        "site-export",
        { siteName: "gone", format: "pdf" },
        "ada",
      )
    ).job;
    jobs.runLater(store, [b.id]);
    assert.equal(
      (await settle(b.id, "ada")).error,
      "This site could not be found.",
    );
  });

  test("the file is swept like a download, and removing the job removes it", async () => {
    const started = await startExport("pdf");
    const done = await settle(started.id, "ada");
    const file = archivePathFromLink(done.result.link);
    assert.ok(fs.existsSync(file));
    const removed = sweepPublishedArchives(path.dirname(file), {
      now: Date.now() + 16 * 60 * 1000,
    });
    assert.ok(removed.indexOf(file) !== -1, "swept after 15 minutes");
    const again = await settle((await startExport("pdf")).id, "ada");
    const second = archivePathFromLink(again.result.link);
    kindSpecs["site-export"].cleanup({ result: again.result });
    for (let i = 0; i < 100 && fs.existsSync(second); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(!fs.existsSync(second), "cleanup removes the file");
  });
});
