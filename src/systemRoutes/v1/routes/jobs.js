const { HAXCMS } = require("../../../lib/HAXCMS.js");
const jobsModule = require("../../../lib/jobs.js");

/**
 * Long-running jobs (haxtheweb/issues#3460):
 * GET  v1/jobs                 the signed-in person's jobs, newest first
 * GET  v1/jobs/:jobId          one job (a stalled or late job is failed here)
 * POST v1/jobs/:jobId/cancel   cancel a queued or working job
 *
 * Starting a job is not a route of its own: the route that does the work
 * calls jobs.startJob(). Contract:
 * https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#jobs-the-job-entity
 *
 * Invariant: a person only ever sees their own jobs; another person's job
 * is answered exactly like a job that does not exist (404), so the answer
 * never says whether it exists.
 * Mirrors haxcms-php lib/systemRoutes/v1/jobs.php.
 */
function ownerOf(req) {
  const name =
    typeof HAXCMS.getRequestAuthenticatedUserName === "function"
      ? HAXCMS.getRequestAuthenticatedUserName(req)
      : "";
  return typeof name === "string" && name
    ? name
    : HAXCMS.getActiveUserName() || "";
}

function refuse(res, e) {
  if (e && e instanceof jobsModule.JobsError) {
    return res.status(e.status).json({
      status: e.status,
      data: {
        message:
          e.code === "not-found"
            ? "Job not found"
            : e.code === "job-finished"
              ? "This job has already finished"
              : e.message,
      },
    });
  }
  throw e;
}

async function listJobs(req, res) {
  const jobs = jobsModule.jobsFor(HAXCMS);
  const { jobs: items, next } = await jobs.list(ownerOf(req));
  jobsModule.runLater(jobs, next);
  res.send({ status: 200, data: { jobs: items } });
}

async function getJob(req, res) {
  const jobs = jobsModule.jobsFor(HAXCMS);
  try {
    const { job, next } = await jobs.get(
      String(req.params.jobId || ""),
      ownerOf(req),
    );
    jobsModule.runLater(jobs, next);
    res.send({ status: 200, data: { job } });
  } catch (e) {
    return refuse(res, e);
  }
}

async function cancelJob(req, res) {
  const jobs = jobsModule.jobsFor(HAXCMS);
  try {
    const { job } = await jobs.cancel(
      String(req.params.jobId || ""),
      ownerOf(req),
    );
    res.send({ status: 200, data: { job } });
  } catch (e) {
    return refuse(res, e);
  }
}

module.exports = { listJobs, getJob, cancelJob };
