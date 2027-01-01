"use strict";

// Long-running jobs (haxtheweb/issues#3460). The job entity, its states and
// its routes are specified in
// https://github.com/haxtheweb/json-outline-schema/blob/master/ENTITIES.md#jobs-the-job-entity
// with cases in test/conformance/entities/jobs.json.
// Mirrored in haxcms-php system/backend/php/lib/HAXCMSJobs.php.
//
// Invariants:
// - a job is one config document at system scope (jobs/<id>.json), private
//   to the person who started it: every read checks the owner, and another
//   person's job is answered exactly like a job that does not exist;
// - a job id is "job-" and 20 hex characters from random bytes; anything
//   else is never looked up, so an id can never be a path;
// - every change to a job, and every decision that reads more than one job
//   (the per-owner limit, which queued job goes next), runs inside the
//   system write lock, so two requests never both take the last slot;
// - a finished job (done, failed, cancelled) never changes again;
// - what a runner throws reaches the client only when it is a JobError,
//   a message written for people; anything else is logged and the client
//   gets a general message, so no path or stack trace leaves the server;
// - nothing here runs a job by itself: the route that starts work, and the
//   routes that read jobs, hand the ids this module returns to runLater().

const crypto = require("crypto");
const EntityRegistry = require("./EntityRegistry.js");
const ConfigStorage = require("./ConfigStorage.js");
const { systemTransaction } = require("./siteWriteLock.js");
const { matchApiMessage } = require("./apiMessageCodes.js");

const LIMITS = Object.freeze({
  workingPerOwner: 2,
  stallSeconds: 300,
  defaultTimeLimitSeconds: 1800,
  retainSeconds: 86400,
});
const GENERAL_ERROR = "The job stopped because of an error.";
// the error codes a job fails with when nothing the runner said applies
const STALLED = "stalled";
const TIME_LIMIT = "time-limit";
const ID = /^job-[0-9a-f]{20}$/;
const FINISHED = ["done", "failed", "cancelled"];
// HTTP status for each refusal
const STATUS = {
  "not-found": 404,
  "job-finished": 409,
  "unknown-kind": 400,
  "owner-required": 401,
  "unknown-step": 400,
};

/** A refusal with a code (unknown-kind, not-found, job-finished...). */
class JobsError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "JobsError";
    this.code = code;
    this.status = STATUS[code] || 400;
  }
}

/** Thrown by a runner to fail its job with a message meant for people. */
class JobError extends Error {
  constructor(message) {
    super(String(message || GENERAL_ERROR));
    this.name = "JobError";
  }
}

// thrown by ctx.step when the job was cancelled or ran out of time; the
// record is already finished, so run() leaves it as it is
class JobStopped extends Error {
  constructor() {
    super("job stopped");
    this.name = "JobStopped";
  }
}

const kinds = new Map();

/**
 * Register a kind of job.
 * @param {string} kind machine name
 * @param {object} spec { steps: [names], timeLimitSeconds?, run(input, ctx) => result, cleanup?(job) }
 *   ctx.step(name, { done, total }?) reports a step (await it); ctx.owner is
 *   who started the job.
 */
function registerKind(kind, spec = {}) {
  if (
    !ConfigStorage.MACHINE_NAME.test(String(kind)) ||
    String(kind).length > 64
  ) {
    throw new Error(`"${kind}" is not a job kind machine name`);
  }
  if (!spec || typeof spec.run !== "function") {
    throw new Error(`job kind "${kind}" needs a run function`);
  }
  const steps = Array.isArray(spec.steps) ? spec.steps.map(String) : [];
  const limit = Number.isInteger(spec.timeLimitSeconds)
    ? Math.min(Math.max(spec.timeLimitSeconds, 1), 86400)
    : LIMITS.defaultTimeLimitSeconds;
  kinds.set(String(kind), {
    steps,
    timeLimitSeconds: limit,
    run: spec.run,
    cleanup: typeof spec.cleanup === "function" ? spec.cleanup : null,
  });
}

function unregisterKind(kind) {
  kinds.delete(String(kind));
}

const iso = (ms) => new Date(ms).toISOString();
const ms = (value) => (value ? Date.parse(value) : NaN);
const isFinished = (record) => FINISHED.indexOf(record.state) !== -1;

/** What a job's error is in every language: the shared code of its message. */
function errorCodeOf(error) {
  const found = typeof error === "string" ? matchApiMessage(error) : null;
  return found ? { errorCode: found.code, errorParams: found.params } : {};
}

/** The job as a client sees it: no owner, input or heartbeat. */
function view(id, record) {
  return {
    id,
    kind: record.kind,
    state: record.state,
    steps: Array.isArray(record.steps) ? record.steps : [],
    step: record.step == null ? null : record.step,
    progress: record.progress == null ? null : record.progress,
    result: record.result == null ? null : record.result,
    error: record.error == null ? null : record.error,
    ...errorCodeOf(record.error),
    cancelRequested: record.cancelRequested === true,
    createdAt: record.createdAt,
    startedAt: record.startedAt == null ? null : record.startedAt,
    finishedAt: record.finishedAt == null ? null : record.finishedAt,
  };
}

/**
 * The jobs in one system config folder.
 * @param {object} options { systemDirectory, now?: () => ms, log?: (message) => void }
 */
function createJobs(options = {}) {
  const systemDirectory = options.systemDirectory;
  const now =
    typeof options.now === "function" ? options.now : () => Date.now();
  const log =
    typeof options.log === "function"
      ? options.log
      : (message) => console.warn(message);
  const storage = new ConfigStorage(new EntityRegistry().getDefinition("job"), {
    systemDirectory,
  });
  const locked = (work) => systemTransaction(work, { systemDirectory });

  const read = (id) => (ID.test(String(id)) ? storage.read(id) : null);
  const store = (id, record) => storage.store(id, record);

  function finish(record, state, fields = {}) {
    return Object.assign({}, record, fields, {
      state,
      finishedAt: iso(now()),
    });
  }

  // a working job whose process went away, or ran past its limit, is
  // failed; returns the record as it should now be stored
  function settled(record) {
    if (!record || record.state !== "working") {
      return record;
    }
    const at = now();
    const last = ms(record.heartbeatAt || record.startedAt);
    if (at - last > LIMITS.stallSeconds * 1000) {
      return finish(record, "failed", { error: STALLED });
    }
    const limit = record.timeLimitSeconds || LIMITS.defaultTimeLimitSeconds;
    if (at - ms(record.startedAt) > limit * 1000) {
      return finish(record, "failed", { error: TIME_LIMIT });
    }
    return record;
  }

  // every job id with a document
  const ids = () => storage.storedKeys().filter((id) => ID.test(id));

  // inside the lock: settle every working job of this owner, then move the
  // oldest queued jobs into free slots; returns the ids moved to working
  function promote(owner) {
    const mine = [];
    for (const id of ids()) {
      let record = read(id);
      if (!record || record.owner !== owner) {
        continue;
      }
      const next = settled(record);
      if (next !== record) {
        store(id, next);
        record = next;
      }
      mine.push({ id, record });
    }
    let working = mine.filter((j) => j.record.state === "working").length;
    const queued = mine
      .filter((j) => j.record.state === "queued")
      .sort(
        (a, b) =>
          ms(a.record.createdAt) - ms(b.record.createdAt) ||
          (a.id < b.id ? -1 : 1),
      );
    const started = [];
    for (const job of queued) {
      if (working >= LIMITS.workingPerOwner) {
        break;
      }
      const at = iso(now());
      store(
        job.id,
        Object.assign({}, job.record, {
          state: "working",
          startedAt: at,
        }),
      );
      started.push(job.id);
      working++;
    }
    return started;
  }

  // inside the lock: remove jobs finished more than retainSeconds ago
  async function sweep() {
    const at = now();
    for (const id of ids()) {
      const record = read(id);
      if (
        record &&
        isFinished(record) &&
        at - ms(record.finishedAt) > LIMITS.retainSeconds * 1000
      ) {
        const kind = kinds.get(record.kind);
        if (kind && kind.cleanup) {
          try {
            kind.cleanup(view(id, record));
          } catch (e) {
            log(`jobs: cleanup of ${id} failed: ${e && e.message}`);
          }
        }
        await storage.remove(id);
      }
    }
  }

  function owned(id, owner) {
    const record = read(id);
    if (!record || !owner || record.owner !== owner) {
      throw new JobsError("not-found", "No such job");
    }
    return record;
  }

  const api = {
    /**
     * Start a job: working when the owner has a free slot, otherwise queued.
     * Nothing runs yet; pass the job's id to runLater() when it is working.
     * @returns {{ job, next: [] }}
     */
    async start(kindName, input, owner) {
      const kind = kinds.get(String(kindName));
      if (!kind) {
        throw new JobsError("unknown-kind", `"${kindName}" is not a job kind`);
      }
      if (typeof owner !== "string" || !owner) {
        throw new JobsError("owner-required", "A job needs a signed-in owner");
      }
      return locked(async () => {
        await sweep();
        const id = `job-${crypto.randomBytes(10).toString("hex")}`;
        const at = iso(now());
        store(id, {
          kind: String(kindName),
          owner,
          state: "queued",
          steps: kind.steps,
          step: null,
          progress: null,
          input:
            input && typeof input === "object" && !Array.isArray(input)
              ? input
              : {},
          result: null,
          error: null,
          cancelRequested: false,
          timeLimitSeconds: kind.timeLimitSeconds,
          createdAt: at,
          startedAt: null,
          heartbeatAt: null,
          finishedAt: null,
        });
        const next = promote(owner);
        return { job: view(id, read(id)), next };
      });
    },

    /**
     * Report a step of a working job (what ctx.step does). Throws JobStopped
     * when the job was cancelled or is past its time limit, and unknown-step
     * for a step its kind does not declare.
     */
    async step(id, name, progress = null) {
      let stopped = false;
      await locked(() => {
        const record = read(id);
        if (!record || record.state !== "working") {
          stopped = true;
          return;
        }
        if (record.cancelRequested === true) {
          store(id, finish(record, "cancelled"));
          stopped = true;
          return;
        }
        const limit = record.timeLimitSeconds || LIMITS.defaultTimeLimitSeconds;
        if (now() - ms(record.startedAt) > limit * 1000) {
          store(id, finish(record, "failed", { error: TIME_LIMIT }));
          stopped = true;
          return;
        }
        if ((record.steps || []).indexOf(String(name)) === -1) {
          throw new JobsError(
            "unknown-step",
            `"${name}" is not a step of this job`,
          );
        }
        let shaped = null;
        if (progress && typeof progress === "object") {
          const done =
            Number.isInteger(progress.done) && progress.done >= 0
              ? progress.done
              : 0;
          const total =
            Number.isInteger(progress.total) && progress.total >= 1
              ? progress.total
              : null;
          shaped = { done, total };
        }
        store(
          id,
          Object.assign({}, record, {
            step: String(name),
            progress: shaped,
            heartbeatAt: iso(now()),
          }),
        );
      });
      if (stopped) {
        throw new JobStopped();
      }
    },

    /**
     * Run a working job's runner to the end in this process.
     * @returns {{ job, next: [] }} the finished job and the ids of queued
     *   jobs that took the freed slot (hand them to runLater)
     */
    async run(id) {
      const record = read(id);
      if (!record || record.state !== "working") {
        return { job: record ? view(id, record) : null, next: [] };
      }
      const kind = kinds.get(record.kind);
      let outcome;
      try {
        if (!kind) {
          throw new Error(`job kind "${record.kind}" is not registered`);
        }
        const ctx = {
          id,
          input: record.input || {},
          // who started the job: what it does, it does as them
          owner: record.owner || "",
          step: (name, progress) => api.step(id, name, progress),
        };
        const result = await kind.run(record.input || {}, ctx);
        outcome = {
          state: "done",
          result:
            result && typeof result === "object" && !Array.isArray(result)
              ? result
              : {},
        };
      } catch (e) {
        if (e instanceof JobStopped) {
          outcome = null;
        } else if (e instanceof JobError) {
          outcome = { state: "failed", error: e.message.slice(0, 500) };
        } else {
          log(
            `jobs: ${id} (${record.kind}) failed: ${e && e.stack ? e.stack : e}`,
          );
          outcome = { state: "failed", error: GENERAL_ERROR };
        }
      }
      return locked(() => {
        let current = read(id);
        if (current && !isFinished(current) && outcome) {
          const fields =
            outcome.state === "done"
              ? { result: outcome.result, error: null }
              : { result: null, error: outcome.error };
          current = finish(current, outcome.state, fields);
          store(id, current);
        }
        const next = promote(record.owner);
        return { job: current ? view(id, current) : null, next };
      });
    },

    /** One of the owner's jobs, settled. @returns {{ job, next: [] }} */
    async get(id, owner) {
      owned(id, owner);
      return locked(() => {
        const record = owned(id, owner);
        const next = settled(record);
        let started = [];
        if (next !== record) {
          store(id, next);
          started = promote(owner);
        }
        return { job: view(id, next), next: started };
      });
    },

    /** The owner's jobs, newest first, settled. @returns {{ jobs, next: [] }} */
    async list(owner) {
      if (typeof owner !== "string" || !owner) {
        return { jobs: [], next: [] };
      }
      return locked(async () => {
        await sweep();
        const next = promote(owner);
        const jobs = ids()
          .map((id) => ({ id, record: read(id) }))
          .filter((j) => j.record && j.record.owner === owner)
          .sort(
            (a, b) =>
              ms(b.record.createdAt) - ms(a.record.createdAt) ||
              (a.id < b.id ? 1 : -1),
          )
          .map((j) => view(j.id, j.record));
        return { jobs, next };
      });
    },

    /** Cancel one of the owner's jobs. @returns {{ job }} */
    async cancel(id, owner) {
      owned(id, owner);
      return locked(() => {
        const record = settled(owned(id, owner));
        if (isFinished(record)) {
          throw new JobsError("job-finished", "This job has already finished");
        }
        const next =
          record.state === "queued"
            ? finish(record, "cancelled")
            : Object.assign({}, record, { cancelRequested: true });
        store(id, next);
        return { job: view(id, next) };
      });
    },

    /** The stored record (tests). */
    readRecord(id) {
      return read(id);
    },
  };
  return api;
}

/** The jobs of a running HAXcms (its system config folder). */
function jobsFor(haxcms) {
  return createJobs({ systemDirectory: haxcms.configDirectory });
}

/**
 * Run jobs after the current request has been answered: Node keeps the
 * process, so the runner simply continues on the event loop. Each finished
 * job runs the queued jobs it freed a slot for.
 */
function runLater(jobs, ids) {
  for (const id of Array.isArray(ids) ? ids : []) {
    setImmediate(async () => {
      try {
        const { next } = await jobs.run(id);
        runLater(jobs, next);
      } catch (e) {
        console.warn(`jobs: ${id} could not run: ${e && e.message}`);
      }
    });
  }
}

/**
 * Who a request's jobs belong to: the signed-in person, or the active user
 * when logins are off (desktop, local mode).
 */
function ownerOf(req) {
  // required here, not at the top: HAXCMS loads this module's callers
  const { HAXCMS } = require("./HAXCMS.js");
  const name =
    typeof HAXCMS.getRequestAuthenticatedUserName === "function"
      ? HAXCMS.getRequestAuthenticatedUserName(req)
      : "";
  return typeof name === "string" && name
    ? name
    : HAXCMS.getActiveUserName() || "";
}

/**
 * What a route that does long work calls: start the job and, when it got a
 * slot, run it after the answer.
 * @returns the job as the client sees it
 */
async function startJob(haxcms, kind, input, owner) {
  const jobs = jobsFor(haxcms);
  const { job, next } = await jobs.start(kind, input, owner);
  runLater(jobs, next);
  return job;
}

module.exports = {
  LIMITS,
  GENERAL_ERROR,
  JobsError,
  JobError,
  registerKind,
  unregisterKind,
  createJobs,
  jobsFor,
  runLater,
  startJob,
  ownerOf,
};
