"use strict";

// auth: the fresh sign-in check (haxtheweb/issues#3505)
//
// src/lib/reauthentication.js makes and accepts the nonces;
// GET session/assurance and POST session/reauthenticate
// (src/systemRoutes/v1/routes/reauthentication.js) hand them out. This pins:
//   - a nonce is accepted once, only for the user and the scope it was made
//     for, and only for 60 seconds
//   - a changed, cut or made-up nonce is refused and never reaches the store
//   - used ids are kept in private system config, and a store that cannot be
//     read accepts nothing
//   - the routes want a real access token and that user's request token, share
//     the sign-in rate limit, and do not exist on HAXiam or where the server
//     runs without sign-in
//   - session/login mints request tokens for the user whose password it
//     checked, whatever older credential the request carried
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
const reauthentication = require("../../src/lib/reauthentication.js");
const routes = require("../../src/systemRoutes/v1/routes/reauthentication.js");
const loginRoute = require("../../src/systemRoutes/v1/routes/login.js");

const ACTIVE_USER = HAXCMS.getActiveUserName();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-reauth-"));
let counter = 0;

test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function secret() {
  return crypto.randomBytes(12).toString("hex");
}

// a fresh client IP per test so limiter entries never collide
function nextIp() {
  counter += 1;
  return "198.51.100." + counter;
}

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
    cookie(name, value, options) {
      this.cookies.push({ name: name, value: value, options: options });
    },
  };
}

// hermetic: private config in a temp folder, a deployment that offers the
// check, a known password and a limiter the test controls
function setup(t, opts) {
  counter += 1;
  const configDirectory = path.join(tempRoot, "config-" + counter);
  const original = {
    configDirectory: HAXCMS.configDirectory,
    config: HAXCMS.config,
    disable: HAXCMS.HAXCMS_DISABLE_JWT_CHECKS,
  };
  HAXCMS.configDirectory = configDirectory;
  HAXCMS.config = Object.assign({}, original.config, {
    iam: !!(opts && opts.haxiam),
    deploymentProfile: opts && opts.haxiam ? "haxiam-managed" : "",
  });
  HAXCMS.HAXCMS_DISABLE_JWT_CHECKS = !!(opts && opts.noLogin);
  t.after(() => {
    HAXCMS.configDirectory = original.configDirectory;
    HAXCMS.config = original.config;
    HAXCMS.HAXCMS_DISABLE_JWT_CHECKS = original.disable;
  });
  t.mock.method(HAXCMS, "isProductionRuntime", () => false);
  t.mock.method(HAXCMS, "getRefreshSessionsPath", () =>
    path.join(configDirectory, "refreshSessions.json"),
  );
  t.mock.method(
    HAXCMS,
    "validateUser",
    (name) => name === ACTIVE_USER || name === "someone-else",
  );
  const goodPassword = secret();
  const checkPassword = (u, p) => u === ACTIVE_USER && p === goodPassword;
  t.mock.method(HAXCMS, "testLogin", checkPassword);
  t.mock.method(HAXCMS, "testLoginAsync", async (u, p) => checkPassword(u, p));
  const limiter = {
    enabled: true,
    windowMs: 60 * 1000,
    maxAttempts: 3,
    blockMs: 60 * 1000,
  };
  t.mock.method(HAXCMS, "getLoginRateLimitSettings", () => limiter);
  return { goodPassword: goodPassword, configDirectory: configDirectory };
}

function signedIn(user, extra) {
  return Object.assign(
    {
      ip: nextIp(),
      headers: {
        authorization: "Bearer " + HAXCMS.getJWT(user),
        "x-haxcms-user-token": HAXCMS.getRequestToken(user),
      },
      cookies: {},
      body: {},
      query: {},
    },
    extra || {},
  );
}

describe("a nonce from the fresh sign-in check", () => {
  test("is accepted once, for its own user and scope", (t) => {
    setup(t);
    const made = reauthentication.issue(
      HAXCMS,
      ACTIVE_USER,
      "custom-code.save",
    );
    assert.equal(made.scope, "custom-code.save");
    assert.equal(made.expiresInSeconds, 60);
    assert.match(
      made.nonce,
      /^v1\.[A-Za-z0-9_-]{22}\.[0-9]+\.[A-Za-z0-9_-]{43}$/,
    );
    assert.equal(
      reauthentication.consume(
        HAXCMS,
        ACTIVE_USER,
        "custom-code.save",
        made.nonce,
      ),
      true,
    );
    assert.equal(
      reauthentication.consume(
        HAXCMS,
        ACTIVE_USER,
        "custom-code.save",
        made.nonce,
      ),
      false,
      "the second use is refused",
    );
  });

  test("is refused for another scope and still good for its own", (t) => {
    setup(t);
    const made = reauthentication.issue(
      HAXCMS,
      ACTIVE_USER,
      "custom-code.save",
    );
    assert.equal(
      reauthentication.consume(
        HAXCMS,
        ACTIVE_USER,
        "user.password",
        made.nonce,
      ),
      false,
    );
    assert.equal(
      reauthentication.consume(
        HAXCMS,
        ACTIVE_USER,
        "custom-code.save",
        made.nonce,
      ),
      true,
      "a refusal for the wrong scope does not use it up",
    );
  });

  test("is refused for another user", (t) => {
    setup(t);
    const made = reauthentication.issue(
      HAXCMS,
      ACTIVE_USER,
      "custom-code.save",
    );
    assert.equal(
      reauthentication.consume(
        HAXCMS,
        "someone-else",
        "custom-code.save",
        made.nonce,
      ),
      false,
    );
  });

  test("is refused after 60 seconds and before it was made", (t) => {
    setup(t);
    const start = Date.now();
    const made = reauthentication.issue(
      HAXCMS,
      ACTIVE_USER,
      "custom-code.save",
      start,
    );
    assert.equal(
      reauthentication.consume(
        HAXCMS,
        ACTIVE_USER,
        "custom-code.save",
        made.nonce,
        start + 60 * 1000,
      ),
      false,
      "expired",
    );
    assert.equal(
      reauthentication.consume(
        HAXCMS,
        ACTIVE_USER,
        "custom-code.save",
        made.nonce,
        start - 5 * 1000,
      ),
      false,
      "from the future",
    );
    assert.equal(
      reauthentication.consume(
        HAXCMS,
        ACTIVE_USER,
        "custom-code.save",
        made.nonce,
        start + 59 * 1000,
      ),
      true,
      "still good in its last second",
    );
  });

  test("is refused when changed, cut or made up, without touching the store", (t) => {
    const env = setup(t);
    const made = reauthentication.issue(
      HAXCMS,
      ACTIVE_USER,
      "custom-code.save",
    );
    const parts = made.nonce.split(".");
    const later = [parts[0], parts[1], String(Number(parts[2]) + 1), parts[3]];
    const forged = [
      "v1",
      crypto.randomBytes(16).toString("base64url"),
      parts[2],
      crypto.randomBytes(32).toString("base64url"),
    ];
    const bad = [
      "",
      "v1",
      parts.slice(0, 3).join("."),
      "v2." + parts.slice(1).join("."),
      later.join("."),
      forged.join("."),
      made.nonce + "x",
      "a".repeat(200),
      null,
      {},
    ];
    for (const value of bad) {
      assert.equal(
        reauthentication.consume(
          HAXCMS,
          ACTIVE_USER,
          "custom-code.save",
          value,
        ),
        false,
      );
    }
    assert.equal(
      fs.existsSync(reauthentication.getStorePath(HAXCMS)),
      false,
      "nothing that failed its check was written down",
    );
    assert.ok(
      reauthentication.getStorePath(HAXCMS).startsWith(env.configDirectory),
    );
  });

  test("keeps used ids in private system config and forgets expired ones", (t) => {
    setup(t);
    const start = Date.now();
    const first = reauthentication.issue(HAXCMS, ACTIVE_USER, "a.b", start);
    assert.equal(
      reauthentication.consume(HAXCMS, ACTIVE_USER, "a.b", first.nonce, start),
      true,
    );
    const storePath = reauthentication.getStorePath(HAXCMS);
    assert.equal(path.basename(path.dirname(storePath)), "settings");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(storePath).mode & 0o077, 0, "owner only");
    }
    assert.equal(
      Object.keys(JSON.parse(fs.readFileSync(storePath, "utf8")).used).length,
      1,
    );
    const later = start + 120 * 1000;
    const second = reauthentication.issue(HAXCMS, ACTIVE_USER, "a.b", later);
    assert.equal(
      reauthentication.consume(HAXCMS, ACTIVE_USER, "a.b", second.nonce, later),
      true,
    );
    assert.equal(
      Object.keys(JSON.parse(fs.readFileSync(storePath, "utf8")).used).length,
      1,
      "the first id expired and was dropped",
    );
  });

  test("is refused when the store cannot be read", (t) => {
    setup(t);
    const storePath = reauthentication.getStorePath(HAXCMS);
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, "not json");
    const made = reauthentication.issue(HAXCMS, ACTIVE_USER, "a.b");
    assert.equal(
      reauthentication.consume(HAXCMS, ACTIVE_USER, "a.b", made.nonce),
      false,
    );
  });

  test("only takes scopes shaped <owner>.<action>", () => {
    for (const scope of ["user.password", "custom-code.save", "a.b.c"]) {
      assert.equal(reauthentication.isScope(scope), true, scope);
    }
    for (const scope of [
      "",
      "save",
      "Custom.Save",
      "a..b",
      ".a",
      "a.",
      "a b.c",
      "a.b\n",
      "a/b.c",
      "a." + "b".repeat(200),
      null,
      7,
    ]) {
      assert.equal(reauthentication.isScope(scope), false, String(scope));
    }
  });

  test("check() reads the user from the access token and the nonce from the header", (t) => {
    setup(t);
    const made = reauthentication.issue(
      HAXCMS,
      ACTIVE_USER,
      "custom-code.save",
    );
    const req = signedIn(ACTIVE_USER);
    assert.equal(
      reauthentication.check(HAXCMS, req, "custom-code.save"),
      false,
    );
    req.headers["x-haxcms-reauthentication"] = made.nonce;
    assert.equal(
      reauthentication.check(
        HAXCMS,
        { headers: { "x-haxcms-reauthentication": made.nonce } },
        "custom-code.save",
      ),
      false,
      "no access token, no check",
    );
    assert.equal(reauthentication.check(HAXCMS, req, "custom-code.save"), true);
    assert.equal(
      reauthentication.check(HAXCMS, req, "custom-code.save"),
      false,
    );
    assert.deepEqual(reauthentication.requiredResponse("custom-code.save"), {
      status: 403,
      data: {
        message: "A fresh sign-in check is required",
        code: "REAUTH_REQUIRED",
        scope: "custom-code.save",
      },
    });
  });
});

describe("GET session/assurance", () => {
  test("says a password is the proof this account can give", (t) => {
    setup(t);
    const res = fakeRes();
    routes.assurance(signedIn(ACTIVE_USER), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data, {
      methods: ["password"],
      passkeyCount: 0,
      // these requests name no host, so there is no address for a passkey
      passkeysAvailable: false,
      passwordChangeable: false,
      passwordMinLength: 12,
      expiresInSeconds: 60,
    });
  });

  test("wants a real access token and that user's request token", (t) => {
    setup(t);
    let res = fakeRes();
    routes.assurance({ headers: {}, ip: nextIp() }, res);
    assert.equal(res.statusCode, 401);
    res = fakeRes();
    routes.assurance(
      signedIn(ACTIVE_USER, {
        headers: {
          authorization: "Bearer " + HAXCMS.getJWT(ACTIVE_USER),
          "x-haxcms-user-token": HAXCMS.getRequestToken("someone-else"),
        },
      }),
      res,
    );
    assert.equal(res.statusCode, 403);
  });

  test("does not exist on HAXiam or where the server runs without sign-in", (t) => {
    setup(t, { haxiam: true });
    let passed = 0;
    let res = fakeRes();
    routes.assurance(signedIn(ACTIVE_USER), res, () => {
      passed += 1;
    });
    assert.equal(passed, 1, "handed on as an unknown route");
    assert.equal(res.body, null);
    res = fakeRes();
    routes.assurance(signedIn(ACTIVE_USER), res);
    assert.equal(res.statusCode, 404);
    assert.equal(res.ended, true);
  });
});

describe("POST session/reauthenticate", () => {
  test("answers a nonce for the scope when the password is right", async (t) => {
    const env = setup(t);
    const res = fakeRes();
    await routes.reauthenticate(
      signedIn(ACTIVE_USER, {
        body: { scope: "custom-code.save", password: env.goodPassword },
      }),
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, 200);
    assert.equal(res.body.data.scope, "custom-code.save");
    assert.ok(res.body.data.expiresAt > Date.now());
    const req = signedIn(ACTIVE_USER);
    req.headers["x-haxcms-reauthentication"] = res.body.data.nonce;
    assert.equal(reauthentication.check(HAXCMS, req, "custom-code.save"), true);
  });

  test("refuses a body without a well-formed scope and a password", async (t) => {
    const env = setup(t);
    const bodies = [
      null,
      [],
      {},
      { scope: "custom-code.save" },
      { password: env.goodPassword },
      { scope: "save", password: env.goodPassword },
      { scope: "custom-code.save", password: "" },
      { scope: "custom-code.save", password: 7 },
      { scope: "custom-code.save", password: "x".repeat(1025) },
    ];
    for (const body of bodies) {
      const res = fakeRes();
      await routes.reauthenticate(signedIn(ACTIVE_USER, { body: body }), res);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
    }
  });

  test("a wrong password is refused, counted, and locks out like sign-in", async (t) => {
    const env = setup(t);
    const ip = nextIp();
    const attempt = (password) => {
      const res = fakeRes();
      return routes
        .reauthenticate(
          signedIn(ACTIVE_USER, {
            ip: ip,
            body: { scope: "custom-code.save", password: password },
          }),
          res,
        )
        .then(() => res);
    };
    for (let i = 0; i < 3; i += 1) {
      const res = await attempt("wrong-" + i);
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.data.message, "That password is not correct");
    }
    const blocked = await attempt(env.goodPassword);
    assert.equal(
      blocked.statusCode,
      429,
      "the right password does not get through",
    );
    assert.ok(Number(blocked.headers["Retry-After"]) > 0);
    // the same counter as session/login: that door is shut too
    const login = fakeRes();
    await loginRoute(
      {
        ip: ip,
        headers: {},
        cookies: {},
        query: {},
        body: { username: ACTIVE_USER, password: env.goodPassword },
      },
      login,
    );
    assert.equal(login.statusCode, 429);
  });

  test("wants a real access token and that user's request token", async (t) => {
    const env = setup(t);
    const body = { scope: "custom-code.save", password: env.goodPassword };
    let res = fakeRes();
    await routes.reauthenticate({ headers: {}, ip: nextIp(), body: body }, res);
    assert.equal(res.statusCode, 401);
    res = fakeRes();
    await routes.reauthenticate(
      {
        headers: {
          authorization: "Bearer not-a-token",
          "x-haxcms-user-token": HAXCMS.getRequestToken(ACTIVE_USER),
        },
        ip: nextIp(),
        body: body,
      },
      res,
    );
    assert.equal(res.statusCode, 401);
    res = fakeRes();
    await routes.reauthenticate(
      {
        headers: { authorization: "Bearer " + HAXCMS.getJWT(ACTIVE_USER) },
        ip: nextIp(),
        body: body,
      },
      res,
    );
    assert.equal(res.statusCode, 403);
  });

  test("does not exist on HAXiam, and nothing made elsewhere is accepted there", async (t) => {
    const env = setup(t, { haxiam: true });
    const res = fakeRes();
    await routes.reauthenticate(
      signedIn(ACTIVE_USER, {
        body: { scope: "custom-code.save", password: env.goodPassword },
      }),
      res,
    );
    assert.equal(res.statusCode, 404);
    const made = reauthentication.issue(
      HAXCMS,
      ACTIVE_USER,
      "custom-code.save",
    );
    assert.equal(
      reauthentication.consume(
        HAXCMS,
        ACTIVE_USER,
        "custom-code.save",
        made.nonce,
      ),
      false,
    );
  });

  test("does not exist where the server runs without sign-in", async (t) => {
    const env = setup(t, { noLogin: true });
    assert.equal(reauthentication.isAvailable(HAXCMS), false);
    const res = fakeRes();
    await routes.reauthenticate(
      signedIn(ACTIVE_USER, {
        body: { scope: "custom-code.save", password: env.goodPassword },
      }),
      res,
    );
    assert.equal(res.statusCode, 404);
  });
});

describe("a plugin route or enable that asks for the check", () => {
  const { presentedReauth } = require("../../src/lib/plugins/pluginRoutes.js");

  test("asks nothing when no scope is named", (t) => {
    setup(t);
    for (const scope of [undefined, null, ""]) {
      assert.deepEqual(presentedReauth(signedIn(ACTIVE_USER), scope), {
        scope: null,
        refused: null,
      });
    }
  });

  test("is refused with 403 REAUTH_REQUIRED and the scope when no good nonce comes with it", (t) => {
    setup(t);
    const answer = presentedReauth(signedIn(ACTIVE_USER), "custom-code.save");
    assert.equal(answer.scope, null);
    assert.deepEqual(answer.refused, {
      status: 403,
      data: {
        message: "A fresh sign-in check is required",
        code: "REAUTH_REQUIRED",
        scope: "custom-code.save",
      },
    });
  });

  test("passes the proved scope on once, and refuses the same nonce again", (t) => {
    setup(t);
    const made = reauthentication.issue(
      HAXCMS,
      ACTIVE_USER,
      "custom-code.save",
    );
    const req = signedIn(ACTIVE_USER);
    req.headers["x-haxcms-reauthentication"] = made.nonce;
    assert.deepEqual(presentedReauth(req, "custom-code.save"), {
      scope: "custom-code.save",
      refused: null,
    });
    assert.equal(presentedReauth(req, "custom-code.save").scope, null);
  });

  test("a nonce for turning a plugin on does not open its routes", (t) => {
    setup(t);
    const made = reauthentication.issue(
      HAXCMS,
      ACTIVE_USER,
      "custom-code.enable",
    );
    const req = signedIn(ACTIVE_USER);
    req.headers["x-haxcms-reauthentication"] = made.nonce;
    assert.equal(presentedReauth(req, "custom-code.save").scope, null);
    assert.equal(
      presentedReauth(req, "custom-code.enable").scope,
      "custom-code.enable",
    );
  });
});

describe("session/login request tokens", () => {
  test("belong to the user whose password was checked, not to an older credential on the request", async (t) => {
    setup(t);
    const tokens = await HAXCMS.getSessionRequestTokens(
      signedIn("someone-else"),
      ACTIVE_USER,
    );
    assert.equal(tokens.userToken, HAXCMS.getRequestToken(ACTIVE_USER));
    const carried = await HAXCMS.getSessionRequestTokens(
      signedIn("someone-else"),
    );
    assert.equal(
      carried.userToken,
      HAXCMS.getRequestToken("someone-else"),
      "every other caller still gets the request's own user",
    );
  });

  test("login passes the verified user on", async (t) => {
    const env = setup(t);
    let seen = null;
    t.mock.method(HAXCMS, "getSessionRequestTokens", async (req, user) => {
      seen = user;
      return { userToken: HAXCMS.getRequestToken(user) };
    });
    const res = fakeRes();
    await loginRoute(
      {
        ip: nextIp(),
        headers: {},
        cookies: {},
        query: {},
        body: { username: ACTIVE_USER, password: env.goodPassword },
      },
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(seen, ACTIVE_USER);
    assert.equal(res.body.userToken, HAXCMS.getRequestToken(ACTIVE_USER));
  });
});
