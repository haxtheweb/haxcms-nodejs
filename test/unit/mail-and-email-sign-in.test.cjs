"use strict";

// mail: the SMTP server, an account's email address, and sign-in links sent
// to it (haxtheweb/issues#3579, haxtheweb/issues#3335)
//
// src/lib/mail.js, src/lib/accountEmail.js and their routes. This pins:
//   - nothing is sent until it is set up; setting it up needs a fresh
//     sign-in check; the password is never sent back and never follows to
//     another server or over a connection that is not encrypted
//   - no header can be added; links start with the saved address
//   - an address counts only once its code came back, within five tries
//   - asking for a link always gets the same answer, never the link, and is
//     limited; the link signs in and lets a new password be set
//   - what plugins send goes out after the answer, is limited apart from
//     HAXcms's own mail, and links to the site on this install
//   - none of it exists on HAXiam or where the server runs without sign-in
//
// Parity: haxcms-php carries a test under the same name for the same rules.
// CommonJS, globalThis, node:test + node:assert/strict.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const accountEmail = require("../../src/lib/accountEmail.js");
const magicLinks = require("../../src/lib/magicLinks.js");
const mail = require("../../src/lib/mail.js");
const notifications = require("../../src/lib/notifications.js");
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const reauthentication = require("../../src/lib/reauthentication.js");
const accountRoutes = require("../../src/systemRoutes/v1/routes/account.js");
const scheduler = require("../../src/lib/scheduler.js");
const mailRoutes = require("../../src/systemRoutes/v1/routes/mail.js");
const magicLinkRoute = require("../../src/systemRoutes/v1/routes/magicLink.js");
const {
  buildConnectionSettings,
} = require("../../src/systemRoutes/v1/routes/connectionSettings.js");
const { startSmtpServer } = require("../_helpers/smtp-server.cjs");

const USER = "owner";
const HOST = "hax.example.test";
const SECRET = crypto.randomBytes(9).toString("hex");
const SETTINGS = {
  host: "smtp.example.test",
  port: 587,
  security: "starttls",
  username: "mailer",
  password: SECRET,
  fromAddress: "hax@example.test",
  fromName: "Our HAX",
  address: "https://hax.example.test/web/",
};
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-mail-"));
let counter = 0;

test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    cookies: [],
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      return this;
    },
    end() {},
    set() {},
    setHeader() {},
    cookie(name, value) {
      this.cookies.push(value);
    },
  };
}

/** @returns {Array} the messages that would have been sent */
function setup(t, opts = {}) {
  counter += 1;
  const configDirectory = path.join(tempRoot, "config-" + counter);
  fs.mkdirSync(configDirectory);
  const original = {};
  for (const key of [
    "configDirectory",
    "config",
    "HAXCMS_DISABLE_JWT_CHECKS",
    "user",
    "superUser",
  ]) {
    original[key] = HAXCMS[key];
  }
  const record = { name: USER, password: HAXCMS.hashPassword(SECRET) };
  Object.assign(HAXCMS, {
    configDirectory: configDirectory,
    config: Object.assign({}, original.config, {
      iam: !!opts.haxiam,
      deploymentProfile: opts.haxiam ? "haxiam-managed" : "",
      security: { magicLink: { enabled: opts.links !== false } },
    }),
    HAXCMS_DISABLE_JWT_CHECKS: !!opts.noLogin,
    user: record,
    superUser: Object.assign({}, record),
  });
  t.mock.method(HAXCMS, "isProductionRuntime", () => false);
  t.mock.method(console, "error", () => {});
  const sent = [];
  mail.captureMail(
    opts.real
      ? null
      : async (message, settings) => {
          if (opts.fail) {
            throw opts.fail;
          }
          sent.push(Object.assign({ settings: settings }, message));
        },
  );
  t.after(() => {
    mail.captureMail(null);
    Object.assign(HAXCMS, original);
  });
  return sent;
}

function request(body = {}, scope = "") {
  return {
    ip: "198.51.100.9",
    protocol: "https",
    headers: Object.assign(
      {
        host: HOST,
        accept: "application/json",
        authorization: "Bearer " + HAXCMS.getJWT(USER),
        "x-haxcms-user-token": HAXCMS.getRequestToken(USER),
      },
      scope
        ? {
            "x-haxcms-reauthentication": reauthentication.issue(
              HAXCMS,
              USER,
              scope,
            ).nonce,
          }
        : {},
    ),
    cookies: {},
    query: {},
    body: body,
  };
}

async function call(route, req) {
  const res = fakeRes();
  await route(req, res);
  return res;
}

const save = (settings, scope = "system.mail") =>
  call(mailRoutes.saveMail, request({ mailSettings: settings }, scope));

const codeIn = (message) => /^[0-9]{6}$/m.exec(message.text)[0];

async function confirmEmail(sent, email = "me@example.test") {
  const asked = await call(
    accountRoutes.setEmail,
    request({ email: email }, "user.email"),
  );
  assert.equal(asked.statusCode, 200, JSON.stringify(asked.body));
  const done = await call(
    accountRoutes.verifyEmail,
    request({ code: codeIn(sent.at(-1)) }),
  );
  assert.equal(done.statusCode, 200, JSON.stringify(done.body));
  return done.body.data;
}

const ask = (username) =>
  call(mailRoutes.requestMagicLink, {
    ip: "198.51.100.9",
    protocol: "https",
    headers: { host: HOST },
    body: { username: username },
  });

describe("mail settings", () => {
  test("need a fresh sign-in check and never give the password back", async (t) => {
    setup(t);
    const before = await call(mailRoutes.getMail, request());
    assert.equal(before.body.data.ready, false);
    const none = await save(SETTINGS, "");
    assert.equal(none.statusCode, 403);
    assert.equal(none.body.data.scope, "system.mail");
    const done = await save(SETTINGS);
    assert.equal(done.statusCode, 200, JSON.stringify(done.body));
    assert.equal(done.body.data.ready, true);
    assert.equal(done.body.data.hasPassword, true);
    assert.equal(JSON.stringify(done.body).includes(SECRET), false);
    const file = path.join(HAXCMS.configDirectory, "settings", "mailKeys.json");
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).password, SECRET);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o077, 0);
    }
    const off = await call(mailRoutes.removeMail, request({}, "system.mail"));
    assert.equal(off.body.data.ready, false);
    assert.equal(fs.readFileSync(file, "utf8").includes(SECRET), false);
  });

  test("the password stays with the server it was entered for", async (t) => {
    setup(t);
    await save(SETTINGS);
    const { password, ...rest } = SETTINGS;
    assert.equal((await save({ ...rest, fromName: "New" })).statusCode, 200);
    assert.equal(mail.readSettings(HAXCMS).password, password);
    for (const change of [
      { host: "evil.example.test" },
      { port: 2525 },
      { username: "someone" },
    ]) {
      const res = await save({ ...rest, ...change });
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.data.field, "password");
    }
  });

  test("say which field is wrong", async (t) => {
    setup(t);
    const wrong = {
      host: ["", "a b", "http://x", "x\r\ny", "-x"],
      port: [0, 70000, "x"],
      security: ["", "ssl"],
      fromAddress: ["", "x", "a@b", "a@b.test\nBcc: c@d.test", "A <a@b.test>"],
      fromName: ["x\r\nBcc: c@d.test", "a".repeat(121), 5],
      replyTo: ["x"],
      address: [
        "",
        "x",
        "ftp://a.test",
        "https://a:b@c.test",
        "https://a.test/?x",
      ],
    };
    for (const [field, values] of Object.entries(wrong)) {
      for (const value of values) {
        const res = await save({ ...SETTINGS, [field]: value });
        assert.equal(res.statusCode, 400, field + ": " + value);
        assert.equal(res.body.data.field, field, field + ": " + value);
      }
    }
    const open = await save({ ...SETTINGS, security: "none" });
    assert.equal(open.body.data.field, "security", "no password in the clear");
    assert.equal(
      (await save({ ...SETTINGS, security: "none", username: "" })).statusCode,
      200,
      "a relay that asks for none",
    );
  });

  test("a test goes to a saved address, whatever the request says", async (t) => {
    const sent = setup(t);
    const early = await call(mailRoutes.testMail, request());
    assert.equal(early.statusCode, 409);
    await save(SETTINGS);
    const done = await call(
      mailRoutes.testMail,
      request({ to: "x@example.test" }),
    );
    assert.equal(done.body.data.sentTo, SETTINGS.fromAddress);
    assert.equal(sent[0].to.address, SETTINGS.fromAddress);
    assert.deepEqual(sent[0].from, {
      name: "Our HAX",
      address: SETTINGS.fromAddress,
    });
    assert.equal(sent[0].subject, "Test message from hax.example.test/web");
  });

  test("a failure is told apart without the server's own words", async (t) => {
    for (const [code, message] of [
      ["EAUTH", /user name or password/],
      ["ETLS", /secure connection/],
      ["EENVELOPE", /refused the message/],
      ["ECONNECTION", /could not be reached/],
    ]) {
      setup(t, { fail: Object.assign(new Error("private words"), { code }) });
      await save(SETTINGS);
      const res = await call(mailRoutes.testMail, request());
      assert.equal(res.statusCode, 502);
      assert.match(res.body.data.message, message);
      assert.equal(JSON.stringify(res.body).includes("private"), false);
    }
  });

  test("sending is limited per recipient, and the log names nobody", async (t) => {
    const sent = setup(t);
    await save(SETTINGS);
    for (const status of [200, 200, 200, 429]) {
      const res = await call(mailRoutes.testMail, request());
      assert.equal(res.statusCode, status);
    }
    assert.equal(sent.length, 3);
    const log = fs.readFileSync(mail.getLogPath(HAXCMS), "utf8");
    assert.equal(log.includes("example"), false);
    fs.writeFileSync(mail.getLogPath(HAXCMS), "{");
    assert.equal((await mail.send(HAXCMS, "test", "z@z.test")).reason, "limit");
  });
});

describe("what plugins send", () => {
  const note = (change = {}) =>
    Object.assign(
      {
        plugin: "forms",
        to: "ada@example.test",
        subject: "New submission: <Contact>",
        text: 'Someone sent "Contact".\nhttps://hax.example.test/a?b=1&c=2\n\nTo read it:\n\nSee https://hax.example.test',
        replyTo: "",
      },
      change,
    );

  test("goes out after the answer, as text and as escaped HTML", async (t) => {
    const sent = setup(t);
    await save(SETTINGS);
    mail.sendLater(HAXCMS, note());
    mail.sendLater(HAXCMS, note({ replyTo: "ann@example.test" }));
    assert.equal(sent.length, 0);
    await mail.whenSent();
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0].from, {
      name: "Our HAX",
      address: "hax@example.test",
    });
    assert.equal(sent[0].to.address, "ada@example.test");
    assert.equal(sent[0].replyTo, undefined);
    assert.equal(sent[1].replyTo, "ann@example.test");
    assert.equal(sent[0].text, note().text + "\n");
    assert.match(sent[0].html, /<title>New submission: &lt;Contact&gt;</);
    assert.ok(
      sent[0].html.includes(
        '<p>Someone sent &quot;Contact&quot;.<br><a href="https://hax.example.test/a?b=1&amp;c=2">https://hax.example.test/a?b=1&amp;c=2</a></p><p>To read it:</p><p>See https://hax.example.test</p>',
      ),
      sent[0].html,
    );
  });

  test("is counted apart: sign-in mail always has its own room", async (t) => {
    const sent = setup(t);
    await save(SETTINGS);
    for (let i = 0; i < 11; i++) {
      mail.sendLater(HAXCMS, note());
    }
    await mail.whenSent();
    assert.equal(sent.length, 10);
    for (let i = 0; i < 51; i++) {
      mail.sendLater(HAXCMS, note({ to: `p${i}@example.test` }));
    }
    await mail.whenSent();
    assert.equal(sent.length, 60);
    const own = await mail.send(HAXCMS, "test", "ada@example.test");
    assert.deepEqual(own, { ok: true, reason: "" });
    const log = fs.readFileSync(mail.getLogPath(HAXCMS), "utf8");
    assert.equal(log.includes("example"), false);
  });

  test("a server that is not there is tried once, and nothing throws", async (t) => {
    setup(t);
    await save(SETTINGS);
    let tries = 0;
    mail.captureMail(async () => {
      tries += 1;
      throw Object.assign(new Error("no"), { code: "ECONNECTION" });
    });
    mail.sendLater(HAXCMS, note());
    mail.sendLater(HAXCMS, note({ to: "b@example.test" }));
    await mail.whenSent();
    assert.equal(tries, 1);
    mail.sendLater(HAXCMS, note());
    await mail.whenSent();
    assert.equal(tries, 2);
  });

  // what the scheduler does, and when; and what waits
  const waiting = () => {
    const folder = path.join(HAXCMS.configDirectory, "settings", "mailQueue");
    return fs.existsSync(folder) ? fs.readdirSync(folder) : [];
  };
  const runAt = (now) =>
    scheduler.runDue(HAXCMS, { clock: () => now, plan: true });
  const MINUTE = 60000;

  test("a server that is not there is asked again until it is, and nothing is lost", async (t) => {
    const sent = setup(t);
    await save(SETTINGS);
    let down = true;
    let tries = 0;
    mail.captureMail(async (message) => {
      tries += 1;
      if (down) {
        throw Object.assign(new Error("no"), { code: "ECONNECTION" });
      }
      sent.push(message);
    });
    assert.equal(mail.hasQueued(HAXCMS), false);
    mail.sendLater(HAXCMS, note());
    mail.sendLater(HAXCMS, note({ to: "b@example.test", language: "de" }));
    await mail.whenSent();
    const start = Date.now();
    assert.equal(waiting().length, 2);
    const file = path.join(
      HAXCMS.configDirectory,
      "settings/mailQueue",
      waiting()[0],
    );
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);

    await runAt(start);
    const job = () =>
      scheduler.status(HAXCMS).jobs.find((j) => j.key === "core:mail");
    assert.ok(job().next - start <= 5 * MINUTE);
    let at = job().next;
    let r = await runAt(at);
    assert.deepEqual(r.failed, ["core:mail"]);
    assert.equal(tries, 2, "once for all that wait");
    assert.equal(job().error, "the mail server could not be reached");
    assert.equal(job().next, at + 5 * MINUTE);
    at = job().next;
    await runAt(at);
    assert.equal(job().next, at + 15 * MINUTE);
    down = false;
    r = await runAt(job().next);
    assert.deepEqual(r.ran, ["core:mail"]);
    assert.deepEqual(
      sent.map((m) => m.to.address),
      ["ada@example.test", "b@example.test"],
    );
    assert.match(sent[1].html, /lang="de"/);
    // nothing waits, so there is no job either
    assert.deepEqual(waiting(), []);
    assert.equal(job(), undefined);
  });

  test("what waits is over after three days, and gone when mail is turned off", async (t) => {
    setup(t);
    await save(SETTINGS);
    mail.captureMail(async () => {
      throw Object.assign(new Error("no"), { code: "EAUTH" });
    });
    mail.sendLater(HAXCMS, note());
    await mail.whenSent();
    const start = Date.now();
    await assert.rejects(
      mail.sendQueued(HAXCMS, start + 71 * 60 * MINUTE),
      /refused the user name or password/,
    );
    assert.equal(waiting().length, 1);
    await mail.sendQueued(HAXCMS, start + 73 * 60 * MINUTE);
    assert.deepEqual(waiting(), []);
    mail.sendLater(HAXCMS, note());
    await mail.whenSent();
    assert.equal(waiting().length, 1);
    await call(mailRoutes.removeMail, request({}, "system.mail"));
    assert.deepEqual(waiting(), []);
  });

  test("a mailbox that says not now waits on its own; one that says no does not", async (t) => {
    const sent = setup(t);
    await save(SETTINGS);
    let full = true;
    mail.captureMail(async (message) => {
      const to = message.to.address;
      if (to === "gone@example.test" || (full && to === "full@example.test")) {
        throw Object.assign(new Error("no"), {
          code: "EENVELOPE",
          responseCode: to === "gone@example.test" ? 550 : 452,
        });
      }
      sent.push(to);
    });
    for (const to of ["full", "gone", "ada"]) {
      mail.sendLater(HAXCMS, note({ to: `${to}@example.test` }));
    }
    await mail.whenSent();
    const now = Date.now();
    assert.deepEqual([sent, waiting().length], [["ada@example.test"], 1]);
    await mail.sendQueued(HAXCMS, now);
    full = false;
    await mail.sendQueued(HAXCMS, now + 4 * MINUTE);
    assert.equal(sent.length, 1, "it is not asked before its time");
    await mail.sendQueued(HAXCMS, now + 5 * MINUTE);
    assert.deepEqual(sent, ["ada@example.test", "full@example.test"]);
    assert.deepEqual(waiting(), []);
  });

  test("what is over the limit waits for its turn, up to 200 messages", async (t) => {
    const sent = setup(t);
    await save(SETTINGS);
    for (let i = 0; i < 12; i++) {
      mail.sendLater(HAXCMS, note());
    }
    await mail.whenSent();
    assert.deepEqual([sent.length, waiting().length], [10, 2]);
    await mail.sendQueued(HAXCMS);
    assert.equal(waiting().length, 2);
    fs.rmSync(mail.getLogPath(HAXCMS));
    await mail.sendQueued(HAXCMS);
    assert.deepEqual([sent.length, waiting().length], [12, 0]);
    mail.captureMail(async () => {
      throw Object.assign(new Error("no"), { code: "ECONNECTION" });
    });
    for (let i = 0; i < 205; i++) {
      mail.sendLater(HAXCMS, note({ subject: `n${i}` }));
    }
    await mail.whenSent();
    assert.equal(waiting().length, 200);
  });

  test("a wrong address or a line break is never sent", async (t) => {
    const sent = setup(t);
    await save(SETTINGS);
    mail.sendLater(HAXCMS, note({ to: "ada@example.test\nBcc: e@e.test" }));
    mail.sendLater(HAXCMS, note({ replyTo: "a@b.test\r\nBcc: e@e.test" }));
    mail.sendLater(HAXCMS, note({ subject: "Hi\r\nBcc: e@e.test" }));
    await mail.whenSent();
    assert.equal(sent.length, 0);
  });

  test("links start with the saved address, with the site's folder where there are several", async (t) => {
    setup(t);
    const was = [HAXCMS.runtimeServerMode, HAXCMS.sitesDirectory];
    t.after(() => {
      [HAXCMS.runtimeServerMode, HAXCMS.sitesDirectory] = was;
    });
    HAXCMS.sitesDirectory = "_sites";
    assert.equal(mail.siteAddress(HAXCMS, "club"), "");
    await save(SETTINGS);
    HAXCMS.runtimeServerMode = "multisite";
    assert.equal(
      mail.siteAddress(HAXCMS, "club"),
      "https://hax.example.test/web/_sites/club/",
    );
    assert.equal(mail.siteAddress(HAXCMS, null), SETTINGS.address);
    HAXCMS.runtimeServerMode = "single-site";
    assert.equal(mail.siteAddress(HAXCMS, "club"), SETTINGS.address);
  });

  test("a site's plugin sends through the install's server, and not on HAXiam", async (t) => {
    const sent = setup(t);
    await save(SETTINGS);
    const { HaxcmsPluginHost } = await import(
      "../../src/lib/plugins/HaxcmsPluginHost.mjs"
    );
    const dir = path.join(
      __dirname,
      "../../src/lib/plugins/spec/conformance/fixtures/fx-mail",
    );
    const host = new HaxcmsPluginHost({
      site: null,
      root: path.join(tempRoot, "host-" + counter),
      version: "26.10.1",
      mail: pluginSystem.mailService(),
    });
    await host.load([dir], {
      settings: { "fx-mail": { notify: "ada@example.test" } },
    });
    const post = () =>
      host.call("fxMailSend", {
        params: {},
        query: {},
        headers: {},
        body: {
          message: { to: { setting: "notify" }, subject: "Hi", text: "Hi" },
        },
      });
    assert.deepEqual((await post()).body, { queued: 1 });
    await mail.whenSent();
    assert.equal(sent.length, 1);
    HAXCMS.config = Object.assign({}, HAXCMS.config, { iam: true });
    assert.deepEqual((await post()).body, { queued: 0, reason: "off" });
  });
});

describe("through a real connection", () => {
  test("a message arrives with both parts", async (t) => {
    setup(t, { real: true });
    const server = await startSmtpServer({
      auth: true,
      accept: (u, p) => u === "mailer" && p === SECRET,
    });
    t.after(() => server.close());
    await save({
      ...SETTINGS,
      host: "127.0.0.1",
      port: server.port,
      security: "none",
    });
    const res = await call(mailRoutes.testMail, request());
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(server.messages[0].to, [SETTINGS.fromAddress]);
    assert.match(
      server.messages[0].raw,
      /^From: Our HAX <hax@example\.test>$/m,
    );
    assert.match(server.messages[0].raw, /text\/plain/);
    assert.match(server.messages[0].raw, /text\/html/);
    // the wrong password
    await save({
      ...SETTINGS,
      host: "127.0.0.1",
      port: server.port,
      security: "none",
      password: "wrong",
    });
    const no = await call(mailRoutes.testMail, request());
    assert.match(no.body.data.message, /user name or password/);
  });

  test("a server that offers no encryption gets nothing", async (t) => {
    setup(t, { real: true });
    const server = await startSmtpServer({ auth: true });
    t.after(() => server.close());
    await save({ ...SETTINGS, host: "127.0.0.1", port: server.port });
    const res = await call(mailRoutes.testMail, request());
    assert.equal(res.statusCode, 502);
    assert.match(res.body.data.message, /secure connection/);
    assert.equal(server.messages.length, 0);
  });
});

describe("an account's email address", () => {
  test("counts once its code came back", async (t) => {
    const sent = setup(t);
    const early = await call(
      accountRoutes.setEmail,
      request({ email: "me@example.test" }, "user.email"),
    );
    assert.equal(early.statusCode, 409, "mail is not set up");
    await save(SETTINGS);
    const none = await call(
      accountRoutes.setEmail,
      request({ email: "me@example.test" }),
    );
    assert.equal(none.body.data.scope, "user.email");
    assert.equal(sent.length, 0);
    assert.equal(
      (
        await call(
          accountRoutes.setEmail,
          request({ email: "me" }, "user.email"),
        )
      ).statusCode,
      400,
    );
    const asked = await call(
      accountRoutes.setEmail,
      request({ email: "me@example.test" }, "user.email"),
    );
    assert.deepEqual(asked.body.data, {
      email: "",
      pending: "me@example.test",
      suggested: "",
      mailReady: true,
    });
    const code = codeIn(sent[0]);
    assert.equal(
      fs.readFileSync(accountEmail.getStorePath(HAXCMS), "utf8").includes(code),
      false,
    );
    assert.equal(accountEmail.canSendLinks(HAXCMS), false);
    const done = await call(
      accountRoutes.verifyEmail,
      request({ code: code.slice(0, 3) + " " + code.slice(3) }),
    );
    assert.equal(done.body.data.email, "me@example.test");
    assert.equal(accountEmail.canSendLinks(HAXCMS), true);
    const gone = await call(
      accountRoutes.removeEmail,
      request({}, "user.email"),
    );
    assert.equal(gone.body.data.email, "");
    assert.equal(accountEmail.canSendLinks(HAXCMS), false);
  });

  test("a code takes five tries and 15 minutes, and the old address stays until then", async (t) => {
    const sent = setup(t);
    await save(SETTINGS);
    await confirmEmail(sent, "old@example.test");
    await call(
      accountRoutes.setEmail,
      request({ email: "new@example.test" }, "user.email"),
    );
    const code = codeIn(sent.at(-1));
    const wrong = code === "000000" ? "000001" : "000000";
    assert.equal(
      accountEmail.confirm(HAXCMS, USER, code, Date.now() + 16 * 60000),
      false,
    );
    for (let i = 0; i < 5; i++) {
      assert.equal(accountEmail.confirm(HAXCMS, USER, wrong), false);
    }
    assert.equal(accountEmail.confirm(HAXCMS, USER, code), false);
    assert.equal(accountEmail.describe(HAXCMS, USER).email, "old@example.test");
  });
});

describe("an address given while installing", () => {
  const bell = async (user = USER) =>
    (
      await notifications.collectNotifications({
        HAXCMS,
        user,
        now: new Date(),
      })
    )
      .filter((item) => item.source === "core.account-email")
      .map(({ title, dismiss, action }) => [
        title,
        dismiss,
        action.program,
        Object.values(action.args)[0],
      ]);
  function startedWith(t, email) {
    const before = process.env.HAXCMS_RUNTIME_EMAIL;
    process.env.HAXCMS_RUNTIME_EMAIL = email;
    t.after(() => {
      if (before === undefined) {
        delete process.env.HAXCMS_RUNTIME_EMAIL;
      } else {
        process.env.HAXCMS_RUNTIME_EMAIL = before;
      }
    });
  }

  test("is suggested, gets nothing by itself, and the bell says what is left to do", async (t) => {
    const sent = setup(t);
    assert.deepEqual(await bell(), [], "no mail and no address: silent");
    startedWith(t, " me@example.test ");
    assert.equal(
      accountEmail.describe(HAXCMS, USER).suggested,
      "me@example.test",
    );
    assert.deepEqual(await bell(), [
      ["Set up email", "snooze", "systemSettings", "mail"],
    ]);
    await save(SETTINGS);
    assert.deepEqual(await bell(), [
      ["Confirm your email address", "snooze", "mySettings", "signin"],
    ]);
    assert.equal(accountEmail.canSendLinks(HAXCMS), false);
    await accountEmail.sendLink(HAXCMS, USER);
    await accountEmail.sendLink(HAXCMS, "me@example.test");
    assert.equal(sent.length, 0);

    await confirmEmail(sent, "me@example.test");
    assert.deepEqual(accountEmail.describe(HAXCMS, USER), {
      email: "me@example.test",
      pending: "",
      suggested: "",
    });
    assert.deepEqual(await bell(), []);
  });

  test("what is no address is not suggested, and mail alone asks for one once", async (t) => {
    setup(t);
    startedWith(t, "me at example");
    await save(SETTINGS);
    assert.equal(accountEmail.describe(HAXCMS, USER).suggested, "");
    assert.deepEqual(await bell(), [
      ["Add your email address", "forever", "mySettings", "signin"],
    ]);
    assert.deepEqual(await bell(""), [], "nobody signed in");
  });

  test("one haxcms-php's installer kept is read the same way", (t) => {
    setup(t);
    startedWith(t, "other@example.test");
    const file = accountEmail.getStorePath(HAXCMS);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        accounts: { [USER]: { suggested: "me@example.test" } },
      }),
    );
    assert.equal(
      accountEmail.describe(HAXCMS, USER).suggested,
      "me@example.test",
    );
  });

  test("the bell says nothing of it where sign-in belongs to the campus", async (t) => {
    setup(t);
    startedWith(t, "me@example.test");
    fs.writeFileSync(path.join(HAXCMS.configDirectory, "IAM"), "");
    assert.deepEqual(await bell(), []);
  });
});

describe("a sign-in link by email", () => {
  test("signs in and lets a new password be set", async (t) => {
    const sent = setup(t);
    await save(SETTINGS);
    await confirmEmail(sent);
    const res = await ask(USER);
    assert.equal(res.statusCode, 202);
    const message = sent.at(-1);
    assert.equal(message.to.address, "me@example.test");
    const link = /https:\S+/.exec(message.text)[0];
    assert.ok(
      link.startsWith(
        "https://hax.example.test/web/system/api/v1/session/magic-link?token=",
      ),
    );
    const token = new URL(link).searchParams.get("token");
    assert.equal(JSON.stringify(res.body).includes(token), false);
    const signedIn = await call(
      magicLinkRoute.magicLinkConsume,
      request({ token: token }),
    );
    assert.equal(signedIn.statusCode, 200);
    assert.ok(
      reauthentication.recoveryUntil(
        HAXCMS,
        { cookies: { haxcms_refresh_token: signedIn.cookies[0] } },
        USER,
      ) > 0,
    );
  });

  test("messages are in the language of whoever asked, else English", async (t) => {
    const sent = setup(t);
    await save(SETTINGS);
    const inLanguage = (req, language) => {
      req.headers["accept-language"] = language;
      return req;
    };
    const test = (language) =>
      call(mailRoutes.testMail, inLanguage(request(), language));
    await test("fr-CA,fr;q=0.9,en;q=0.8");
    assert.equal(sent[0].subject, "Message de test de hax.example.test/web");
    assert.match(sent[0].html, /<html lang="fr" dir="ltr">/);
    // the first one HAXcms has; a name that is no language is never a path
    await test("../en, xx-YY, " + "a".repeat(40) + ", he;q=0.1");
    assert.match(sent[1].html, /<html lang="he" dir="rtl">/);
    await test("*");
    assert.match(sent[2].html, /<html lang="en" dir="ltr">/);
    await call(
      accountRoutes.setEmail,
      inLanguage(request({ email: "me@example.test" }, "user.email"), "de"),
    );
    assert.match(sent[3].subject, /^[0-9]{6} ist Ihr Code/);
    await call(accountRoutes.verifyEmail, request({ code: codeIn(sent[3]) }));
    await call(mailRoutes.requestMagicLink, {
      protocol: "https",
      headers: { host: HOST, "accept-language": "ja" },
      body: { username: USER },
    });
    assert.match(sent[4].text, /サインイン/);
    assert.match(sent[4].text, /^https:\S+magic-link\?token=\S+$/m);
  });

  test("every language has every message, with the same blanks", () => {
    const folder = path.join(__dirname, "../../src/lib/mailMessages");
    const read = (file) =>
      JSON.parse(fs.readFileSync(path.join(folder, file), "utf8"));
    const blanks = (text) => (text.match(/\{\w+\}/g) || []).sort().join();
    const shape = (all) =>
      Object.entries(all).map(([kind, m]) => [
        kind,
        blanks(m.subject),
        m.lines.map((line) =>
          /^\{(link|code)\}$/.test(line) ? line : [blanks(line)],
        ),
      ]);
    const english = shape(read("en.json"));
    const files = fs.readdirSync(folder);
    assert.equal(files.length, 103);
    for (const file of files) {
      assert.deepEqual(shape(read(file)), english, file);
    }
  });

  test("the answer is the same for anyone", async (t) => {
    const sent = setup(t);
    await save(SETTINGS);
    await confirmEmail(sent);
    const count = sent.length;
    const known = await ask("ME@example.test");
    assert.equal(sent.length, count + 1, "the address works as well");
    for (const who of ["nobody", "", null, {}, "x@example.test"]) {
      const res = await ask(who);
      assert.equal(res.statusCode, 202);
      assert.deepEqual(res.body, known.body);
    }
    assert.equal(sent.length, count + 1);
  });

  test("asking again and again cancels no link and sends only three", async (t) => {
    const sent = setup(t);
    await save(SETTINGS);
    await confirmEmail(sent);
    const count = sent.length;
    for (let i = 0; i < 6; i++) {
      await ask(USER);
    }
    assert.equal(sent.length, count + 3);
    const first = /token=(\S+)/.exec(sent[count].text)[1];
    assert.equal(magicLinks.consumeMagicLink(HAXCMS, first).ok, true);
  });

  test("a failed message still answers the same", async (t) => {
    const sent = setup(t);
    await save(SETTINGS);
    await confirmEmail(sent);
    mail.captureMail(async () => {
      throw new Error("down");
    });
    assert.equal((await ask(USER)).statusCode, 202);
  });

  test("the sign-in screen is told only when one can be sent", async (t) => {
    const sent = setup(t);
    const told = async () =>
      (
        await buildConnectionSettings({ headers: { host: HOST } }, "")
      ).script.includes('"emailSignIn":true');
    assert.equal(await told(), false);
    await save(SETTINGS);
    assert.equal(await told(), false);
    await confirmEmail(sent);
    assert.equal(await told(), true);
    HAXCMS.config.security.magicLink.enabled = false;
    assert.equal(await told(), false);
  });
});

describe("where nothing changes", () => {
  for (const opts of [{ haxiam: true }, { noLogin: true }, {}]) {
    test("no such route: " + JSON.stringify(opts), async (t) => {
      setup(t, opts);
      const routes = [mailRoutes.requestMagicLink];
      if (opts.haxiam || opts.noLogin) {
        routes.push(
          mailRoutes.getMail,
          mailRoutes.saveMail,
          mailRoutes.removeMail,
          mailRoutes.testMail,
          accountRoutes.getEmail,
          accountRoutes.setEmail,
          accountRoutes.verifyEmail,
          accountRoutes.removeEmail,
        );
      }
      for (const route of routes) {
        let passed = false;
        await route(request(), fakeRes(), () => {
          passed = true;
        });
        assert.equal(passed, true);
      }
      assert.equal((await mail.send(HAXCMS, "test", "a@b.test")).reason, "off");
    });
  }
});

// ---------- through a plugin (mail.transport) ----------

describe("through a plugin", () => {
  // what the transport plugin was handed, what it answers, what the hooks heard and do
  let service;

  /** Two plugins on for the whole HAXcms: one that sends, one that listens. */
  function withPlugins(t) {
    const base = path.join(tempRoot, "plugins-" + counter);
    service = globalThis.haxMailService = {
      got: [],
      answer: { ok: true },
      heard: [],
      before: null,
    };
    const make = (id, uuid, more, code) => {
      const dir = path.join(base, "dev", id);
      fs.mkdirSync(path.join(dir, "src/nodejs"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "plugin.yaml"),
        `specVersion: "0.1.0"
id: ${id}
uuid: ${uuid}
title: The ${id}
description: Test.
version: 0.1.0
runtimes: [nodejs]
entry: { nodejs: src/nodejs/index.js }
${more}`,
      );
      fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
      fs.writeFileSync(path.join(dir, "src/nodejs/index.js"), code);
    };
    make(
      "fx-service",
      "2c0a3b52-52d5-4d8f-9a53-0a3f1a4c7d21",
      "implements: [mail.transport]\n",
      `export default { contracts: { "mail.transport": { async send(ctx, m) {
        const s = globalThis.haxMailService;
        s.got.push(m);
        if (s.answer === "throws") throw new Error("no");
        return s.answer;
      } } } };`,
    );
    make(
      "fx-ears",
      "2c0a3b52-52d5-4d8f-9a53-0a3f1a4c7d22",
      "hooks:\n  - { name: mail.before.send }\n  - { name: mail.after.send }\n",
      `const s = () => globalThis.haxMailService;
      export default { hooks: {
        "mail.before.send": async (ctx) => {
          s().heard.push(["before", ctx.subject]);
          const todo = s().before;
          return todo === "veto" ? ctx.veto("no") : todo ? { ...ctx.subject, ...todo } : undefined;
        },
        "mail.after.send": async (ctx) => { s().heard.push(["after", ctx.subject]); },
      } };`,
    );
    const was = process.env.HAXCMS_PLUGIN_DIRS;
    process.env.HAXCMS_PLUGIN_DIRS = path.join(base, "dev");
    pluginSystem.reset();
    t.after(() => {
      if (was === undefined) {
        delete process.env.HAXCMS_PLUGIN_DIRS;
      } else {
        process.env.HAXCMS_PLUGIN_DIRS = was;
      }
      pluginSystem.reset();
    });
  }
  const heard = (which) =>
    service.heard.filter((one) => one[0] === which).map((one) => one[1]);
  const note = (more = {}) => ({
    plugin: "forms",
    to: "ada@example.test",
    subject: "Hi",
    text: "Hello",
    replyTo: "",
    ...more,
  });

  test("an administrator picks the plugin that sends", async (t) => {
    const sent = setup(t);
    withPlugins(t);
    await save(SETTINGS);
    let { data } = (await call(mailRoutes.getMail, request())).body;
    assert.equal(data.transport, "");
    assert.deepEqual(data.transports, [
      { id: "fx-service", title: "The fx-service" },
    ]);
    // only one that is offered, and only with a fresh sign-in check
    for (const transport of ["fx-ears", "nobody", "../x", 7]) {
      const no = await save({ ...SETTINGS, transport });
      assert.equal(no.statusCode, 400);
      assert.equal(no.body.data.field, "transport");
    }
    assert.equal((await save({ transport: "fx-service" }, "")).statusCode, 403);
    // the server's fields are not looked at, and stay
    const yes = await save({
      ...SETTINGS,
      transport: "fx-service",
      host: "",
      port: 0,
      password: "",
    });
    assert.equal(yes.statusCode, 200, JSON.stringify(yes.body));
    data = yes.body.data;
    assert.deepEqual(
      [data.transport, data.host, data.hasPassword, data.ready],
      ["fx-service", SETTINGS.host, true, true],
    );

    // core's own message goes through it, and no hook hears of it
    assert.equal((await call(mailRoutes.testMail, request())).statusCode, 200);
    assert.equal(sent.length, 0);
    const [got] = service.got;
    assert.deepEqual(Object.keys(got).sort(), [
      "from",
      "headers",
      "html",
      "id",
      "replyTo",
      "subject",
      "text",
      "to",
    ]);
    assert.deepEqual(
      [got.to, got.from, got.replyTo, got.headers],
      [
        "hax@example.test",
        { name: "Our HAX", address: "hax@example.test" },
        "",
        { "Auto-Submitted": "auto-generated" },
      ],
    );
    assert.ok(!JSON.stringify(got).includes(SECRET));
    assert.deepEqual(service.heard, []);
    service.answer = { error: "auth" };
    const no = await call(mailRoutes.testMail, request());
    assert.equal(no.statusCode, 502);
    assert.equal(
      no.body.data.message,
      "The plugin that sends mail could not send it",
    );

    // with the plugin off nothing is sent, not even over the server saved before
    delete process.env.HAXCMS_PLUGIN_DIRS;
    pluginSystem.reset();
    data = (await call(mailRoutes.getMail, request())).body.data;
    assert.equal(data.ready, false);
    assert.equal(
      (await mail.send(HAXCMS, "test", "ada@example.test")).reason,
      "off",
    );
    assert.equal(sent.length, 0);
    // back to the server
    const back = await save({ ...SETTINGS, transport: "", password: "" });
    assert.equal(back.statusCode, 200);
    assert.equal(back.body.data.ready, true);
  });

  test("a message that waits is handed over again with the same id", async (t) => {
    setup(t);
    withPlugins(t);
    await save(SETTINGS);
    await save({ ...SETTINGS, transport: "fx-service" });
    service.before = { text: "Hi from the hook" };
    for (const answer of ["throws", { error: "connect" }, null, { error: 1 }]) {
      service.answer = answer;
      mail.sendLater(HAXCMS, note());
      await mail.whenSent();
    }
    assert.equal(service.got.length, 4);
    assert.deepEqual(heard("after"), [], "it still waits");
    service.answer = { ok: true };
    await mail.sendQueued(HAXCMS);
    assert.equal(service.got.length, 8);
    const ids = service.got.map((m) => m.id);
    assert.deepEqual(ids.slice(0, 4), ids.slice(4));
    assert.equal(new Set(ids).size, 4);
    assert.equal(heard("before").length, 4, "heard once, before the first try");
    assert.equal(service.got[7].text, "Hi from the hook\n");
    assert.deepEqual(
      heard("after").map((one) => one.sent),
      [true, true, true, true],
    );
    assert.equal(mail.hasQueued(HAXCMS), false);
  });

  test("plugins can change or stop a plugin's message, but not who gets it", async (t) => {
    const sent = setup(t);
    withPlugins(t);
    await save(SETTINGS);
    const send = async (before) => {
      service.before = before;
      sent.length = 0;
      mail.sendLater(HAXCMS, note());
      await mail.whenSent();
      return sent;
    };
    await send({
      subject: "New words",
      to: "eve@example.test",
      plugin: "other",
      replyTo: "bo@example.test",
    });
    assert.deepEqual(
      [sent[0].subject, sent[0].to.address, sent[0].replyTo],
      ["New words", "ada@example.test", "bo@example.test"],
    );
    assert.ok(!JSON.stringify(service.heard).includes("ada@example.test"));
    assert.deepEqual(heard("after")[0], {
      plugin: "forms",
      subject: "New words",
      sent: true,
      reason: "",
    });
    // what can't be sent changes nothing
    for (const wrong of [
      { subject: "a\nBcc: eve@example.test" },
      { subject: " " },
      { text: ["x"] },
      { replyTo: "nobody" },
      { text: "x".repeat(50001) },
    ]) {
      assert.equal((await send(wrong))[0].subject, "Hi");
    }
    service.heard = [];
    assert.equal((await send("veto")).length, 0);
    assert.deepEqual(
      [heard("after")[0].sent, heard("after")[0].reason],
      [false, "vetoed"],
    );
    assert.equal(mail.hasQueued(HAXCMS), false);
  });
});
