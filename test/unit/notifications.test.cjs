"use strict";

// Notifications for the workbench bell (haxtheweb/issues#3172):
// src/lib/notifications.js (the hook, item contract and core sources) and
// GET notifications, notifications/whats-new, notifications/tips
// (src/systemRoutes/v1/routes/notifications.js). Mirrors haxcms-php
// tests/Unit/NotificationsTest.php.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const insightsStore = require("../../src/lib/insightsStore.js");
const linkRecord = require("../../src/lib/linkRecord.js");
const pageCheckStatus = require("../../src/lib/pageCheckStatus.js");
const notifications = require("../../src/lib/notifications.js");
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const YAML = require("yaml");
const routes = require("../../src/systemRoutes/v1/routes/notifications.js");

function stubRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(obj) {
      this.body = obj;
      return this;
    },
  };
}

const TYPE = {
  uuid: "1d0d9f37-8a0d-4b35-98c5-5a2612df1370",
  key: "feature",
  label: "Feature",
  icon: "icons:stars",
  color: "--ddd-primary-8",
  ink: "black",
};
const RELEASE = "6f1c2b0e-3d4a-4e8f-9a51-7c2d8b6e0f13";
const tip = (uuid, label) => ({
  uuid,
  slug: uuid,
  kind: "tip",
  type: TYPE.uuid,
  label,
  description: `About ${label}`,
});

/** a temp HAXcms root with a build that carries What's New and tips */
function useRoot(
  t,
  { whatsNew = true, tips = true, version = "26.12.0" } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-notify-"));
  fs.mkdirSync(path.join(root, "_config"));
  const lib = path.join(
    root,
    "build/es6/node_modules/@haxtheweb/app-hax/lib/whats-new",
  );
  fs.mkdirSync(lib, { recursive: true });
  if (whatsNew) {
    fs.writeFileSync(
      path.join(lib, "whats-new.json"),
      JSON.stringify({
        types: [TYPE],
        releases: [
          {
            uuid: RELEASE,
            items: [
              {
                uuid: "8d80b1ee-82b8-4a37-9912-e0c430195761",
                kind: "update",
                type: TYPE.uuid,
                label: "My Workbench",
                description: "Pick up where you left off.",
              },
            ],
          },
        ],
      }),
    );
  }
  if (tips) {
    fs.writeFileSync(
      path.join(lib, "tips.json"),
      JSON.stringify({
        types: [TYPE],
        items: [tip("t-1", "Say Ok Future"), tip("t-2", "Drop a file")],
      }),
    );
  }
  const prev = {
    root: HAXCMS.HAXCMS_ROOT,
    sites: HAXCMS.sitesDirectory,
    config: HAXCMS.configDirectory,
    base: HAXCMS.basePath,
    build: HAXCMS.localBuildFile,
    version: HAXCMS.getHAXCMSVersion,
  };
  HAXCMS.HAXCMS_ROOT = root + "/";
  HAXCMS.sitesDirectory = "_sites";
  HAXCMS.configDirectory = path.join(root, "_config");
  HAXCMS.basePath = "/";
  HAXCMS.localBuildFile = (rel) => {
    const file = path.join(root, "build/es6/node_modules", rel);
    return fs.existsSync(file) ? file : null;
  };
  HAXCMS.getHAXCMSVersion = async () => version;
  pluginSystem.rescan();
  t.after(() => {
    pluginSystem.rescan();
    HAXCMS.HAXCMS_ROOT = prev.root;
    HAXCMS.sitesDirectory = prev.sites;
    HAXCMS.configDirectory = prev.config;
    HAXCMS.basePath = prev.base;
    HAXCMS.localBuildFile = prev.build;
    HAXCMS.getHAXCMSVersion = prev.version;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

/**
 * An enabled plugin in the root's system contrib tier whose Node entry is
 * `hooks` (handed over the way an embedding runtime does)
 */
function addPlugin(root, id, hooks, manifest = {}) {
  const dir = path.join(root, "_plugins", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "plugin.yaml"),
    YAML.stringify({
      specVersion: "0.1.0",
      id,
      uuid: "2ce035c0-be67-49e5-8718-eb581dcf031d",
      title: id,
      description: `The ${id} test plugin`,
      version: "0.0.1",
      runtimes: ["nodejs"],
      entry: { nodejs: "src/nodejs/index.js" },
      hooks: Object.keys(hooks).map((name) => ({ name })),
      ...manifest,
    }),
  );
  // enabled for the system: its record on the plugin entity
  const file = path.join(root, "_config", "plugins", `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ enabled: true }));
  pluginSystem.provideModule(id, { hooks });
  pluginSystem.rescan();
}

function writeSite(root, name, id, report) {
  const dir = path.join(root, "_sites", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "site.json"),
    JSON.stringify({
      id,
      title: `Site ${name}`,
      metadata: { site: { name } },
      items: [{ id: "item-1" }],
    }),
  );
  if (report) {
    pageCheckStatus.writeReport(
      HAXCMS.configDirectory,
      id,
      { source: "save", pages: { "item-1": report } },
      7,
    );
  }
}

const ctx = () => ({
  HAXCMS,
  user: "admin",
  now: new Date("2026-12-02T12:00:00Z"),
});

describe("notification items", () => {
  test("are namespaced by their source and get safe defaults", () => {
    const item = notifications.normalizeItem("log", {
      id: "errors",
      title: "100 errors in the last 24 hours",
    });
    assert.equal(item.id, "log/errors");
    assert.equal(item.source, "log");
    assert.equal(item.kind, "status");
    assert.equal(item.severity, "info");
    assert.equal(item.dismiss, "snooze");
    assert.equal(item.counts, true);
    assert.equal(item.toast, false);
    assert.equal(item.action, null);
  });

  test("refuse script and protocol-relative links", () => {
    for (const href of [
      "javascript:alert(1)",
      "//evil.example/x",
      "/\\evil.example",
      "data:text/html,x",
    ]) {
      const item = notifications.normalizeItem("log", {
        id: "x",
        title: "x",
        action: { type: "link", href },
      });
      assert.equal(item.action, null, href);
    }
    const ok = notifications.normalizeItem("log", {
      id: "x",
      title: "x",
      action: { type: "link", href: "/x/admin/log" },
    });
    assert.deepEqual(ok.action, { type: "link", href: "/x/admin/log" });
  });

  test("drop items without an id or title", () => {
    assert.equal(notifications.normalizeItem("log", { title: "x" }), null);
    assert.equal(notifications.normalizeItem("log", { id: "x" }), null);
    assert.equal(
      notifications.normalizeItem("log", { id: "<b>", title: "x" }),
      null,
    );
  });

  test("tips do not count unless they say so; jobs keep their state", () => {
    assert.equal(
      notifications.normalizeItem("x", { id: "t", title: "t", kind: "tip" })
        .counts,
      false,
    );
    const job = notifications.normalizeItem("x", {
      id: "pdf",
      title: "Building PDF",
      kind: "job",
      job: { state: "working", step: "page 12 of 40", progress: 1.7 },
    });
    assert.deepEqual(job.job, {
      state: "working",
      step: "page 12 of 40",
      progress: 1,
    });
  });
});

describe("the local build", () => {
  test("the system HAXCMS finds What's New in its root's build (it has no localBuildFile of its own)", async (t) => {
    useRoot(t);
    // the real system object: only sites have localBuildFile
    delete HAXCMS.localBuildFile;
    const content = await notifications.loadContent(ctx());
    // the core tips from the build, then this backend's own
    assert.deepEqual(content.tips.map((e) => e.uuid).slice(0, 2), [
      "t-1",
      "t-2",
    ]);
    assert.equal(content.releases[0].uuid, RELEASE);
  });
});

describe("notification sources", () => {
  test("a plugin adds items through notifications.after.read, namespaced by its id", async (t) => {
    const root = useRoot(t, { whatsNew: false, tips: false });
    addPlugin(root, "log", {
      "notifications.after.read": (c) => ({
        items: [
          ...c.subject.items,
          {
            id: "errors",
            severity: "warning",
            title: "100 errors in the last 24 hours",
            action: { type: "link", href: "/x/admin/log" },
          },
          // it can't pass itself off as core: new ids are always its own
          { id: "core.page-check", title: "Forged" },
          {
            id: "bad",
            title: "Script",
            action: { type: "link", href: "javascript:x" },
          },
        ],
      }),
    });
    const items = await notifications.collectNotifications(ctx());
    assert.deepEqual(
      items.map((i) => [i.id, i.source]),
      [
        ["log/errors", "log"],
        ["log/core.page-check", "log"],
        ["log/bad", "log"],
      ],
    );
    // the unsafe link is dropped, the item stays
    assert.equal(items[2].action, null);
  });

  test("a plugin can leave out a core source, and a broken one changes nothing", async (t) => {
    const root = useRoot(t);
    writeSite(root, "fix", "uuid-fix", { fix: 3, check: 0 });
    addPlugin(root, "quiet", {
      "notifications.before.read": (c) => ({
        sources: c.subject.sources.filter((s) => s !== "core.page-check"),
      }),
    });
    addPlugin(root, "broken", {
      "notifications.after.read": () => {
        throw new Error("boom");
      },
    });
    const items = await notifications.collectNotifications(ctx());
    assert.ok(items.length > 0);
    assert.ok(items.every((i) => i.source !== "core.page-check"));
  });

  test("old pages, only on sites that asked, with a link to Freshness", async (t) => {
    const root = useRoot(t);
    const now = Math.floor(ctx().now.getTime() / 1000);
    const page = (days) => ({
      id: `p${days}`,
      metadata: { updated: now - days * 86400 },
    });
    for (const [name, items, days] of [
      ["asked", [page(400), page(500), page(10)], 365],
      ["one", [page(100)], 90],
      ["fresh", [page(10)], 90],
      ["silent", [page(4000)], null],
    ]) {
      writeSite(root, name, `uuid-${name}`);
      const file = path.join(root, "_sites", name, "site.json");
      const site = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(file, JSON.stringify({ ...site, items }));
      if (days) {
        insightsStore.saveSettings(HAXCMS.configDirectory, `uuid-${name}`, {
          reminderDays: days,
        });
      }
    }
    const items = (await notifications.collectNotifications(ctx())).filter(
      (i) => i.source === "core.stale-pages",
    );
    assert.deepEqual(
      items.map((i) => [i.id, i.severity, i.description, i.fingerprint]),
      [
        [
          "core.stale-pages/site.uuid-asked",
          "info",
          "2 pages not saved in 365 days",
          "days-365",
        ],
        [
          "core.stale-pages/site.uuid-one",
          "info",
          "1 page not saved in 90 days",
          "days-90",
        ],
      ],
    );
    assert.deepEqual(items[0].i18n, {
      description: "stalePages",
      params: { count: 2, days: 365 },
    });
    assert.deepEqual(items[0].action, {
      type: "link",
      href: "/_sites/asked/?admin=reports-freshness",
    });
  });

  test("links that stopped working, only where re-checks were asked for", async (t) => {
    const root = useRoot(t);
    const stopped = (n) =>
      ["a", "b", "c"].map((name, i) => ({
        href: `https://example.org/${name}`,
        state: i < n ? "broken" : "ok",
        checked: 2000,
        ...(i < n ? { brokeAt: 1000 + i } : {}),
      }));
    for (const [name, days, links] of [
      ["asked", 7, stopped(2)],
      ["fine", 7, stopped(0)],
      ["not-asked", null, stopped(3)],
      ["one", 30, stopped(1)],
    ]) {
      const id = `uuid-${name}`;
      writeSite(root, name, id);
      linkRecord.writeLinks(HAXCMS.configDirectory, id, links);
      if (days) {
        insightsStore.saveSettings(HAXCMS.configDirectory, id, {
          linkRecheckDays: days,
        });
      }
    }
    const items = (await notifications.collectNotifications(ctx())).filter(
      (i) => i.source === "core.broken-links",
    );
    assert.deepEqual(
      items.map((i) => [i.id, i.severity, i.description, i.fingerprint]),
      [
        [
          "core.broken-links/site.uuid-asked",
          "warning",
          "2 outside links stopped working",
          "broke-1001",
        ],
        [
          "core.broken-links/site.uuid-one",
          "warning",
          "1 outside link stopped working",
          "broke-1000",
        ],
      ],
    );
    assert.deepEqual(items[0].i18n, {
      description: "brokenLinks",
      params: { count: 2 },
    });
    assert.deepEqual(items[0].action, {
      type: "link",
      href: "/_sites/asked/?admin=reports-links",
    });
  });

  test("page check findings, the welcome and today's tip, worst first", async (t) => {
    const root = useRoot(t);
    writeSite(root, "review", "uuid-review", { fix: 0, check: 2 });
    writeSite(root, "fix", "uuid-fix", { fix: 3, check: 0 });
    writeSite(root, "clear", "uuid-clear", { fix: 0, check: 0 });
    writeSite(root, "unchecked", "uuid-unchecked");
    const items = await notifications.collectNotifications(ctx());
    assert.deepEqual(
      items.map((i) => i.id),
      [
        "core.page-check/site.uuid-fix",
        "core.page-check/site.uuid-review",
        `core.release/welcome.${RELEASE}`,
        "core.tips/tip-of-the-day",
      ],
    );
    const [fix, review, welcome, tipItem] = items;
    assert.equal(fix.severity, "error");
    assert.equal(fix.fingerprint, "fix");
    assert.equal(fix.description, "Page check: 3 to fix");
    assert.deepEqual(fix.i18n, {
      description: "pageCheckFix",
      params: { count: 3 },
    });
    assert.deepEqual(fix.action, { type: "link", href: "/_sites/fix/" });
    assert.equal(review.severity, "warning");
    assert.equal(review.fingerprint, "check");
    assert.equal(welcome.title, "Welcome to HAX 26.12.0");
    assert.equal(welcome.dismiss, "forever");
    assert.deepEqual(welcome.i18n, {
      title: "releaseWelcome",
      description: "releaseWelcomeDescription",
      params: { version: "26.12.0" },
    });
    assert.deepEqual(welcome.action, {
      type: "program",
      program: "whatsNew",
      args: {},
    });
    assert.equal(tipItem.counts, false);
    assert.equal(tipItem.dismiss, "never");
    assert.equal(tipItem.action.program, "tips");
  });

  test("no build data, no welcome or tip", async (t) => {
    useRoot(t, { whatsNew: false, tips: false });
    assert.deepEqual(await notifications.collectNotifications(ctx()), []);
  });

  test("today's tip is the same all day and moves with the date", () => {
    const pool = [tip("a", "A"), tip("b", "B"), tip("c", "C")];
    const morning = notifications.tipOfTheDay(
      pool,
      new Date("2026-12-02T01:00:00Z"),
    );
    const night = notifications.tipOfTheDay(
      pool,
      new Date("2026-12-02T23:00:00Z"),
    );
    assert.equal(morning, night);
    // FNV-1a of "2026-12-02:", the announcements plugin's pick
    let h = 0x811c9dc5;
    for (const b of Buffer.from("2026-12-02:")) {
      h ^= b;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    assert.equal(morning, pool[h % pool.length]);
  });
});

describe("notifications routes", () => {
  test("GET notifications answers the collected items", async (t) => {
    const root = useRoot(t);
    writeSite(root, "fix", "uuid-fix", { fix: 1, check: 0 });
    const res = stubRes();
    await routes.listNotifications({ headers: {} }, res);
    assert.equal(res.body.status, 200);
    assert.equal(res.body.data.items[0].id, "core.page-check/site.uuid-fix");
  });

  test("GET notifications/whats-new answers the newest release and version", async (t) => {
    useRoot(t);
    const res = stubRes();
    await routes.whatsNew({ headers: {} }, res);
    assert.equal(res.body.data.version, "26.12.0");
    assert.equal(res.body.data.release.uuid, RELEASE);
    assert.equal(res.body.data.release.items[0].label, "My Workbench");
    assert.equal(res.body.data.types[0].key, "feature");
  });

  test("GET notifications/tips answers the pool and today's tip", async (t) => {
    useRoot(t);
    const res = stubRes();
    await routes.tips({ headers: {} }, res);
    // core's two, then this backend's own (coreConfig/entities/notifications)
    assert.deepEqual(
      res.body.data.items.map((i) => i.uuid),
      ["t-1", "t-2", "4c7d2a9e-8b61-4f0a-9d3e-2f5b6c1a7e84"],
    );
    assert.ok(
      res.body.data.items.map((i) => i.uuid).includes(res.body.data.today),
    );
  });

  test("an older build without the files answers empty, not an error", async (t) => {
    useRoot(t, { whatsNew: false, tips: false });
    const a = stubRes();
    await routes.whatsNew({ headers: {} }, a);
    assert.equal(a.body.data.release, null);
    const b = stubRes();
    await routes.tips({ headers: {} }, b);
    assert.deepEqual(b.body.data.items, []);
    assert.equal(b.body.data.today, "");
  });
});

describe("What's New and tips layers", () => {
  /** a folder of layer files */
  function layerDir(t, files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-layer-"));
    for (const [name, data] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
    }
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }
  const lctx = (platformDir) => ({ ...ctx(), platformDir });

  test("this backend's file adds tips and joins the current release", async (t) => {
    useRoot(t);
    const platformDir = layerDir(t, {
      "tips.json": {
        tips: [tip("p-1", "Every page keeps its history")],
        releases: [
          {
            uuid: RELEASE,
            items: [
              {
                uuid: "p-update",
                kind: "update",
                type: TYPE.uuid,
                label: "Server only",
              },
            ],
          },
        ],
      },
    });
    const content = await notifications.loadContent(lctx(platformDir));
    assert.deepEqual(
      content.tips.map((e) => e.uuid),
      ["t-1", "t-2", "p-1"],
    );
    assert.deepEqual(
      content.releases[0].items.map((e) => e.uuid),
      ["8d80b1ee-82b8-4a37-9912-e0c430195761", "p-update"],
    );
  });

  test("an install's _config/entities/notifications replaces by uuid", async (t) => {
    const root = useRoot(t);
    const dir = path.join(root, "_config", "entities", "notifications");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "campus.json"),
      JSON.stringify({
        tips: [
          tip("t-2", "Ask the help desk"),
          tip("i-1", "Log in with Penn State"),
        ],
      }),
    );
    const content = await notifications.loadContent(lctx(layerDir(t, {})));
    assert.deepEqual(
      content.tips.map((e) => [e.uuid, e.label]),
      [
        ["t-1", "Say Ok Future"],
        ["t-2", "Ask the help desk"],
        ["i-1", "Log in with Penn State"],
      ],
    );
  });

  test("a plugin drops and adds entries, and its additions are checked", async (t) => {
    const root = useRoot(t);
    addPlugin(root, "browser", {
      "announcements.after.read": ({ subject: content }) => {
        content.tips = content.tips.filter((e) => e.uuid !== "t-1");
        content.tips.push(
          {
            ...tip("b-1", "Save your sites to a folder"),
            visual: {
              mode: "screenshot",
              src: "/tips/folder.webp",
              alt: "Folder",
            },
          },
          {
            ...tip("b-2", "Sneaky"),
            visual: {
              mode: "screenshot",
              src: "javascript:alert(1)",
              alt: "x",
            },
          },
          { ...tip("b-3", "Unknown type"), type: "nope" },
        );
        return content;
      },
    });
    const content = await notifications.loadContent(lctx(layerDir(t, {})));
    assert.deepEqual(
      content.tips.map((e) => e.uuid),
      ["t-2", "b-1", "b-2"],
    );
    assert.deepEqual(content.tips[1].visual, {
      mode: "screenshot",
      alt: "Folder",
      src: "/tips/folder.webp",
    });
    // a script URL is dropped, so that tip has no picture
    assert.equal(content.tips[2].visual, undefined);
  });

  test("a broken plugin changes nothing, and a plugin can leave out a layer", async (t) => {
    const root = useRoot(t);
    addPlugin(root, "broken", {
      "announcements.after.read": () => {
        throw new Error("boom");
      },
    });
    const platformDir = layerDir(t, {
      "tips.json": { tips: [tip("p-1", "Every page keeps its history")] },
    });
    let content = await notifications.loadContent(lctx(platformDir));
    assert.deepEqual(
      content.tips.map((e) => e.uuid),
      ["t-1", "t-2", "p-1"],
    );
    addPlugin(root, "no-platform", {
      "announcements.before.read": (c) => ({
        layers: c.subject.layers.filter((l) => l !== "platform"),
      }),
    });
    content = await notifications.loadContent(lctx(platformDir));
    assert.deepEqual(
      content.tips.map((e) => e.uuid),
      ["t-1", "t-2"],
    );
  });

  test("core screenshots can't be swapped for a URL", async (t) => {
    const root = useRoot(t);
    const lib = path.join(
      root,
      "build/es6/node_modules/@haxtheweb/app-hax/lib/whats-new",
    );
    fs.writeFileSync(
      path.join(lib, "tips.json"),
      JSON.stringify({
        types: [TYPE],
        items: [
          {
            ...tip("t-1", "A"),
            visual: {
              mode: "screenshot",
              file: "a.webp",
              src: "https://x.example/a.webp",
              alt: "A",
            },
          },
        ],
      }),
    );
    const content = await notifications.loadContent(lctx(layerDir(t, {})));
    assert.deepEqual(content.tips[0].visual, {
      mode: "screenshot",
      alt: "A",
      file: "a.webp",
    });
  });

  test("this backend's shipped layer parses, and every tip has a picture", () => {
    const dir = notifications.PLATFORM_DIR;
    for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".json"))) {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      for (const e of data.tips || []) {
        assert.ok(e.uuid && e.label && e.type, `${name}: ${e.uuid}`);
        assert.ok(
          e.visual &&
            e.visual.mode === "screenshot" &&
            e.visual.file &&
            e.visual.alt,
          `${name}: ${e.uuid} needs a screenshot`,
        );
      }
    }
  });
});

// core.jobs: the person's own long-running jobs (haxtheweb/issues#3460)
describe("notifications: your jobs", () => {
  const jobs = require("../../src/lib/jobs.js");
  require("../../src/lib/jobKinds.js");

  test("a working job shows to the person who started it, and to no one else", async (t) => {
    useRoot(t);
    // started but not run: it stays working
    await jobs
      .jobsFor(HAXCMS)
      .start("site-download", { siteName: "ist256" }, "ada");
    const mine = await notifications.collectNotifications({
      HAXCMS,
      user: "ada",
      now: new Date(),
    });
    const job = mine.filter((i) => i.source === "core.jobs");
    assert.equal(job.length, 1);
    assert.equal(job[0].kind, "job");
    assert.equal(job[0].title, "Downloading a site");
    assert.equal(job[0].job.state, "working");
    assert.equal(job[0].counts, false, "a running job is not a count");
    assert.equal(job[0].dismiss, "never");
    assert.equal(job[0].toast, false);
    const theirs = await notifications.collectNotifications({
      HAXCMS,
      user: "bob",
      now: new Date(),
    });
    assert.equal(theirs.filter((i) => i.source === "core.jobs").length, 0);
  });

  test("a finished download is a ready item that toasts and links to the zip", () => {
    const item = notifications.normalizeItem(
      "core.jobs",
      notifications.jobItem({
        id: "job-0123456789abcdef0123",
        kind: "site-download",
        state: "done",
        result: { link: "/_published/ist256-abc.zip", name: "ist256.zip" },
      }),
    );
    assert.equal(item.id, "core.jobs/job-0123456789abcdef0123");
    assert.equal(item.title, "ist256.zip is ready");
    // a job that knows the site's title is named by it
    const titled = notifications.jobItem({
      id: "job-0123456789abcdef0123",
      kind: "site-download",
      state: "done",
      result: {
        link: "/_published/ist256-abc.zip",
        name: "ist256.zip",
        title: "IST 256",
      },
    });
    assert.equal(titled.title, "IST 256 is ready");
    assert.equal(titled.i18n.params.name, "IST 256");
    assert.equal(item.toast, true);
    assert.equal(item.dismiss, "forever");
    assert.equal(item.fingerprint, "done");
    assert.deepEqual(item.action, {
      type: "link",
      href: "/_published/ist256-abc.zip",
    });
    assert.deepEqual(item.i18n, {
      title: "jobSiteDownloadReady",
      description: "jobDownloadIt",
      params: { name: "ist256.zip" },
    });
  });

  test("a stopped download says why; cancelled jobs and unknown kinds say nothing", () => {
    const failed = notifications.jobItem({
      id: "job-0123456789abcdef0123",
      kind: "site-download",
      state: "failed",
      error: "This site could not be found.",
    });
    assert.equal(failed.severity, "error");
    assert.equal(failed.description, "This site could not be found.");
    assert.equal(failed.toast, true);
    assert.equal(
      notifications.jobItem({
        id: "job-1",
        kind: "site-download",
        state: "cancelled",
      }),
      null,
    );
    assert.equal(
      notifications.jobItem({
        id: "job-1",
        kind: "something-else",
        state: "done",
      }),
      null,
    );
  });

  test("a step shows what the job is doing, with its progress", () => {
    const item = notifications.normalizeItem(
      "core.jobs",
      notifications.jobItem({
        id: "job-0123456789abcdef0123",
        kind: "site-download",
        state: "working",
        step: "zip",
        progress: { done: 1, total: 4 },
      }),
    );
    assert.equal(item.description, "Zipping the site");
    assert.deepEqual(item.job, {
      state: "working",
      step: "Zipping the site",
      progress: 0.25,
    });
  });
});
