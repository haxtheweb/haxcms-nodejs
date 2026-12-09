// Job routes and running after the answer (haxtheweb/issues#3460).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const jobs = require("../../src/lib/jobs.js");
const routes = require("../../src/systemRoutes/v1/routes/jobs.js");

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
const req = (user, params = {}) => ({ params, user });

describe("job routes", () => {
  let system;
  let savedDir;
  let savedUser;
  before(() => {
    system = fs.mkdtempSync(path.join(os.tmpdir(), "hax-jobs-routes-"));
    savedDir = HAXCMS.configDirectory;
    savedUser = HAXCMS.getRequestAuthenticatedUserName;
    HAXCMS.configDirectory = system;
    HAXCMS.getRequestAuthenticatedUserName = (r) => (r && r.user) || "";
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    jobs.registerKind("route-test", {
      steps: ["one", "two"],
      run: async (input, ctx) => {
        await ctx.step("one", { done: 1, total: 2 });
        if (input.wait) {
          await gate;
        }
        await ctx.step("two", { done: 2, total: 2 });
        return { url: "files/out.zip" };
      },
    });
    jobs.registerKind("route-fail", {
      steps: ["one"],
      run: async () => {
        throw new Error("EACCES /srv/private/thing");
      },
    });
    jobs.__release = () => release();
  });
  after(() => {
    jobs.unregisterKind("route-test");
    jobs.unregisterKind("route-fail");
    HAXCMS.configDirectory = savedDir;
    HAXCMS.getRequestAuthenticatedUserName = savedUser;
    fs.rmSync(system, { recursive: true, force: true });
  });

  const settle = async (id, user) => {
    for (let i = 0; i < 200; i++) {
      const res = mockRes();
      await routes.getJob(req(user, { jobId: id }), res);
      const job = res.body.data.job;
      if (["done", "failed", "cancelled"].indexOf(job.state) !== -1) {
        return job;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("job did not finish");
  };

  test("startJob answers at once with a working job, which then runs to done", async () => {
    const job = await jobs.startJob(HAXCMS, "route-test", {}, "ada");
    assert.equal(job.state, "working");
    assert.match(job.id, /^job-[0-9a-f]{20}$/);
    const done = await settle(job.id, "ada");
    assert.equal(done.state, "done");
    assert.deepEqual(done.result, { url: "files/out.zip" });
    assert.deepEqual(done.progress, { done: 2, total: 2 });
  });

  test("an unexpected error reaches the client as the general message", async () => {
    const job = await jobs.startJob(HAXCMS, "route-fail", {}, "ada");
    const failed = await settle(job.id, "ada");
    assert.equal(failed.state, "failed");
    assert.equal(failed.error, jobs.GENERAL_ERROR);
    assert.ok(!JSON.stringify(failed).includes("/srv/private"));
  });

  test("list is the person's own jobs; another person's job is 404", async () => {
    const job = await jobs.startJob(HAXCMS, "route-test", {}, "ada");
    await settle(job.id, "ada");
    const mine = mockRes();
    await routes.listJobs(req("ada"), mine);
    assert.ok(mine.body.data.jobs.some((j) => j.id === job.id));
    const theirs = mockRes();
    await routes.listJobs(req("grace"), theirs);
    assert.deepEqual(theirs.body.data.jobs, []);
    const peek = mockRes();
    await routes.getJob(req("grace", { jobId: job.id }), peek);
    assert.equal(peek.statusCode, 404);
    const cancel = mockRes();
    await routes.cancelJob(req("grace", { jobId: job.id }), cancel);
    assert.equal(cancel.statusCode, 404);
    const bad = mockRes();
    await routes.getJob(req("ada", { jobId: "../plugins/logging" }), bad);
    assert.equal(bad.statusCode, 404);
  });

  test("cancelling a working job stops it at its next step; a finished one is 409", async () => {
    const job = await jobs.startJob(
      HAXCMS,
      "route-test",
      { wait: true },
      "grace",
    );
    // let it reach its first step and wait there
    for (let i = 0; i < 100; i++) {
      const res = mockRes();
      await routes.getJob(req("grace", { jobId: job.id }), res);
      if (res.body.data.job.step === "one") {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    const res = mockRes();
    await routes.cancelJob(req("grace", { jobId: job.id }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.job.cancelRequested, true);
    jobs.__release();
    const stopped = await settle(job.id, "grace");
    assert.equal(stopped.state, "cancelled");
    assert.equal(stopped.step, "one");
    const again = mockRes();
    await routes.cancelJob(req("grace", { jobId: job.id }), again);
    assert.equal(again.statusCode, 409);
  });
});
