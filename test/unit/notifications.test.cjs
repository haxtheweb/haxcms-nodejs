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
const pageCheckStatus = require("../../src/lib/pageCheckStatus.js");
const notifications = require("../../src/lib/notifications.js");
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
  t.after(() => {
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

describe("notification sources", () => {
  test("a plugin adds items through the hook; core ids are reserved", async (t) => {
    useRoot(t, { whatsNew: false, tips: false });
    notifications.registerNotificationSource("log", () => [
      {
        id: "errors",
        severity: "warning",
        title: "100 errors in the last 24 hours",
        action: { type: "link", href: "/x/admin/log" },
      },
    ]);
    t.after(() => notifications.unregisterNotificationSource("log"));
    assert.throws(() =>
      notifications.registerNotificationSource("core.page-check", () => []),
    );
    const items = await notifications.collectNotifications(ctx());
    assert.deepEqual(
      items.map((i) => i.id),
      ["log/errors"],
    );
  });

  test("a broken source costs only its own items", async (t) => {
    useRoot(t, { whatsNew: false, tips: false });
    notifications.registerNotificationSource("broken", () => {
      throw new Error("boom");
    });
    notifications.registerNotificationSource("fine", () => [
      { id: "ok", title: "Still here" },
    ]);
    t.after(() => {
      notifications.unregisterNotificationSource("broken");
      notifications.unregisterNotificationSource("fine");
    });
    const items = await notifications.collectNotifications(ctx());
    assert.deepEqual(
      items.map((i) => i.id),
      ["fine/ok"],
    );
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
    assert.equal(res.body.data.items.length, 2);
    assert.ok(["t-1", "t-2"].includes(res.body.data.today));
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
