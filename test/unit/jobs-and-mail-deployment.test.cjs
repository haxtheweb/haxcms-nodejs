"use strict";

// Scheduled jobs (haxtheweb/issues#3581) and mail (haxtheweb/issues#3579) in
// each way haxcms-nodejs is deployed: many sites, one site on its own, HAXiam
// and embedded in another program (Make), with a real server in a process of
// its own whose clock and timer the test turns by hand. The server is never
// asked for a page, so how visitors reach it (a vanity domain, a sub-folder)
// only shows in the address links in email start with.
//
// One plugin's job sends an email with a link to a page in it, so what
// arrives shows that the job ran, in which site, and that mail went out with
// the right address. haxcms-php has the same in
// tests/Unit/JobsAndMailDeploymentTest.php.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const mail = require("../../src/lib/mail.js");
const pluginRecords = require("../../src/lib/plugins/pluginRecords.js");
const siteWriteLock = require("../../src/lib/siteWriteLock.js");
const { startSmtpServer } = require("../_helpers/smtp-server.cjs");

const CHILD = path.join(__dirname, "../_helpers/jobs-and-mail-child.cjs");
const CRON = path.join(__dirname, "../../src/runSchedules.js");
const HOUR = 3600000;

function writeSite(dir) {
  fs.mkdirSync(path.join(dir, "pages/child"), { recursive: true });
  fs.writeFileSync(path.join(dir, "pages/child/index.html"), "<p>Hi</p>");
  fs.writeFileSync(
    path.join(dir, "site.json"),
    JSON.stringify({
      id: "site-demo",
      title: "Demo",
      metadata: { site: { name: path.basename(dir) }, theme: {} },
      items: [
        {
          id: "item-child",
          title: "Child",
          slug: "two/child",
          location: "pages/child/index.html",
          order: 0,
          parent: null,
          indent: 0,
          metadata: {},
        },
      ],
    }),
  );
}

function writePlugin(dir) {
  fs.mkdirSync(path.join(dir, "src/nodejs"), { recursive: true });
  fs.mkdirSync(path.join(dir, "config"));
  fs.writeFileSync(
    path.join(dir, "plugin.yaml"),
    `specVersion: "0.1.0"
id: fx-post
uuid: 6b3f7f0c-6a51-4a55-9d0e-2f3f9a7c1e01
title: fx-post
description: A plugin for the deployment tests.
version: 0.1.0
runtimes: [nodejs]
entry: { nodejs: src/nodejs/index.js }
settings: config/settings.schema.json
capabilities: ["mail:send"]
schedules:
  - { id: breaks, cron: "0 * * * *", handler: breaks }
  - { id: post, cron: "0 * * * *", handler: post }
  - { id: slow, cron: "0 * * * *", handler: slow, timeout: 1000 }
`,
  );
  fs.writeFileSync(
    path.join(dir, "config/settings.schema.json"),
    '{"configure":[{"property":"notify","title":"Who","inputMethod":"textfield","x-mail-recipients":true}]}',
  );
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  // the slow job takes as long as HAX_TEST_SLOW says, or takes the process down
  fs.writeFileSync(
    path.join(dir, "src/nodejs/index.js"),
    `export default {
  async post(ctx) {
    await ctx.mail.send({ to: { setting: "notify" }, subject: "From " + ctx.site.id, text: await ctx.mail.link("two/child") });
  },
  async breaks() { throw new Error("no luck"); },
  async slow() {
    if (process.env.HAX_TEST_SLOW === "dies") process.exit(9);
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.HAX_TEST_SLOW || 0)));
  },
};
`,
  );
}

/** A deployment of a kind: its folder, and how its site's jobs' keys start. */
function layout(t, kind) {
  const base = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-jobs-mail-")),
  );
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  writePlugin(path.join(base, "plugins/fx-post"));
  const home = path.join(base, "home");
  const root = path.join(base, "demo");
  fs.mkdirSync(home);
  const one = kind === "one site";
  const site = one ? root : path.join(root, "_sites/demo");
  writeSite(site);
  if (!one) {
    fs.mkdirSync(path.join(root, "_config"));
    fs.writeFileSync(path.join(root, "_config/.isHAXcmsConfig"), "");
    fs.writeFileSync(
      path.join(root, "_config/config.json"),
      JSON.stringify(kind === "HAXiam" ? { iam: true } : {}),
    );
  }
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PORT: "0",
    TZ: "UTC",
    NODE_ENV: "",
    VERCEL_ENV: "",
    HAXCMS_ROOT: one ? "" : root + "/",
    HAXCMS_PLUGIN_DIRS: path.join(base, "plugins"),
    HAXCMS_EMBEDDED: kind === "embedded" ? "1" : "",
  };
  return {
    root,
    env,
    one,
    site,
    job: one ? "site:fx-post:" : "site/demo:fx-post:",
  };
}

/** Start the server; ask({do}) answers what is known after it. */
async function start(t, at, more = {}) {
  const child = spawn(process.execPath, [CHILD], {
    cwd: at.root,
    env: { ...at.env, ...more },
  });
  t.after(() => child.kill("SIGKILL"));
  let errors = "";
  child.stderr.on("data", (d) => (errors += d));
  const lines = readline
    .createInterface({ input: child.stdout })
    [Symbol.asyncIterator]();
  const answer = async () => {
    for (;;) {
      const { value, done } = await lines.next();
      if (done) {
        return { gone: true, errors };
      }
      if (value.startsWith("ANSWER ")) {
        return JSON.parse(value.slice(7));
      }
    }
  };
  const first = await answer();
  assert.ok(!first.gone, errors);
  const ask = (what) => {
    child.stdin.write(JSON.stringify(what) + "\n");
    return answer();
  };
  return {
    first,
    ask,
    tick: () => ask({ do: "tick" }),
    later: async (ms) => {
      await ask({ do: "later", ms });
      return ask({ do: "tick" });
    },
  };
}

/** Whom the plugin writes to, and the mail server unless there is none. */
async function setUp(at, configDirectory, server, address) {
  await pluginRecords.saveSettings(
    configDirectory,
    at.one ? null : { siteDirectory: at.site, id: "site-demo" },
    "fx-post",
    { notify: "ada@example.edu" },
  );
  if (server) {
    await mail.saveSettings(
      { configDirectory },
      {
        host: "127.0.0.1",
        port: server.port,
        security: "none",
        username: "",
        password: "",
        fromAddress: "hax@example.edu",
        fromName: "HAX",
        replyTo: "",
        address,
      },
    );
  }
}

async function cron(at, more = {}) {
  const child = spawn(process.execPath, [CRON, "--json"], {
    cwd: at.root,
    env: { ...at.env, ...more },
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  let errors = "";
  child.stderr.on("data", (d) => (errors += d));
  const code = await new Promise((resolve) => child.on("close", resolve));
  const line = out.trim().split("\n").at(-1);
  return { code, errors, ...(line.startsWith("{") ? JSON.parse(line) : {}) };
}

/** Everything due at once, in what a stopped HAXcms kept. */
function makeDue(configDirectory, keys) {
  const file = path.join(configDirectory, "schedules/state.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const [key, job] of Object.entries(state.jobs)) {
    job.next = keys.includes(key) ? 1000 : state.plannedAt + 2 * HOUR;
  }
  fs.writeFileSync(file, JSON.stringify(state));
  fs.writeFileSync(
    path.join(configDirectory, "schedules/due.json"),
    '{"at":1000}',
  );
}

const linkIn = (message) => /^https:\S+$/m.exec(message.raw)[0];

for (const [name, kind, address, link] of [
  [
    "many sites",
    "many sites",
    "https://hax.example.edu/",
    "https://hax.example.edu/_sites/demo/two/child",
  ],
  [
    "many sites in a sub-folder",
    "many sites",
    "https://example.edu/hax/",
    "https://example.edu/hax/_sites/demo/two/child",
  ],
  [
    "one site on its own domain",
    "one site",
    "https://vanity.example.edu/",
    "https://vanity.example.edu/two/child",
  ],
  [
    "one site in a sub-folder",
    "one site",
    "https://example.edu/courses/odl/",
    "https://example.edu/courses/odl/two/child",
  ],
]) {
  test(`${name}: the server runs what is due, once, and its mail has the right address`, async (t) => {
    const at = layout(t, kind);
    const server = await startSmtpServer();
    t.after(() => server.close());
    const hax = await start(t, at);
    assert.equal(hax.first.timers, 1);
    await setUp(at, hax.first.configDirectory, server, address);

    // the jobs are found, and wait for their time
    let now = await hax.tick();
    const keys = ["breaks", "post", "slow"].map((id) => at.job + id);
    assert.deepEqual(Object.keys(now.jobs).sort(), keys);
    assert.ok(Object.values(now.jobs).every((job) => job.last === undefined));

    // five hours away: each runs once, and the one that fails stops no other
    now = await hax.later(5 * HOUR);
    assert.equal(server.messages.length, 1);
    assert.equal(linkIn(server.messages[0]), link);
    assert.match(server.messages[0].raw, /^Subject: From site-demo$/m);
    assert.equal(now.jobs[at.job + "post"].ok, true);
    assert.equal(now.jobs[at.job + "breaks"].error, "no luck");
    now = await hax.later(60000);
    assert.equal(server.messages.length, 1);
    assert.equal(now.jobs[at.job + "breaks"].fails, 1);
    now = await hax.later(6 * 60000);
    assert.equal(now.jobs[at.job + "breaks"].fails, 2);

    // nothing of it is in the site, so no copy of the site carries it
    assert.equal(fs.existsSync(path.join(at.site, "schedules")), false);
  });
}

for (const kind of ["many sites", "one site"]) {
  test(`${kind}: mail waits for a server that is away, then goes out once`, async (t) => {
    const at = layout(t, kind);
    let server = await startSmtpServer();
    const hax = await start(t, at);
    await setUp(at, hax.first.configDirectory, server, "https://a.example/");
    const { port } = server;
    await server.close();
    await hax.tick();
    let now = await hax.later(HOUR);
    assert.equal(now.waiting, true);
    assert.equal(now.jobs[at.job + "post"].ok, true, "the job itself is fine");

    server = await startSmtpServer({ port });
    t.after(() => server.close());
    await hax.later(60000);
    now = await hax.later(6 * 60000);
    assert.equal(server.messages.length, 1);
    assert.equal(now.waiting, false);
    assert.equal(now.jobs["core:mail"], undefined);
  });

  test(`${kind}: a job over its time fails, and the rest run`, async (t) => {
    const at = layout(t, kind);
    const server = await startSmtpServer();
    t.after(() => server.close());
    const hax = await start(t, at, { HAX_TEST_SLOW: "3000" });
    await setUp(at, hax.first.configDirectory, server, "https://a.example/");
    await hax.tick();
    await hax.later(HOUR);
    const now = await hax.later(2 * 60000);
    assert.equal(now.jobs[at.job + "slow"].error, "took over 1000 ms");
    assert.equal(server.messages.length, 1);
  });

  test(`${kind}: a server that died in a job counts it as failed and runs the rest`, async (t) => {
    const at = layout(t, kind);
    const server = await startSmtpServer();
    t.after(() => server.close());
    const first = await start(t, at, { HAX_TEST_SLOW: "dies" });
    const config = first.first.configDirectory;
    await setUp(at, config, server, "https://a.example/");
    await first.tick();
    makeDue(config, [at.job + "slow"]);
    assert.equal((await first.tick()).gone, true);

    makeDue(config, [at.job + "post"]);
    // started again a while later, so what the dead one held is let go
    const again = await start(t, at, { HAX_TEST_LATER: String(10 * 60000) });
    const now = await again.tick();
    const slow = now.jobs[at.job + "slow"];
    assert.equal(slow.error, "stopped before it finished");
    assert.equal(slow.fails, 1);
    assert.equal(now.jobs[at.job + "post"].ok, true);
    assert.equal(server.messages.length, 1);
  });

  test(`${kind}: cron runs what is due, and leaves while the server is at it`, async (t) => {
    const at = layout(t, kind);
    const server = await startSmtpServer();
    t.after(() => server.close());
    const hax = await start(t, at);
    const config = hax.first.configDirectory;
    await setUp(at, config, server, "https://a.example/");
    await hax.tick();
    makeDue(config, [at.job + "post"]);
    await siteWriteLock.fileTransaction(
      path.join(config, "schedules/run.lock"),
      async () => {
        const out = await cron(at);
        assert.deepEqual([out.code, out.ran], [0, []], out.errors);
      },
    );
    assert.equal(server.messages.length, 0);
    makeDue(config, [at.job + "post"]);
    const out = await cron(at);
    assert.deepEqual([out.code, out.ran], [0, [at.job + "post"]], out.errors);
    assert.equal(server.messages.length, 1);
    assert.deepEqual((await cron(at)).ran, []);
  });

  test(`${kind}: without a mail server the job is fine, and nothing is sent or kept`, async (t) => {
    const at = layout(t, kind);
    const hax = await start(t, at);
    await setUp(at, hax.first.configDirectory);
    await hax.tick();
    const now = await hax.later(HOUR);
    assert.equal(now.jobs[at.job + "post"].ok, true);
    assert.equal(now.waiting, false);
    assert.equal(now.jobs["core:mail"], undefined);
  });
}

for (const kind of ["many sites", "one site"]) {
  test(`${kind}: the jobs of the plugins HAXcms ships do their work`, async (t) => {
    const at = layout(t, kind);
    at.env.HAXCMS_PLUGIN_DIRS = "";
    const { configDirectory: config } = (await start(t, at)).first;
    const site = { siteDirectory: at.site, id: "site-demo" };
    const scope = at.one ? null : site;
    await pluginRecords.markEnabled(config, null, "log");
    await pluginRecords.saveSettings(config, null, "log", { maxEntries: 1 });
    for (const id of ["views", "forms", "page-feedback", "publish-scheduler"]) {
      await pluginRecords.markEnabled(config, scope, id);
    }
    await pluginRecords.saveSettings(config, scope, "page-feedback", {
      retentionDays: 30,
    });
    const put = (file, value) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
      return () => JSON.parse(fs.readFileSync(file, "utf8"));
    };
    const old = Date.now() - 40 * 24 * HOUR;
    const entry = {
      time: null,
      level: "warn",
      plugin: "core",
      scope: "system",
    };
    const log = put(path.join(config, "systemData/log/entries.json"), {
      next: 3,
      items: [
        { ...entry, id: 1, message: "old" },
        { ...entry, id: 2, message: "new" },
      ],
    });
    const data = pluginRecords.siteDataDirectory(config, site);
    const feedback = put(path.join(data, "page-feedback/feedback.json"), [
      { id: 1, ts: old, page: "item-child", helpful: true },
      { id: 2, ts: Date.now(), page: "item-child", helpful: true },
    ]);
    const form = "aaaaaaaa-0000-4000-8000-00000000000a";
    put(path.join(at.site, "_config/data/forms/forms.json"), {
      form: {
        [form]: {
          uuid: form,
          title: "Shirts",
          keepDays: 30,
          fields: [{ name: "f1", label: "Size", type: "text" }],
          next: 2,
        },
      },
    });
    const sent = { form, page: "", pageTitle: "", values: { f1: "M" } };
    const answers = put(path.join(data, "forms/submissions.json"), [
      { ...sent, id: "s1", at: new Date(old).toISOString() },
      { ...sent, id: "s2", at: new Date().toISOString() },
    ]);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(at.site, "site.json"), "utf8"),
    );
    manifest.items[0].metadata = {
      published: false,
      plugins: { "publish-scheduler": { publishAt: "2026-01-01T00:00:00Z" } },
    };
    const saved = put(path.join(at.site, "site.json"), manifest);

    const first = await cron(at);
    assert.equal(first.code, 0, first.errors);
    const prefix = at.one ? "site:" : "site/demo:";
    const keys = [
      prefix + "log:rotate",
      prefix + "forms:prune",
      prefix + "page-feedback:prune",
      prefix + "publish-scheduler:publish",
    ];
    makeDue(config, keys);
    const out = await cron(at);
    assert.deepEqual(out.ran.sort(), keys.sort(), out.errors);
    assert.deepEqual(
      log().items.map((x) => x.message),
      ["new"],
    );
    assert.deepEqual(
      feedback().map((x) => x.id),
      [2],
    );
    assert.deepEqual(
      answers().map((x) => x.id),
      ["s2"],
    );
    const { published, plugins } = saved().items[0].metadata;
    assert.equal(published, true);
    assert.ok(!plugins || !(plugins["publish-scheduler"] || {}).publishAt);
  });
}

for (const kind of ["many sites", "one site"]) {
  test(`${kind}: mail goes out through the plugin an administrator picked`, async (t) => {
    const at = layout(t, kind);
    // a plugin that sends: it writes what it is given to a file
    const dir = path.join(at.env.HAXCMS_PLUGIN_DIRS, "fx-service");
    fs.mkdirSync(path.join(dir, "src/nodejs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
    fs.writeFileSync(
      path.join(dir, "plugin.yaml"),
      `specVersion: "0.1.0"
id: fx-service
uuid: 2c0a3b52-52d5-4d8f-9a53-0a3f1a4c7d21
title: fx-service
description: Sends mail in the deployment tests.
version: 0.1.0
runtimes: [nodejs]
entry: { nodejs: src/nodejs/index.js }
implements: [mail.transport]
`,
    );
    fs.writeFileSync(
      path.join(dir, "src/nodejs/index.js"),
      `import { appendFileSync } from "node:fs";
export default { contracts: { "mail.transport": { async send(ctx, message) {
  appendFileSync(process.env.HAX_TEST_SENT, JSON.stringify(message) + "\\n");
  return { ok: true };
} } } };
`,
    );
    const file = path.join(at.env.HOME, "sent");
    const server = await startSmtpServer();
    t.after(() => server.close());
    const hax = await start(t, at, { HAX_TEST_SENT: file });
    const config = hax.first.configDirectory;
    await setUp(at, config, server, "https://a.example/hax/");
    await mail.saveSettings(
      { configDirectory: config },
      {
        ...mail.readSettings({ configDirectory: config }),
        transport: "fx-service",
      },
    );
    await hax.tick();
    await hax.later(HOUR);
    const sent = fs.readFileSync(file, "utf8").trim().split("\n");
    assert.equal(sent.length, 1);
    const message = JSON.parse(sent[0]);
    assert.equal(message.to, "ada@example.edu");
    assert.equal(
      message.text.trim(),
      `https://a.example/hax/${at.one ? "" : "_sites/demo/"}two/child`,
    );
    assert.equal(server.messages.length, 0);
  });
}

test("HAXiam: only cron runs jobs, and no mail goes through a server someone saved", async (t) => {
  const at = layout(t, "HAXiam");
  const server = await startSmtpServer();
  t.after(() => server.close());
  const hax = await start(t, at);
  const config = hax.first.configDirectory;
  assert.equal(hax.first.timers, 0);
  await setUp(at, config, server, "https://a.example/");
  assert.equal((await hax.later(HOUR)).planned, false);
  assert.equal((await cron(at)).code, 0);
  makeDue(config, [at.job + "post"]);
  assert.deepEqual((await cron(at)).ran, [at.job + "post"]);
  assert.equal(server.messages.length, 0);
});

test("embedded, as in Make: nothing runs on its own", async (t) => {
  const at = layout(t, "embedded");
  const hax = await start(t, at);
  assert.deepEqual([hax.first.port, hax.first.timers], [null, 0]);
  assert.equal((await hax.later(HOUR)).planned, false);
});
