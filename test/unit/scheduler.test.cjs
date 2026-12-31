"use strict";

// The scheduler (haxtheweb/issues#3581), with a clock of our own and real
// plugins on real site folders. Scenario ids match haxcms-php
// tests/Unit/SchedulerTest.php.

const { test, describe, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

process.env.TZ = "America/New_York";
const base = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-scheduler-")),
);
process.env.HAXCMS_ROOT = `${base}/`;
fs.mkdirSync(path.join(base, "_sites"), { recursive: true });
fs.mkdirSync(path.join(base, "_config"), { recursive: true });

const PLUGINS = path.join(base, "dev-plugins");
const { nextCron } = require("../../src/lib/cron.js");
const scheduler = require("../../src/lib/scheduler.js");
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const {
  getSchedules,
  runSchedule,
} = require("../../src/systemRoutes/v1/routes/schedules.js");
const siteWriteLock = require("../../src/lib/siteWriteLock.js");
const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const vectors = require("../fixtures/scheduler/cron-vectors.json");

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const NOON = Date.parse("2026-06-01T12:00:00-04:00");
let now = NOON;
const clock = () => now;
const run = (opts = {}) => scheduler.runDue(HAXCMS, { clock, ...opts });
const folder = () => path.join(HAXCMS.configDirectory, "schedules");
const kept = (file) =>
  JSON.parse(fs.readFileSync(path.join(folder(), file), "utf8"));
const job = (key) => kept("state.json").jobs[key];

// a plugin whose jobs write what they were told in a global list
global.haxSchedulerRuns = [];
function plugin(id, schedules, body) {
  const dir = path.join(PLUGINS, id);
  fs.mkdirSync(path.join(dir, "src/nodejs"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "plugin.yaml"),
    `specVersion: "0.1.0"
id: ${id}
uuid: 8d0f2b3c-5e7a-4c9d-8f2b-3c5e7a9d1f${id.length.toString(16).padStart(2, "0")}
title: ${id}
description: A plugin for the scheduler test.
version: 0.1.0
runtimes: [nodejs]
entry: { nodejs: src/nodejs/index.js }
schedules:
${schedules.map((s) => `  - ${s}`).join("\n")}
`,
  );
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ type: "module" }),
  );
  fs.writeFileSync(
    path.join(dir, "src/nodejs/index.js"),
    `const note = (name, ctx) => globalThis.haxSchedulerRuns.push(name + "@" + (ctx.site ? ctx.site.id : "system"));
export default { ${body} };
`,
  );
}

function site(name) {
  const dir = path.join(base, "_sites", name);
  fs.mkdirSync(path.join(dir, "pages/p1"), { recursive: true });
  fs.writeFileSync(path.join(dir, "pages/p1/index.html"), "<p>Hi</p>");
  fs.writeFileSync(
    path.join(dir, "site.json"),
    JSON.stringify({
      id: `id-${name}`,
      title: name,
      metadata: {
        site: { name },
        theme: { element: "clean-one" },
      },
      items: [
        {
          id: "p1",
          title: "Home",
          slug: "home",
          location: "pages/p1/index.html",
          order: 0,
          parent: null,
          indent: 0,
          metadata: {},
        },
      ],
    }),
  );
  return dir;
}

beforeEach(() => {
  now = NOON;
  global.haxSchedulerRuns = [];
  for (const dir of [PLUGINS, folder(), path.join(base, "_sites")]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(base, "_sites"));
  fs.mkdirSync(PLUGINS);
  process.env.HAXCMS_PLUGIN_DIRS = PLUGINS;
  scheduler.coreJobs.clear();
  pluginSystem.reset();
});
after(() => {
  delete process.env.HAXCMS_PLUGIN_DIRS;
  pluginSystem.reset();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("cron times", () => {
  for (const c of vectors.cases) {
    test(c.name, () => {
      const next = nextCron(c.cron, Date.parse(c.after));
      assert.equal(next, c.next === null ? null : Date.parse(c.next));
    });
  }
});

describe("the scheduler", () => {
  test("SCH-01 a new job waits for its time, then runs in each site", async () => {
    site("one");
    site("two");
    plugin(
      "every-quarter",
      ['{ id: tick, cron: "*/15 * * * *", handler: tick }'],
      'async tick(ctx) { note("tick", ctx); }',
    );
    assert.equal(scheduler.isDue(HAXCMS, now), true, "nothing is planned yet");
    let r = await run();
    assert.deepEqual([r.ran, r.busy], [[], false]);
    assert.equal(kept("due.json").at, NOON + 15 * MINUTE);
    assert.equal(scheduler.isDue(HAXCMS, now), false);
    now = NOON + 15 * MINUTE;
    assert.equal(scheduler.isDue(HAXCMS, now), true);
    r = await run();
    assert.deepEqual(r.ran.sort(), [
      "site/one:every-quarter:tick",
      "site/two:every-quarter:tick",
    ]);
    assert.deepEqual(global.haxSchedulerRuns.sort(), [
      "tick@id-one",
      "tick@id-two",
    ]);
    const one = job("site/one:every-quarter:tick");
    assert.equal(one.ok, true);
    assert.equal(one.last, now);
    assert.equal(one.next, NOON + 30 * MINUTE);
    // nothing about it is in the site's folder
    assert.deepEqual(
      fs
        .readdirSync(path.join(base, "_sites/one"))
        .filter((f) => /sched/i.test(f)),
      [],
    );
    assert.equal(
      fs.statSync(path.join(folder(), "state.json")).mode & 0o777,
      0o600,
    );
  });

  test("SCH-02 a job that missed many times runs once", async () => {
    site("one");
    plugin(
      "every-quarter",
      ['{ id: tick, cron: "*/15 * * * *", handler: tick }'],
      'async tick(ctx) { note("tick", ctx); }',
    );
    await run();
    now = NOON + 30 * HOUR + 2 * MINUTE;
    await run();
    now += MINUTE;
    await run();
    assert.equal(global.haxSchedulerRuns.length, 1);
    assert.equal(
      job("site/one:every-quarter:tick").next,
      NOON + 30 * HOUR + 15 * MINUTE,
    );
  });

  test("SCH-03 a failing job is tried again later each time, and stops nothing", async () => {
    site("one");
    plugin(
      "mixed",
      [
        '{ id: broken, cron: "0 * * * *", handler: broken }',
        '{ id: fine, cron: "0 * * * *", handler: fine }',
      ],
      'async broken() { if (globalThis.haxSchedulerFixed) return; throw new Error("job exploded"); }, async fine(ctx) { note("fine", ctx); }',
    );
    await run();
    now = NOON + HOUR;
    const r = await run();
    assert.deepEqual(r.failed, ["site/one:mixed:broken"]);
    assert.deepEqual(r.ran, ["site/one:mixed:fine"]);
    let broken = job("site/one:mixed:broken");
    assert.deepEqual(
      [broken.ok, broken.error, broken.fails, broken.next - now],
      [false, "job exploded", 1, 5 * MINUTE],
    );
    for (const wait of [15, 45, 135]) {
      now = broken.next;
      await run();
      broken = job("site/one:mixed:broken");
      assert.equal(broken.next - now, wait * MINUTE);
    }
    global.haxSchedulerFixed = true;
    now = broken.next;
    await run();
    delete global.haxSchedulerFixed;
    broken = job("site/one:mixed:broken");
    assert.deepEqual(
      [broken.ok, broken.error, broken.fails],
      [true, undefined, undefined],
    );
  });

  test("SCH-04 a second run leaves while one is going", async () => {
    let finish = null;
    scheduler.registerJob("slow", "0 * * * *", () =>
      finish
        ? null
        : new Promise((resolve) => {
            finish = resolve;
          }),
    );
    await run();
    now = NOON + HOUR;
    const first = run();
    while (!finish) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal((await run()).busy, true);
    finish();
    assert.deepEqual((await first).ran, ["core:slow"]);
    // and one in another process
    now += HOUR;
    fs.writeFileSync(path.join(folder(), "run.lock"), `${process.ppid} other`);
    assert.equal((await run()).busy, true);
    fs.unlinkSync(path.join(folder(), "run.lock"));
    assert.equal((await run()).busy, false);
  });

  test("SCH-05 a run that died counts as a failure and is not started at once", async () => {
    let runs = 0;
    scheduler.registerJob("fatal", "0 * * * *", async () => {
      runs++;
    });
    await run();
    now = NOON + HOUR;
    const state = kept("state.json");
    state.jobs["core:fatal"].started = now - MINUTE;
    fs.writeFileSync(path.join(folder(), "state.json"), JSON.stringify(state));
    // the lock of a process that is gone
    fs.writeFileSync(path.join(folder(), "run.lock"), "999999999 gone");
    const r = await run();
    assert.equal(r.busy, false);
    assert.equal(runs, 0);
    assert.equal(job("core:fatal").error, "stopped before it finished");
    now += 5 * MINUTE;
    await run();
    assert.equal(runs, 1);
  });

  test("SCH-06 no job starts after the run's time is up; the rest wait", async () => {
    const order = [];
    for (const id of ["a", "b", "c"]) {
      scheduler.registerJob(id, "0 * * * *", async () => {
        order.push(id);
        now += 30000;
      });
    }
    await run();
    now = NOON + HOUR;
    const r = await run({ budget: 45000 });
    assert.deepEqual([order, r.left], [["a", "b"], 1]);
    assert.equal(kept("due.json").at, NOON + HOUR + MINUTE);
    now = NOON + HOUR + MINUTE;
    await run();
    assert.deepEqual(order, ["a", "b", "c"]);
  });

  test("SCH-07 a job over its own time fails, and is not started twice", async () => {
    site("one");
    plugin(
      "long",
      ['{ id: wait, cron: "0 * * * *", handler: wait, timeout: 1000 }'],
      'async wait(ctx) { note("wait", ctx); await new Promise((r) => { globalThis.haxSchedulerEnd = r; }); }',
    );
    await run();
    now = NOON + HOUR;
    let r = await run();
    assert.deepEqual(r.failed, ["site/one:long:wait"]);
    assert.equal(job("site/one:long:wait").error, "took over 1000 ms");
    now += 5 * MINUTE;
    r = await run();
    assert.equal(global.haxSchedulerRuns.length, 1);
    assert.equal(
      job("site/one:long:wait").error,
      "the run before it has not ended",
    );
    global.haxSchedulerEnd();
  });

  test("SCH-08 a job waits while someone is saving the site, and is not a failure", async () => {
    site("one");
    plugin(
      "every-quarter",
      ['{ id: tick, cron: "*/15 * * * *", handler: tick }'],
      'async tick(ctx) { note("tick", ctx); }',
    );
    await run();
    now = NOON + 15 * MINUTE;
    let saved;
    const saving = siteWriteLock.withSiteWriteLock(
      "one",
      () =>
        new Promise((resolve) => {
          saved = resolve;
        }),
    );
    const r = await run();
    assert.deepEqual([r.ran, r.failed, r.left], [[], [], 1]);
    assert.equal(job("site/one:every-quarter:tick").fails, undefined);
    saved();
    await saving;
    now += MINUTE;
    assert.equal((await run()).ran.length, 1);
  });

  test("SCH-09 which jobs exist is read after a plugin is turned on or off", async () => {
    site("one");
    site("two");
    process.env.HAXCMS_PLUGIN_DIRS = "";
    pluginSystem.reset();
    await run();
    assert.deepEqual(kept("state.json").jobs, {});
    assert.equal(kept("due.json").at, NOON + HOUR, "read again every hour");
    const on = await pluginSystem.enable(
      await HAXCMS.loadSite("one"),
      "page-feedback",
    );
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(scheduler.isDue(HAXCMS, now), true);
    await run();
    assert.equal(
      job("site/one:page-feedback:prune").next,
      Date.parse("2026-06-02T03:17:00-04:00"),
    );
    // shipped jobs really run
    now = Date.parse("2026-06-02T03:17:00-04:00");
    assert.deepEqual((await run()).ran, ["site/one:page-feedback:prune"]);
    await pluginSystem.disable(await HAXCMS.loadSite("one"), "page-feedback");
    await run();
    assert.deepEqual(kept("state.json").jobs, {});
  });

  test("SCH-10 a system job runs once, not in each site", async () => {
    site("one");
    site("two");
    plugin(
      "wide",
      ['{ id: all, cron: "0 * * * *", handler: all, scope: system }'],
      'async all(ctx) { note("all", ctx); }',
    );
    await run();
    now = NOON + HOUR;
    assert.deepEqual((await run()).ran, ["system:wide:all"]);
    assert.deepEqual(global.haxSchedulerRuns, ["all@system"]);
  });

  test("SCH-11 automatic runs can be left to cron, and are on HAXiam", () => {
    const at = (config) => scheduler.isAutomatic({ config });
    assert.equal(at({}), true);
    assert.equal(at({ scheduler: { automatic: false } }), false);
    assert.equal(at({ iam: true }), false);
    assert.equal(at({ iam: true, scheduler: { automatic: true } }), true);
  });

  test("SCH-12 jobs that fall over an hour behind are said to be", async () => {
    scheduler.registerJob("late", "0 * * * *", async () => {});
    await run();
    assert.equal(scheduler.status(HAXCMS, now).behind, false);
    assert.equal(scheduler.status(HAXCMS, NOON + 3 * HOUR).behind, true);
  });

  test("SCH-13 the cron script runs what is due, in a HAXcms and in a single site", () => {
    const dir = site("one");
    const script = path.join(__dirname, "../../src/runSchedules.js");
    const env = {
      ...process.env,
      HAXCMS_PLUGIN_DIRS: path.join(
        __dirname,
        "../../src/lib/plugins/spec/conformance/fixtures/fx-scheduled",
      ),
    };
    const go = (cwd, args, more = {}) =>
      spawnSync(process.execPath, [script, ...args], {
        cwd,
        env: { ...env, ...more },
        encoding: "utf8",
      });
    let out = go(base, ["--json"]);
    assert.equal(out.status, 0, out.stderr);
    const list = JSON.parse(go(base, ["--list"]).stdout);
    assert.deepEqual(list.jobs.map((j) => j.key).sort(), [
      "site/one:fx-scheduled:broken",
      "site/one:fx-scheduled:tick",
    ]);
    // both are due now
    const make = (state) => {
      for (const j of Object.values(state.jobs)) {
        j.next = 1;
      }
      return state;
    };
    const due = (at) => {
      const file = path.join(at, "state.json");
      fs.writeFileSync(
        file,
        JSON.stringify(make(JSON.parse(fs.readFileSync(file, "utf8")))),
      );
      fs.writeFileSync(path.join(at, "due.json"), '{"at":1}');
    };
    due(folder());
    out = go(base, ["--json"]);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /fx-scheduled:broken failed/);
    assert.match(out.stdout, /"ran":\["site\/one:fx-scheduled:tick"\]/);

    // one site served on its own
    const home = path.join(base, "home");
    fs.mkdirSync(home, { recursive: true });
    const alone = { HOME: home, HAXCMS_ROOT: "" };
    delete env.HAXCMS_ROOT;
    out = go(dir, ["--json"], { ...alone });
    assert.equal(out.status, 0, out.stderr);
    const single = JSON.parse(go(dir, ["--list"], alone).stdout);
    assert.deepEqual(single.jobs.map((j) => j.key).sort(), [
      "site:fx-scheduled:broken",
      "site:fx-scheduled:tick",
    ]);
    assert.equal(fs.existsSync(path.join(dir, "schedules")), false);
  });

  const ask = async (route, body, lang = "de") => {
    const res = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(data) {
        this.body = data;
        return this;
      },
      end() {
        return this;
      },
    };
    await route({ headers: { "accept-language": lang }, body }, res);
    return [res.statusCode, res.body && res.body.data];
  };
  const named = (title = "") => {
    plugin(
      "named",
      [
        `{ id: tidy, cron: "0 4 * * *", handler: tidy${title} }`,
        '{ id: breaks, cron: "0 5 * * *", handler: breaks }',
      ],
      `async tidy(ctx) { note("tidy", ctx); },
       async breaks() { throw new Error("no luck in ${base}/x.json"); }`,
    );
    const locales = path.join(PLUGINS, "named/registries/locales");
    fs.mkdirSync(locales, { recursive: true });
    fs.writeFileSync(
      path.join(locales, "de.json"),
      JSON.stringify({
        "plugin.title": "Benannt",
        "plugin.schedules.0.title": "Altes löschen",
      }),
    );
  };

  test("SCH-16 the list plans, runs nothing and names jobs in the reader's language", async () => {
    site("one");
    named(", title: Delete old things");
    const [status, data] = await ask(getSchedules);
    assert.equal(status, 200);
    assert.deepEqual(
      [data.start, data.behind, data.timeZone],
      ["timer", false, "America/New_York"],
    );
    assert.match(data.cronLine, /^\*\/5 .+ cd \/path\/to\/haxcms && node /);
    assert.equal(JSON.stringify(data).includes(base), false);
    assert.deepEqual(global.haxSchedulerRuns, []);
    const [tidy, breaks] = data.jobs;
    assert.deepEqual(
      [tidy.key, tidy.siteTitle, tidy.pluginTitle, tidy.title],
      ["site/one:named:tidy", "one", "Benannt", "Altes löschen"],
    );
    assert.deepEqual([tidy.last, tidy.ok, tidy.fails], [null, null, 0]);
    // a job without a title goes by its id
    assert.equal(breaks.title, "breaks");
    assert.equal(JSON.stringify(data).includes(PLUGINS), false);
    const [, english] = await ask(getSchedules, undefined, "en");
    assert.equal(english.jobs[0].title, "Delete old things");
    const [, odd] = await ask(getSchedules, undefined, "../../x");
    assert.equal(odd.jobs[0].title, "Delete old things");
  });

  test("SCH-17 one job runs when asked, due or not, and no other", async () => {
    site("one");
    named();
    let [status, data] = await ask(runSchedule, { job: "site/one:named:tidy" });
    assert.deepEqual([status, data.outcome], [200, "ran"]);
    assert.deepEqual(global.haxSchedulerRuns, ["tidy@id-one"]);
    assert.equal(data.jobs[0].ok, true);
    assert.ok(data.jobs[0].next > data.jobs[0].last);
    assert.equal(data.jobs[1].last, null);
    [status, data] = await ask(runSchedule, { job: "site/one:named:breaks" });
    assert.deepEqual([status, data.outcome], [200, "failed"]);
    assert.deepEqual(
      [data.jobs[1].error, data.jobs[1].fails],
      ["no luck in [path]", 1],
    );
    for (const job of ["site/one:named:other", "", 7, undefined, "__proto__"]) {
      [status] = await ask(runSchedule, { job });
      assert.equal(status, 404, String(job));
    }
    // someone is saving the site
    let saved;
    const saving = siteWriteLock.withSiteWriteLock(
      "one",
      () => new Promise((resolve) => (saved = resolve)),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    [status] = await ask(runSchedule, { job: "site/one:named:tidy" });
    assert.equal(status, 409);
    saved();
    await saving;
  });

  test("SCH-24 a core job is there only while it has something to do, and a change during a run is not lost", async () => {
    let work = false;
    let ran = 0;
    scheduler.registerJob(
      "sweep",
      "*/5 * * * *",
      () => {
        ran += 1;
        work = false;
        if (ran === 1) {
          // more to do turns up while the run is going
          work = true;
          scheduler.changed(HAXCMS.configDirectory);
        }
      },
      { title: "Sweep up", when: () => work },
    );
    await run();
    assert.deepEqual(kept("state.json").jobs, {});
    now += 6 * MINUTE;
    assert.equal(scheduler.isDue(HAXCMS, now), false, "it wakes nobody up");
    work = true;
    scheduler.changed(HAXCMS.configDirectory);
    assert.equal(scheduler.isDue(HAXCMS, now), true);
    await run();
    assert.equal(ran, 0, "it waits for its time");
    now = job("core:sweep").next;
    assert.equal(
      (await scheduler.describe(HAXCMS, "en", now)).jobs[0].title,
      "Sweep up",
    );
    await run();
    assert.equal(ran, 1);
    assert.equal(scheduler.isDue(HAXCMS, now), true, "the change was seen");
    await run();
    now = job("core:sweep").next;
    await run();
    assert.deepEqual([ran, kept("state.json").jobs], [2, {}]);
    // asked for although nothing is left to do
    assert.equal((await run({ only: "core:sweep" })).unknown, true);
  });

  test("SCH-18 a run that is going answers busy, and HAXiam has no such routes", async () => {
    let end;
    scheduler.registerJob(
      "slow",
      "0 * * * *",
      () => new Promise((r) => (end = r)),
    );
    const first = scheduler.runDue(HAXCMS, { only: "core:slow" });
    while (!end) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal((await ask(runSchedule, { job: "core:slow" }))[0], 409);
    end();
    assert.deepEqual((await first).ran, ["core:slow"]);
    HAXCMS.config.iam = true;
    try {
      assert.equal((await ask(getSchedules))[0], 404);
      assert.equal((await ask(runSchedule, { job: "core:slow" }))[0], 404);
    } finally {
      delete HAXCMS.config.iam;
    }
    process.env.HAXCMS_EMBEDDED = "1";
    try {
      assert.equal((await ask(getSchedules))[0], 404);
    } finally {
      delete process.env.HAXCMS_EMBEDDED;
    }
  });
});
