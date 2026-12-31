const { HAXCMS } = require("../../../lib/HAXCMS.js");
const scheduler = require("../../../lib/scheduler.js");
const { isHaxiamDeployment } = require("../../../lib/magicLinks.js");
const { isEnabledFlagValue } = require("../../../lib/staticRequestGuards.js");
const { isPlainBody, passAsUnknownRoute } = require("./reauthentication.js");

// The scheduled jobs (haxtheweb/issues#3581), for whoever runs this HAXcms:
//   GET  configuration/schedules            every job, when it ran and is due
//   POST configuration/schedules/run { job } run that one now
// The access and user tokens are checked before these run, as for the other
// configuration routes. Not on HAXiam, where jobs belong to the instance, nor
// where the server is embedded in a browser, which runs none.

/** What plugins and their jobs are called in: the first Accept-Language. */
function languageOf(req) {
  const header = req.headers && req.headers["accept-language"];
  return typeof header === "string" ? header.split(/[,;]/)[0].trim() : "en";
}

const isEmbedded = () => isEnabledFlagValue(process.env.HAXCMS_EMBEDDED);

function fail(res, status, message) {
  return res.status(status).json({ status, data: { message } });
}

function onlyHere(fn) {
  return async function (req, res, next) {
    if (isHaxiamDeployment(HAXCMS) || isEmbedded()) {
      return passAsUnknownRoute(res, next);
    }
    try {
      return await fn(req, res);
    } catch {
      return fail(res, 500, "Scheduled jobs could not be read");
    }
  };
}

const getSchedules = onlyHere(async function (req, res) {
  return res.json({
    status: 200,
    data: await scheduler.describe(HAXCMS, languageOf(req)),
  });
});

const runSchedule = onlyHere(async function (req, res) {
  const job = isPlainBody(req.body) ? req.body.job : undefined;
  if (typeof job !== "string" || job === "") {
    return fail(res, 404, "Scheduled job not found");
  }
  const result = await scheduler.runDue(HAXCMS, { only: job });
  if (result.busy) {
    return fail(
      res,
      409,
      "Another scheduled job is running. Try again in a minute",
    );
  }
  if (result.unknown) {
    return fail(res, 404, "Scheduled job not found");
  }
  if (result.left > 0) {
    return fail(res, 409, "This site is busy saving another change; try again");
  }
  let outcome = "skipped";
  if (result.ran.length) {
    outcome = "ran";
  } else if (result.failed.length) {
    outcome = "failed";
  }
  return res.json({
    status: 200,
    data: {
      ...(await scheduler.describe(HAXCMS, languageOf(req))),
      outcome,
    },
  });
});

module.exports = { getSchedules, runSchedule };
