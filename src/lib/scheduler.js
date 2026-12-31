"use strict";

// The scheduler (haxtheweb/issues#3581): runs the jobs plugins declare in
// `schedules` (haxcms-plugins spec/06, Scheduled jobs) and the ones core
// registers, when they are due. Mirrored in haxcms-php
// lib/HAXCMSScheduler.php.
//
// Started by a timer while the server runs, or by system cron through
// src/runSchedules.js. Whoever runs this HAXcms can see the jobs and run one
// (systemRoutes/v1/routes/schedules.js); nothing a visitor sends can.
//
// What is kept, in <systemConfig>/schedules/ (never in a site folder, so a
// clone, an export or a published copy does not carry it):
// - due.json   { at }: when there is next something to do. The only file a
//   check reads. Without it the plan is made again.
// - state.json { plannedAt, jobs }: for each job when it is next due, when it
//   last ran and how that went.
// - changed    there when the plan has to be made again.
// - run.lock   held by the one run there is at a time.
//
// Invariants:
// - one run at a time for each HAXcms. A run that finds another one leaves,
//   and a lock left by a crash is taken over (siteWriteLock.js);
// - a job that missed its time, however often, runs once and then waits for
//   its next time. One seen for the first time waits for its next time too;
// - a job that fails does not stop the others. It is tried again after 5
//   minutes, then 15, 45 and so on up to a day, until it works;
// - a run writes down that it is starting a job before it does, so one that
//   takes the whole process down counts as failed and is not tried at once;
// - no job starts after the run's time is up; what is left waits for the
//   next run;
// - a job in a site holds that site's write lock, so it never collides with
//   someone saving. A site that is busy is tried again at the next run;
// - which jobs exist is read at least once an hour, and right after changed()
//   was called: a plugin was turned on or off, or core has something to do. A
//   call while a run is going is not lost;
// - a job of core's that has nothing to do is not there (`when`), so it never
//   wakes an install up.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { clientSafeErrorDetail } = require("./clientErrorMessage.js");
const { nextCron } = require("./cron.js");
const siteWriteLock = require("./siteWriteLock.js");

const MINUTE_MS = 60000;
const PLAN_MS = 60 * MINUTE_MS;
const RUN_MS = 45000;
const JOB_MS = 60000;
const RETRY_MS = 5 * MINUTE_MS;
const RETRY_MAX_MS = 24 * 60 * MINUTE_MS;
const LATE_MS = 60 * MINUTE_MS;
const SITE_WAIT_MS = 5000;
const ERROR_MAX = 300;

// jobs core runs itself: id -> { cron, run, title, when }
const coreJobs = new Map();
// jobs that went over their time and have not ended yet
const stillRunning = new Set();
let running = false;

/**
 * Register a job of core's own. It runs beside the plugins' jobs, for the
 * whole HAXcms.
 * @param {string} id
 * @param {string} cron five-field cron expression
 * @param {function(object): Promise<void>} run gets the HAXCMS object
 * @param {object} [more]
 * @param {string} [more.title] what it does, in English
 * @param {function(object): boolean} [more.when] whether there is anything
 *   for it to do; without it the job is always there
 */
function registerJob(id, cron, run, more = {}) {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id) || nextCron(cron, 0) === null) {
    throw new Error("a core job needs an id and a cron expression");
  }
  coreJobs.set(id, { cron, run, title: more.title || "", when: more.when });
}

const folderOf = (haxcms) => path.join(haxcms.configDirectory, "schedules");

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temp, file);
}

const isWanted = (haxcms, job) => !!job && (!job.when || job.when(haxcms));

/** Whether there may be something to run: one small file is read. */
function isDue(haxcms, now = Date.now()) {
  if (fs.existsSync(path.join(folderOf(haxcms), "changed"))) {
    return true;
  }
  const due = readJson(path.join(folderOf(haxcms), "due.json"));
  return !due || !Number.isFinite(due.at) || due.at <= now;
}

/** Read again which jobs there are at the next check: a plugin was turned on or off, or core has something to do. */
function changed(configDirectory) {
  try {
    fs.writeFileSync(path.join(configDirectory, "schedules", "changed"), "", {
      mode: 0o600,
    });
  } catch {
    // nothing was planned yet
  }
}

/** The settings in config.json, "scheduler": { "automatic": false } leaves everything to cron. */
function isAutomatic(haxcms) {
  const config = haxcms.config || {};
  if (config.scheduler && typeof config.scheduler.automatic === "boolean") {
    return config.scheduler.automatic;
  }
  // a HAXiam has one space for each person; its instance runs them from cron
  return !config.iam;
}

// the sites here: { key, name }. A single site is its own HAXcms
function sitesOf(haxcms) {
  if (haxcms.operatingContext === "single") {
    return [{ key: "site", name: "", directory: process.cwd() }];
  }
  const root = path.join(haxcms.HAXCMS_ROOT, haxcms.sitesDirectory);
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const iam = !!(haxcms.config && haxcms.config.iam);
  return entries
    .filter(
      (e) =>
        !e.name.startsWith(".") &&
        // on HAXiam a link is someone else's site, which runs in their space
        (e.isDirectory() || (e.isSymbolicLink() && !iam)),
    )
    .map((e) => ({
      key: `site/${e.name}`,
      name: e.name,
      directory: path.join(root, e.name),
    }));
}

// every job there is now: { key: { scope, site, plugin, job, cron, timeout } }
function jobsOf(haxcms) {
  const pluginSystem = require("./plugins/pluginSystem.js");
  const out = {};
  for (const [id, job] of coreJobs) {
    if (!isWanted(haxcms, job)) {
      continue;
    }
    out[`core:${id}`] = { scope: "core", job: id, cron: job.cron };
  }
  const add = (prefix, site, schedules) => {
    for (const s of schedules) {
      out[`${prefix}:${s.plugin}:${s.id}`] = {
        scope: site ? "site" : "system",
        ...(site ? { site: site.name, siteTitle: site.title } : {}),
        plugin: s.plugin,
        dir: s.dir,
        job: s.id,
        cron: s.cron,
        ...(s.timeout ? { timeout: s.timeout } : {}),
      };
    }
  };
  const schedules = pluginSystem.scheduleReader();
  add("system", null, schedules(null));
  for (const site of sitesOf(haxcms)) {
    const manifest = readJson(path.join(site.directory, "site.json"));
    if (manifest && manifest.id != null) {
      add(
        site.key,
        { ...site, title: String(manifest.title || site.name) },
        schedules({ siteDirectory: site.directory, id: String(manifest.id) }),
      );
    }
  }
  return out;
}

function retryAfter(fails) {
  return Math.min(RETRY_MS * 3 ** (Math.min(fails, 10) - 1), RETRY_MAX_MS);
}

function failed(job, now, error) {
  job.fails = (job.fails || 0) + 1;
  job.ok = false;
  job.error = String(error || "failed").slice(0, ERROR_MAX);
  job.next = now + retryAfter(job.fails);
}

// bring the kept jobs in line with the ones there are
function plan(haxcms, state, now) {
  const jobs = {};
  for (const [key, found] of Object.entries(jobsOf(haxcms))) {
    const kept = state.jobs[key];
    const same = kept && kept.cron === found.cron;
    const next =
      same && Number.isFinite(kept.next)
        ? kept.next
        : nextCron(found.cron, now);
    if (next === null) {
      continue;
    }
    const known = {};
    for (const field of ["last", "ok", "ms", "error", "fails", "started"]) {
      if (kept && kept[field] !== undefined) {
        known[field] = kept[field];
      }
    }
    jobs[key] = { ...found, ...known, next };
  }
  state.jobs = jobs;
  state.plannedAt = now;
}

async function loadSite(haxcms, job) {
  const site = await haxcms.loadSite(job.site || "site");
  if (!site || !site.manifest) {
    throw new Error("the site could not be opened");
  }
  return site;
}

// run one job. Resolves to { ran, busy, error }
async function runJob(haxcms, key, job) {
  if (job.scope === "core") {
    const found = coreJobs.get(job.job);
    if (!isWanted(haxcms, found)) {
      return { ran: false };
    }
    await found.run(haxcms);
    return { ran: true };
  }
  const pluginSystem = require("./plugins/pluginSystem.js");
  const run = async (site) => {
    const answer = await pluginSystem.runSchedule(
      site,
      job.plugin,
      job.job,
      job.last,
    );
    if (!answer || answer.status === 404 || answer.status === 409) {
      // turned off, or waiting for something it needs
      return { ran: false };
    }
    return {
      ran: answer.body.ran === true,
      error: answer.body.ok === false ? answer.body.error : undefined,
    };
  };
  if (job.scope !== "site") {
    return run(null);
  }
  // the key a site API write holds (app.js)
  return siteWriteLock.withSiteWriteLock(
    job.site || "__site__",
    async () => run(await loadSite(haxcms, job)),
    SITE_WAIT_MS,
  );
}

function withTimeout(key, work, ms) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ late: ms }), ms);
  });
  stillRunning.add(key);
  const done = work.finally(() => stillRunning.delete(key));
  done.catch(() => {});
  return Promise.race([done, late]).finally(() => clearTimeout(timer));
}

/**
 * Run what is due. Never throws.
 * @param {object} haxcms the HAXCMS object
 * @param {object} [opts]
 * @param {function(): number} [opts.clock] what time it is (tests)
 * @param {number} [opts.budget] ms after which no more jobs are started
 * @param {boolean} [opts.plan] read again which jobs there are
 * @param {string} [opts.only] run this job and no other, due or not
 * @returns {Promise<{ran: string[], failed: string[], left: number, busy: boolean, unknown?: boolean}>}
 *   busy: another run was going, or the state could not be kept
 *   unknown: there is no job `only`
 */
async function runDue(haxcms, opts = {}) {
  const clock = opts.clock || Date.now;
  const budget = opts.budget === undefined ? RUN_MS : opts.budget;
  const result = { ran: [], failed: [], left: 0, busy: true };
  if (running) {
    return result;
  }
  running = true;
  const folder = folderOf(haxcms);
  try {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    await siteWriteLock.fileTransaction(
      path.join(folder, "run.lock"),
      async () => {
        result.busy = false;
        await runLocked(haxcms, folder, clock, budget, opts, result);
      },
      { timeoutMs: 0 },
    );
  } catch (e) {
    if (!(e instanceof siteWriteLock.SiteLockedError)) {
      console.error("HAXCMS scheduler:", e.message);
    }
  } finally {
    running = false;
  }
  return result;
}

async function runLocked(haxcms, folder, clock, budget, opts, result) {
  const files = {
    due: path.join(folder, "due.json"),
    state: path.join(folder, "state.json"),
  };
  const started = clock();
  const state = readJson(files.state) || {};
  if (!state.jobs || typeof state.jobs !== "object") {
    state.jobs = {};
  }
  const marker = path.join(folder, "changed");
  const fresh =
    !opts.plan &&
    !fs.existsSync(marker) &&
    readJson(files.due) &&
    started - state.plannedAt < PLAN_MS;
  // a run that dies is not started again within the minute
  writeJson(files.due, { at: started + MINUTE_MS });
  for (const job of Object.values(state.jobs)) {
    if (job.started !== undefined) {
      job.last = job.started;
      delete job.started;
      failed(job, started, "stopped before it finished");
    }
  }
  if (!fresh) {
    // before the jobs are read, so a change that comes meanwhile is seen next time
    fs.rmSync(marker, { force: true });
    plan(haxcms, state, started);
  }
  const waiting = Object.keys(state.jobs)
    .filter((key) =>
      opts.only === undefined
        ? state.jobs[key].next <= started
        : key === opts.only,
    )
    .sort((a, b) => state.jobs[a].next - state.jobs[b].next);
  if (opts.only !== undefined && !waiting.length) {
    result.unknown = true;
  }
  const again = new Set();
  while (waiting.length && clock() - started < budget) {
    const key = waiting.shift();
    const job = state.jobs[key];
    const begun = clock();
    if (stillRunning.has(key)) {
      failed(job, begun, "the run before it has not ended");
      result.failed.push(key);
      continue;
    }
    job.started = begun;
    writeJson(files.state, state);
    let answer;
    try {
      answer = await withTimeout(
        key,
        runJob(haxcms, key, job),
        job.timeout || JOB_MS,
      );
    } catch (e) {
      answer = { ran: true, error: e.message };
    }
    delete job.started;
    const ended = clock();
    if (answer.busy) {
      again.add(key);
    } else if (answer.late || answer.error !== undefined) {
      job.last = begun;
      job.ms = ended - begun;
      failed(
        job,
        ended,
        answer.late ? `took over ${answer.late} ms` : answer.error,
      );
      result.failed.push(key);
    } else {
      if (answer.ran) {
        job.last = begun;
        job.ms = ended - begun;
        job.ok = true;
        delete job.error;
        delete job.fails;
        result.ran.push(key);
      }
      job.next = nextCron(job.cron, ended);
      if (job.scope === "core" && !isWanted(haxcms, coreJobs.get(job.job))) {
        delete state.jobs[key];
      }
    }
    writeJson(files.state, state);
    if (answer.late) {
      // it may still hold the site; leave the rest for the next run
      break;
    }
  }
  result.left = waiting.length + again.size;
  writeJson(files.state, state);
  // at most one run a minute, and a new plan within the hour
  const next = Object.values(state.jobs).map((job) => job.next);
  const soonest = Math.min(state.plannedAt + PLAN_MS, ...next);
  writeJson(files.due, { at: Math.max(soonest, started + MINUTE_MS) });
}

/**
 * What is known about every job, for whoever runs this HAXcms.
 * @returns {{jobs: object[], behind: boolean}} behind: something is over an hour late
 */
function status(haxcms, now = Date.now()) {
  const state = readJson(path.join(folderOf(haxcms), "state.json")) || {};
  const jobs = Object.entries(state.jobs || {}).map(([key, job]) => ({
    key,
    ...job,
  }));
  return { jobs, behind: jobs.some((job) => now - job.next > LATE_MS) };
}

/**
 * The crontab line that runs the jobs here, or "" where there is no cron.
 * Security (SEC-ROUTE): no answer names the server's folders, so whoever adds
 * the line puts theirs in.
 */
function cronLine() {
  return process.platform === "win32" || process.versions.electron
    ? ""
    : "*/5 * * * * cd /path/to/haxcms && node node_modules/@haxtheweb/haxcms-nodejs/dist/runSchedules.js";
}

/**
 * The jobs as the Scheduled jobs screen shows them. A plan that is out of
 * date is made again first; no job is run.
 * @param {string} [lang] what plugins and their jobs are called in
 */
async function describe(haxcms, lang = "en", now = Date.now()) {
  const kept = readJson(path.join(folderOf(haxcms), "state.json"));
  if (
    fs.existsSync(path.join(folderOf(haxcms), "changed")) ||
    !readJson(path.join(folderOf(haxcms), "due.json")) ||
    !kept ||
    !(now - kept.plannedAt < PLAN_MS)
  ) {
    await runDue(haxcms, { clock: () => now, budget: 0 });
  }
  const pluginSystem = require("./plugins/pluginSystem.js");
  const titles = new Map();
  const titlesAt = (dir) => {
    if (!titles.has(dir)) {
      titles.set(dir, pluginSystem.scheduleTitles(dir, lang));
    }
    return titles.get(dir);
  };
  const { jobs, behind } = status(haxcms, now);
  return {
    // what starts them: this server's timer, or only cron
    start: isAutomatic(haxcms) ? "timer" : "cron",
    behind,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    cronLine: cronLine(),
    jobs: jobs.map((job) => {
      const said = job.dir ? titlesAt(job.dir) : { title: "", jobs: {} };
      return {
        key: job.key,
        scope: job.scope,
        site: job.site || "",
        siteTitle: job.siteTitle || "",
        plugin: job.plugin || "",
        pluginTitle: said.title || job.plugin || "",
        job: job.job,
        title:
          said.jobs[job.job] ||
          (job.scope === "core" && coreJobs.get(job.job)?.title) ||
          job.job,
        cron: job.cron,
        next: job.next,
        last: job.last === undefined ? null : job.last,
        ok: job.ok === undefined ? null : job.ok,
        ms: job.ms === undefined ? null : job.ms,
        error: job.error ? clientSafeErrorDetail(job.error) : "",
        fails: job.fails || 0,
      };
    }),
  };
}

/** Check every minute while the server runs. Returns a function that stops it. */
function start(haxcms) {
  if (!isAutomatic(haxcms)) {
    return () => {};
  }
  const timer = setInterval(() => {
    if (isDue(haxcms)) {
      runDue(haxcms);
    }
  }, MINUTE_MS);
  if (typeof timer.unref === "function") {
    // never what keeps the process going
    timer.unref();
  }
  return () => clearInterval(timer);
}

module.exports = {
  registerJob,
  isDue,
  isAutomatic,
  changed,
  runDue,
  status,
  describe,
  start,
  coreJobs,
};

// mail from plugins that did not go out (mail.js), as long as there is any
registerJob(
  "mail",
  "*/5 * * * *",
  (haxcms) => require("./mail.js").sendQueued(haxcms),
  {
    title: "Send email that is waiting",
    when: (haxcms) => require("./mail.js").hasQueued(haxcms),
  },
);
