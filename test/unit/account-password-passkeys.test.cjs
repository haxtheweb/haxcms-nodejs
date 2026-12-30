"use strict";

// auth: changing the account's password and its passkeys (haxtheweb/issues#3505)
//
// src/lib/accountPassword.js, src/lib/passkeys.js and the routes in
// src/systemRoutes/v1/routes/account.js. This pins:
//   - a new password has 12 or more characters, needs a nonce for
//     user.password, is stored hashed, and signs every other session out
//   - a password from the environment is not changed here
//   - a passkey is added only after a fresh sign-in check, for this server's
//     own host, by a verified person, with a challenge that works once
//   - an account with a passkey can't confirm with its password
//   - a session that started with a one-time link needs no other proof for
//     15 minutes, and only that session
//   - none of it exists on HAXiam or where the server runs without sign-in
//
// The authenticator here is software: real keys and signatures, made fresh.
// Parity: haxcms-php carries a test under the same name for the same rules.
// CommonJS, globalThis, node:test + node:assert/strict.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
const magicLinks = require("../../src/lib/magicLinks.js");
const reauthentication = require("../../src/lib/reauthentication.js");
const passkeys = require("../../src/lib/passkeys.js");
const reauthRoutes = require("../../src/systemRoutes/v1/routes/reauthentication.js");
const account = require("../../src/systemRoutes/v1/routes/account.js");
const magicLinkRoute = require("../../src/systemRoutes/v1/routes/magicLink.js");

const HOST = "hax.example.test";
const USER = "owner";
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-account-"));
let counter = 0;

test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    cookies: [],
    ended: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      return this;
    },
    end() {
      this.ended = true;
      return this;
    },
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    setHeader(name, value) {
      this.headers[name] = value;
    },
    cookie(name, value) {
      this.cookies.push({ name: name, value: value });
    },
  };
}

function setup(t, opts = {}) {
  counter += 1;
  const configDirectory = path.join(tempRoot, "config-" + counter);
  fs.mkdirSync(configDirectory, { recursive: true });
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
  t.after(() => Object.assign(HAXCMS, original));
  const password = crypto.randomBytes(4).toString("hex"); // 8, an older one
  const record = { name: USER, password: HAXCMS.hashPassword(password) };
  Object.assign(HAXCMS, {
    configDirectory: configDirectory,
    config: Object.assign({}, original.config, {
      iam: !!opts.haxiam,
      deploymentProfile: opts.haxiam ? "haxiam-managed" : "",
      security: { magicLink: { enabled: true } },
    }),
    HAXCMS_DISABLE_JWT_CHECKS: !!opts.noLogin,
    user: Object.assign({}, record),
    superUser: Object.assign({}, record),
  });
  fs.writeFileSync(
    path.join(configDirectory, ".user"),
    JSON.stringify(
      opts.fromEnvironment
        ? { name: USER, password: HAXCMS.hashPassword("another one") }
        : record,
    ),
    { mode: 0o600 },
  );
  t.mock.method(HAXCMS, "isProductionRuntime", () => false);
  t.mock.method(HAXCMS, "getLoginRateLimitSettings", () => ({
    enabled: true,
    windowMs: 60000,
    maxAttempts: 5,
    blockMs: 60000,
  }));
  return { password: password, configDirectory: configDirectory };
}

function request(body = {}, extra = {}) {
  counter += 1;
  return {
    ip: "198.51.100." + (counter % 250),
    protocol: "https",
    headers: Object.assign(
      {
        host: HOST,
        accept: "application/json",
        authorization: "Bearer " + HAXCMS.getJWT(USER),
        "x-haxcms-user-token": HAXCMS.getRequestToken(USER),
      },
      extra.headers || {},
    ),
    cookies: extra.cookies || {},
    params: extra.params || {},
    body: body,
    query: {},
  };
}

async function call(route, req) {
  const res = fakeRes();
  await route(req, res);
  return res;
}

function withNonce(nonce) {
  return { headers: { "x-haxcms-reauthentication": nonce } };
}

async function nonceFor(scope, proof, extra) {
  const res = await call(
    reauthRoutes.reauthenticate,
    request(Object.assign({ scope: scope }, proof), extra),
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return res.body.data.nonce;
}

const b64 = (data) => Buffer.from(data).toString("base64url");
const sha256 = (data) => crypto.createHash("sha256").update(data).digest();

/** A software authenticator with one key. */
function authenticator(kind = "ec") {
  const pair =
    kind === "ec"
      ? crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      : crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = pair.publicKey.export({ format: "jwk" });
  const id = crypto.randomBytes(32);
  const clientData = (type, challenge, change) =>
    Buffer.from(
      JSON.stringify(
        Object.assign(
          {
            type: type,
            challenge: challenge,
            origin: "https://" + HOST,
            crossOrigin: false,
          },
          change.client || {},
        ),
      ),
    );
  const head = (flags, count, change) => {
    const counterBytes = Buffer.alloc(4);
    counterBytes.writeUInt32BE(count);
    return Buffer.concat([
      sha256(change.rpId || HOST),
      Buffer.from([change.flags === undefined ? flags : change.flags]),
      counterBytes,
    ]);
  };
  return {
    id: b64(id),
    register(options, change = {}) {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(id.length);
      const reported = change.reported || jwk;
      return {
        id: b64(id),
        response: {
          clientDataJSON: b64(
            clientData("webauthn.create", options.challenge, change),
          ),
          authenticatorData: b64(
            Buffer.concat([
              head(0x45, 0, change),
              Buffer.alloc(16),
              length,
              id,
              ...["x", "y", "n"]
                .filter((k) => reported[k])
                .map((k) => Buffer.from(reported[k], "base64url")),
            ]),
          ),
          publicKey: b64(
            pair.publicKey.export({ format: "der", type: "spki" }),
          ),
          publicKeyAlgorithm: kind === "ec" ? -7 : -257,
          transports: ["internal", "made-up"],
        },
      };
    },
    answer(options, change = {}) {
      const client = clientData("webauthn.get", options.challenge, change);
      const auth = head(0x05, change.count || 0, change);
      return {
        id: b64(id),
        response: {
          clientDataJSON: b64(client),
          authenticatorData: b64(auth),
          signature: b64(
            crypto.sign(
              "sha256",
              Buffer.concat([auth, sha256(client)]),
              pair.privateKey,
            ),
          ),
        },
      };
    },
  };
}

async function addPasskey(env, device, name = "Laptop") {
  const nonce = await nonceFor("user.passkeys", { password: env.password });
  const options = await call(
    account.passkeyOptions,
    request({}, withNonce(nonce)),
  );
  assert.equal(options.statusCode, 200, JSON.stringify(options.body));
  const added = await call(
    account.addPasskey,
    request({ name: name, credential: device.register(options.body.data) }),
  );
  assert.equal(added.statusCode, 200, JSON.stringify(added.body));
  return added.body.data.passkey;
}

async function challengeFor(scope) {
  const res = await call(
    reauthRoutes.reauthenticateOptions,
    request({ scope: scope }),
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return res.body.data;
}

async function signInWithLink(channel) {
  const link = magicLinks.issueMagicLink(HAXCMS, {
    user: USER,
    channel: channel,
  });
  const res = await call(
    magicLinkRoute.magicLinkConsume,
    request({ token: link.token }),
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return { haxcms_refresh_token: res.cookies[0].value };
}

describe("changing the password", () => {
  test("needs a nonce, 12 characters, and stores only a hash", async (t) => {
    const env = setup(t);
    const next = crypto.randomBytes(6).toString("hex"); // exactly 12
    const none = await call(
      account.changePassword,
      request({ newPassword: next }),
    );
    assert.equal(none.statusCode, 403);
    assert.equal(none.body.data.code, "REAUTH_REQUIRED");
    assert.equal(none.body.data.scope, "user.password");

    const nonce = await nonceFor("user.password", { password: env.password });
    const short = await call(
      account.changePassword,
      request({ newPassword: next.slice(1) }, withNonce(nonce)),
    );
    assert.equal(short.statusCode, 400);
    assert.match(short.body.data.message, /at least 12/);

    const done = await call(
      account.changePassword,
      request({ newPassword: next }, withNonce(nonce)),
    );
    assert.equal(done.statusCode, 200, "a short one did not use the nonce up");
    const file = path.join(env.configDirectory, ".user");
    const raw = fs.readFileSync(file, "utf8");
    assert.equal(raw.includes(next), false);
    assert.equal(JSON.parse(raw).name, USER);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o077, 0);
    }
    assert.equal(await HAXCMS.testLoginAsync(USER, next, true), true);
    assert.equal(await HAXCMS.testLoginAsync(USER, env.password, true), false);

    const again = await call(
      account.changePassword,
      request({ newPassword: next + "x" }, withNonce(nonce)),
    );
    assert.equal(again.statusCode, 403, "the nonce worked once");
  });

  test("signs other sessions out and keeps this one", async (t) => {
    const env = setup(t);
    const other = HAXCMS.decodeRefreshToken(HAXCMS.getRefreshToken(USER));
    const link = magicLinks.issueMagicLink(HAXCMS, { user: USER });
    assert.equal(HAXCMS.checkRefreshSession(other).ok, true);
    const nonce = await nonceFor("user.password", { password: env.password });
    const done = await call(
      account.changePassword,
      request({ newPassword: "a long enough one" }, withNonce(nonce)),
    );
    assert.equal(HAXCMS.checkRefreshSession(other).ok, false);
    const mine = HAXCMS.decodeRefreshToken(done.cookies[0].value);
    assert.equal(HAXCMS.checkRefreshSession(mine).ok, true);
    assert.equal(HAXCMS.decodeJWT(done.body.jwt).user, USER);
    assert.equal(magicLinks.consumeMagicLink(HAXCMS, link.token).ok, false);
  });

  test("is refused when the environment sets the password", async (t) => {
    const env = setup(t, { fromEnvironment: true });
    const before = fs.readFileSync(path.join(env.configDirectory, ".user"));
    const said = await call(reauthRoutes.assurance, request());
    assert.equal(said.body.data.passwordChangeable, false);
    const nonce = await nonceFor("user.password", { password: env.password });
    const res = await call(
      account.changePassword,
      request({ newPassword: "a long enough one" }, withNonce(nonce)),
    );
    assert.equal(res.statusCode, 409);
    assert.deepEqual(
      fs.readFileSync(path.join(env.configDirectory, ".user")),
      before,
    );
  });
});

describe("passkeys", () => {
  for (const kind of ["ec", "rsa"]) {
    test("one is added and then confirms it's you: " + kind, async (t) => {
      const env = setup(t);
      const device = authenticator(kind);
      const kept = await addPasskey(env, device);
      assert.equal(kept.name, "Laptop");
      assert.equal(kept.worksHere, true);
      const said = await call(reauthRoutes.assurance, request());
      assert.deepEqual(said.body.data.methods, ["passkey"]);
      assert.equal(said.body.data.passkeyCount, 1);
      const nonce = await nonceFor("custom-code.save", {
        assertion: device.answer(await challengeFor("custom-code.save")),
      });
      assert.equal(
        reauthentication.consume(HAXCMS, USER, "custom-code.save", nonce),
        true,
      );
      const stored = fs.readFileSync(passkeys.getStorePath(HAXCMS), "utf8");
      assert.equal(stored.includes("made-up"), false);
      if (process.platform !== "win32") {
        assert.equal(
          fs.statSync(passkeys.getStorePath(HAXCMS)).mode & 0o077,
          0,
        );
      }
    });
  }

  test("adding one needs a fresh sign-in check, once", async (t) => {
    const env = setup(t);
    const none = await call(account.passkeyOptions, request());
    assert.equal(none.statusCode, 403);
    assert.equal(none.body.data.scope, "user.passkeys");
    const nonce = await nonceFor("user.passkeys", { password: env.password });
    const options = await call(
      account.passkeyOptions,
      request({}, withNonce(nonce)),
    );
    const device = authenticator();
    const send = (d) =>
      call(
        account.addPasskey,
        request({ credential: d.register(options.body.data) }),
      );
    assert.equal((await send(device)).statusCode, 200);
    assert.equal(
      (await send(authenticator())).statusCode,
      400,
      "the challenge worked once",
    );
  });

  test("a new one is refused when anything about it is off", async (t) => {
    const env = setup(t);
    const nonce = await nonceFor("user.passkeys", { password: env.password });
    const options = (
      await call(account.passkeyOptions, request({}, withNonce(nonce)))
    ).body.data;
    const wrong = {
      "another origin": { client: { origin: "https://evil.example" } },
      "a look-alike origin": {
        client: { origin: "https://" + HOST + ".evil.example" },
      },
      "plain http": { client: { origin: "http://" + HOST } },
      "another port": { client: { origin: "https://" + HOST + ":8443" } },
      "another type": { client: { type: "webauthn.get" } },
      "a cross-origin frame": { client: { crossOrigin: true } },
      "a made-up challenge": { client: { challenge: b64("v1.made.up.x") } },
      "another host's hash": { rpId: "evil.example" },
      "nobody verified": { flags: 0x41 },
      "nobody present": { flags: 0x44 },
      "no credential": { flags: 0x05 },
      "another key than reported": {
        reported: { x: b64(Buffer.alloc(32, 1)), y: b64(Buffer.alloc(32, 2)) },
      },
    };
    const device = authenticator();
    for (const [what, change] of Object.entries(wrong)) {
      const res = await call(
        account.addPasskey,
        request({ credential: device.register(options, change) }),
      );
      assert.equal(res.statusCode, 400, what);
    }
    for (const credential of [null, "x", [], {}, { id: "x", response: {} }]) {
      const res = await call(
        account.addPasskey,
        request({ credential: credential }),
      );
      assert.equal(res.statusCode, 400);
    }
    assert.equal(passkeys.listFor(HAXCMS, USER).length, 0);
    const good = await call(
      account.addPasskey,
      request({ credential: device.register(options) }),
    );
    assert.equal(good.statusCode, 200, "refusals did not use it up");
  });

  test("an answer counts once, for its own scope, host and key", async (t) => {
    const env = setup(t);
    const device = authenticator();
    await addPasskey(env, device);
    const attempt = (body) => call(reauthRoutes.reauthenticate, request(body));
    const options = await challengeFor("a.b");
    const other = authenticator();
    const stolen = Object.assign(other.answer(options), { id: device.id });
    for (const [what, assertion] of Object.entries({
      "another key": stolen,
      "an unknown passkey": other.answer(options),
      "another origin": device.answer(options, {
        client: { origin: "https://evil.example" },
      }),
      "nobody verified": device.answer(options, { flags: 0x01 }),
      "another host": device.answer(options, { rpId: "evil.example" }),
    })) {
      const res = await attempt({ scope: "a.b", assertion: assertion });
      assert.equal(res.statusCode, 401, what);
    }
    const answer = device.answer(options);
    assert.equal(
      (await attempt({ scope: "a.c", assertion: answer })).statusCode,
      401,
      "another scope",
    );
    assert.equal(
      (await attempt({ scope: "a.b", assertion: answer })).statusCode,
      200,
    );
    assert.equal(
      (await attempt({ scope: "a.b", assertion: answer })).statusCode,
      401,
      "replayed",
    );
  });

  test("a counter that does not go up is refused", async (t) => {
    const env = setup(t);
    const device = authenticator();
    await addPasskey(env, device);
    const at = async (count) =>
      (
        await call(
          reauthRoutes.reauthenticate,
          request({
            scope: "a.b",
            assertion: device.answer(await challengeFor("a.b"), {
              count: count,
            }),
          }),
        )
      ).statusCode;
    assert.equal(await at(5), 200);
    assert.equal(await at(5), 401);
    assert.equal(await at(4), 401);
    assert.equal(await at(6), 200);
  });

  test("the password is no proof once there is one", async (t) => {
    const env = setup(t);
    const device = authenticator();
    const kept = await addPasskey(env, device);
    for (const password of [env.password, "wrong"]) {
      const res = await call(
        reauthRoutes.reauthenticate,
        request({ scope: "a.b", password: password }),
      );
      assert.equal(res.statusCode, 403);
      assert.match(res.body.data.message, /confirms with a passkey/);
    }
    // nor at another address of the same server
    const elsewhere = await call(
      reauthRoutes.assurance,
      request({}, { headers: { host: "other.example.test" } }),
    );
    assert.deepEqual(elsewhere.body.data.methods, []);
    // it still signs in
    assert.equal(await HAXCMS.testLoginAsync(USER, env.password, true), true);
    // and is proof again once the last passkey is gone
    const nonce = await nonceFor("user.passkeys", {
      assertion: device.answer(await challengeFor("user.passkeys")),
    });
    const removed = await call(
      account.removePasskey,
      request(
        {},
        Object.assign({ params: { passkeyId: kept.id } }, withNonce(nonce)),
      ),
    );
    assert.deepEqual(removed.body.data.passkeys, []);
    await nonceFor("a.b", { password: env.password });
  });

  test("are renamed and removed only by their owner", async (t) => {
    const env = setup(t);
    const kept = await addPasskey(env, authenticator());
    const named = await call(
      account.renamePasskey,
      request(
        { name: "  Desk\u0000 key " },
        { params: { passkeyId: kept.id } },
      ),
    );
    assert.equal(named.body.data.passkey.name, "Desk key");
    const empty = await call(
      account.renamePasskey,
      request({ name: " " }, { params: { passkeyId: kept.id } }),
    );
    assert.equal(empty.statusCode, 400);
    assert.equal(passkeys.rename(HAXCMS, "someone-else", kept.id, "x"), null);
    assert.equal(passkeys.remove(HAXCMS, "someone-else", kept.id), false);
    const bare = await call(
      account.removePasskey,
      request({}, { params: { passkeyId: kept.id } }),
    );
    assert.equal(bare.statusCode, 403);
    assert.equal(passkeys.listFor(HAXCMS, USER).length, 1);
  });

  test("an IP address has none, localhost does", (t) => {
    setup(t);
    const party = (host) =>
      passkeys.relyingParty(HAXCMS, { headers: { host: host } });
    assert.equal(party("192.168.1.4:3000"), null);
    assert.equal(party("[::1]:3000"), null);
    assert.equal(party(""), null);
    assert.deepEqual(party("localhost:3000"), {
      host: "localhost:3000",
      rpId: "localhost",
    });
    assert.deepEqual(party("HAX.example.test:443"), {
      host: HOST,
      rpId: HOST,
    });
  });

  test("a store that can't be read is not 'no passkeys'", async (t) => {
    const env = setup(t);
    await addPasskey(env, authenticator());
    fs.writeFileSync(passkeys.getStorePath(HAXCMS), "{");
    const res = await call(
      reauthRoutes.reauthenticate,
      request({ scope: "a.b", password: env.password }),
    );
    assert.equal(res.statusCode, 500);
  });
});

describe("a one-time link is the way back in", () => {
  test("without the password", async (t) => {
    setup(t);
    const cookies = await signInWithLink("cli");
    const said = await call(
      reauthRoutes.assurance,
      request({}, { cookies: cookies }),
    );
    assert.deepEqual(said.body.data.methods, ["recovery", "password"]);
    const nonce = await nonceFor(
      "user.password",
      { recovery: true },
      { cookies: cookies },
    );
    const done = await call(
      account.changePassword,
      request(
        { newPassword: "a long enough one" },
        Object.assign({ cookies: cookies }, withNonce(nonce)),
      ),
    );
    assert.equal(done.statusCode, 200);
    // what is left of the 15 minutes follows into the new session
    await nonceFor(
      "user.passkeys",
      { recovery: true },
      { cookies: { haxcms_refresh_token: done.cookies[0].value } },
    );
  });

  test("away from the passkey, whichever way the link came", async (t) => {
    const env = setup(t);
    const kept = await addPasskey(env, authenticator());
    const cookies = await signInWithLink("email");
    const nonce = await nonceFor(
      "user.passkeys",
      { recovery: true },
      { cookies: cookies },
    );
    const removed = await call(
      account.removePasskey,
      request(
        {},
        Object.assign({ params: { passkeyId: kept.id } }, withNonce(nonce)),
      ),
    );
    assert.equal(removed.statusCode, 200);
  });

  test("only for that session, and only for 15 minutes", async (t) => {
    setup(t);
    const cookies = await signInWithLink("cli");
    const refused = async (c) =>
      (
        await call(
          reauthRoutes.reauthenticate,
          request({ scope: "a.b", recovery: true }, { cookies: c }),
        )
      ).statusCode;
    assert.equal(await refused({}), 403);
    assert.equal(
      await refused({ haxcms_refresh_token: HAXCMS.getRefreshToken(USER) }),
      403,
    );
    const at = (minutes) =>
      reauthentication.recoveryUntil(
        HAXCMS,
        { cookies: cookies },
        USER,
        Date.now() + minutes * 60000,
      );
    assert.ok(at(14) > 0);
    assert.equal(at(15.1), 0);
    HAXCMS.revokeAllRefreshSessions(USER);
    assert.equal(await refused(cookies), 403, "a signed-out session");
  });
});

describe("where nothing changes", () => {
  for (const opts of [{ haxiam: true }, { noLogin: true }]) {
    test("no such routes: " + Object.keys(opts)[0], async (t) => {
      setup(t, opts);
      for (const route of [
        account.changePassword,
        account.listPasskeys,
        account.passkeyOptions,
        account.addPasskey,
        account.renamePasskey,
        account.removePasskey,
        reauthRoutes.reauthenticateOptions,
      ]) {
        let passed = false;
        await route(request(), fakeRes(), () => {
          passed = true;
        });
        assert.equal(passed, true);
      }
    });
  }

  test("an account without a passkey confirms with its password", async (t) => {
    const env = setup(t);
    const said = await call(reauthRoutes.assurance, request());
    assert.deepEqual(said.body.data.methods, ["password"]);
    await nonceFor("custom-code.save", { password: env.password });
    assert.equal(fs.existsSync(passkeys.getStorePath(HAXCMS)), false);
  });

  test("a challenge is never accepted as a nonce", async (t) => {
    setup(t);
    const made = reauthentication.issue(HAXCMS, USER, "webauthn.register");
    assert.equal(
      reauthentication.check(
        HAXCMS,
        request({}, withNonce(made.nonce)),
        "webauthn.register",
      ),
      false,
    );
    const asked = await call(
      reauthRoutes.reauthenticate,
      request({ scope: "webauthn.register", password: "x" }),
    );
    assert.equal(asked.statusCode, 400);
  });
});
