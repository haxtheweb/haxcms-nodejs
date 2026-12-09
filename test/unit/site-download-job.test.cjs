"use strict";

// Site download as a job (haxtheweb/issues#3460, step 2).
//
// Runs the REAL download route on a REAL site in a temp HAXCMS_ROOT:
//   - without `job` the answer is the archive ({ link, name }), as before;
//   - with `"job": true` the answer is a site-download job at once, which runs
//     after the answer to `done` with the same { link, name } as its result,
//     the zip holding the site;
//   - only the person who started it can read it (another person gets 404);
//   - a job for a site that is gone fails with a message for people;
//   - removing the job removes its archive.
//
// Parity: haxcms-php tests/Unit/SiteDownloadJobTest.php.

const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const JSZip = require("jszip");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-download-job-"));
// HAXCMS reads HAXCMS_ROOT at require time; trailing slash is required
process.env.HAXCMS_ROOT = testRoot + "/";

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const lifecycle = require("../../src/systemRoutes/v1/lifecycle.js");
const jobRoutes = require("../../src/systemRoutes/v1/routes/jobs.js");
const jobs = require("../../src/lib/jobs.js");
const { archivePathFromLink } = require("../../src/lib/jobKinds.js");

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
  };
}

function downloadRequest(siteName, user, extra = {}) {
  return {
    params: { siteName },
    body: Object.assign({ site: { name: siteName } }, extra),
    headers: {},
    query: {},
    user,
  };
}

async function settle(id, user) {
  for (let i = 0; i < 500; i++) {
    const res = mockRes();
    await jobRoutes.getJob({ params: { jobId: id }, user }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const job = res.body.data.job;
    if (["done", "failed", "cancelled"].indexOf(job.state) !== -1) {
      return job;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("job did not finish");
}

async function zipNames(link) {
  const file = archivePathFromLink(link);
  assert.ok(file && fs.existsSync(file), "the archive exists: " + link);
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  return Object.keys(zip.files);
}

describe("site download as a job", () => {
  let savedConfig;
  let savedUser;
  before(async () => {
    savedConfig = HAXCMS.configDirectory;
    savedUser = HAXCMS.getRequestAuthenticatedUserName;
    HAXCMS.configDirectory = path.join(testRoot, "_config");
    fs.ensureDirSync(HAXCMS.configDirectory);
    HAXCMS.getRequestAuthenticatedUserName = (r) => (r && r.user) || "";
    assert.ok(await HAXCMS.createSite("jobsite"), "site is created");
  });
  after(() => {
    HAXCMS.configDirectory = savedConfig;
    HAXCMS.getRequestAuthenticatedUserName = savedUser;
    fs.removeSync(testRoot);
  });

  test("without job, the answer is the archive, as before", async () => {
    const res = mockRes();
    await lifecycle.downloadSite(downloadRequest("jobsite", "ada"), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.name, "jobsite.zip");
    assert.equal(res.body.data.job, undefined);
    assert.ok((await zipNames(res.body.data.link)).indexOf("site.json") !== -1);
  });

  test("with job, the answer is a job that runs to done with the archive", async () => {
    const res = mockRes();
    await lifecycle.downloadSite(
      downloadRequest("jobsite", "ada", { job: true }),
      res,
    );
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const started = res.body.data.job;
    assert.equal(started.kind, "site-download");
    assert.match(started.id, /^job-[0-9a-f]{20}$/);
    assert.deepEqual(started.steps, ["collect", "zip"]);
    assert.equal(
      res.body.data.link,
      undefined,
      "no archive in the start answer",
    );
    assert.equal(started.input, undefined, "the client never sees the input");

    const done = await settle(started.id, "ada");
    assert.equal(done.state, "done", JSON.stringify(done));
    assert.equal(done.step, "zip");
    assert.equal(done.result.name, "jobsite.zip");
    assert.ok((await zipNames(done.result.link)).indexOf("site.json") !== -1);

    // another person's job is answered as one that does not exist
    const other = mockRes();
    await jobRoutes.getJob(
      { params: { jobId: started.id }, user: "bob" },
      other,
    );
    assert.equal(other.statusCode, 404);
  });

  test("a job for a site that is gone fails with a message for people", async () => {
    const { job } = await jobs
      .jobsFor(HAXCMS)
      .start("site-download", { siteName: "no-such-site" }, "ada");
    jobs.runLater(jobs.jobsFor(HAXCMS), [job.id]);
    const failed = await settle(job.id, "ada");
    assert.equal(failed.state, "failed");
    assert.equal(failed.error, "This site could not be found.");
  });

  test("the retention sweep removes a finished download job and its archive", async () => {
    const res = mockRes();
    await lifecycle.downloadSite(
      downloadRequest("jobsite", "ada", { job: true }),
      res,
    );
    const done = await settle(res.body.data.job.id, "ada");
    const file = archivePathFromLink(done.result.link);
    assert.ok(fs.existsSync(file));
    // the same jobs folder, read 25 hours later: the sweep runs on list
    const later = jobs.createJobs({
      systemDirectory: HAXCMS.configDirectory,
      now: () => Date.now() + 25 * 60 * 60 * 1000,
    });
    const { jobs: left } = await later.list("ada");
    assert.equal(
      left.some((j) => j.id === done.id),
      false,
      "the job record is gone",
    );
    for (let i = 0; i < 100 && fs.existsSync(file); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(fs.existsSync(file), false, "the archive is gone with it");
  });

  test("only a published archive name is ever turned into a path", () => {
    assert.equal(archivePathFromLink("../../etc/passwd"), null);
    assert.equal(archivePathFromLink("_published/site.json"), null);
    assert.equal(archivePathFromLink(""), null);
    assert.ok(
      archivePathFromLink(
        "_published/jobsite-0123456789abcdef0123456789abcdef.zip",
      ),
    );
  });
});
