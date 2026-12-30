const { HAXCMS } = require("../../../lib/HAXCMS.js");
const { getLoginAttempt } = require("../../../lib/loginRateLimiter.js");
const reauthentication = require("../../../lib/reauthentication.js");
const passkeys = require("../../../lib/passkeys.js");
const accountPassword = require("../../../lib/accountPassword.js");

// A fresh sign-in check for sensitive actions (haxtheweb/issues#3505):
//   GET  session/assurance       what proof this account can give
//   POST session/reauthenticate/options  { scope } -> a passkey challenge
//   POST session/reauthenticate  { scope } and one proof -> a nonce for it:
//     password, assertion (a passkey's answer) or recovery: true
// Security (SEC-REAUTH): see src/lib/reauthentication.js for the rules.

// a deployment without the check answers like a route that does not exist
function passAsUnknownRoute(res, next) {
  if (typeof next === "function") {
    return next();
  }
  return res.status(404).end();
}

/**
 * The signed-in user of this request, or null after answering why not.
 * Security (SEC-REAUTH): a real access token and that user's own request
 * token, both checked here whatever the route layer let through.
 */
function signedInUser(req, res) {
  const user = reauthentication.bearerUser(HAXCMS, req);
  if (user === "") {
    res.status(401).json({
      status: 401,
      data: { message: "Authentication required" },
    });
    return null;
  }
  const userToken =
    req.headers && typeof req.headers["x-haxcms-user-token"] === "string"
      ? req.headers["x-haxcms-user-token"]
      : "";
  if (!HAXCMS.safeStringCompare(HAXCMS.getRequestToken(user), userToken)) {
    res.status(403).json({
      status: 403,
      data: { message: "Invalid X-HAXCMS-User-Token header" },
    });
    return null;
  }
  return user;
}

/**
 * What proof this account can give right now, best first.
 * Security (SEC-REAUTH, SEC-ACCOUNT): once it has a passkey the password is
 * not among them, on any host.
 */
function proofFor(req, user) {
  const party = passkeys.relyingParty(HAXCMS, req);
  const mine = passkeys.listFor(HAXCMS, user);
  const methods = [];
  if (party && mine.some((p) => p.rpId === party.rpId)) {
    methods.push("passkey");
  }
  if (mine.length === 0) {
    methods.push("password");
  }
  if (reauthentication.recoveryUntil(HAXCMS, req, user) > 0) {
    methods.unshift("recovery");
  }
  return { methods: methods, mine: mine, party: party };
}

// a store that can't be read must not read as "no passkeys"
function storeFailure(res) {
  return res.status(500).json({
    status: 500,
    data: { message: "Sign-in settings could not be read or saved" },
  });
}

function assuranceRoute(req, res, next) {
  if (!reauthentication.isAvailable(HAXCMS)) {
    return passAsUnknownRoute(res, next);
  }
  const user = signedInUser(req, res);
  if (user === null) {
    return;
  }
  let proof;
  try {
    proof = proofFor(req, user);
  } catch {
    return storeFailure(res);
  }
  return res.json({
    status: 200,
    data: {
      methods: proof.methods,
      passkeyCount: proof.mine.length,
      passkeysAvailable: proof.party !== null,
      passwordChangeable: accountPassword.isChangeable(HAXCMS, user),
      passwordMinLength: accountPassword.MIN_LENGTH,
      expiresInSeconds: reauthentication.NONCE_TTL_SECONDS,
    },
  });
}

function isPlainBody(body) {
  return !!body && typeof body === "object" && !Array.isArray(body);
}

function invalidInput(res) {
  return res.status(400).json({
    status: 400,
    data: { message: "A scope and a password are required" },
  });
}

/** What the browser needs to answer with a passkey for one scope. */
function reauthenticateOptionsRoute(req, res, next) {
  if (!reauthentication.isAvailable(HAXCMS)) {
    return passAsUnknownRoute(res, next);
  }
  const user = signedInUser(req, res);
  if (user === null) {
    return;
  }
  if (
    !isPlainBody(req.body) ||
    !reauthentication.isClientScope(req.body.scope)
  ) {
    return invalidInput(res);
  }
  try {
    const proof = proofFor(req, user);
    if (!proof.methods.includes("passkey")) {
      return res.status(404).json({
        status: 404,
        data: { message: "No passkey for this address" },
      });
    }
    return res.json({
      status: 200,
      data: passkeys.verificationOptions(
        HAXCMS,
        user,
        proof.party,
        req.body.scope,
      ),
    });
  } catch {
    return storeFailure(res);
  }
}

async function reauthenticateRoute(req, res, next) {
  if (!reauthentication.isAvailable(HAXCMS)) {
    return passAsUnknownRoute(res, next);
  }
  const user = signedInUser(req, res);
  if (user === null) {
    return;
  }
  const body = req.body;
  if (!isPlainBody(body) || !reauthentication.isClientScope(body.scope)) {
    return invalidInput(res);
  }
  const issued = () =>
    res.json({
      status: 200,
      data: reauthentication.issue(HAXCMS, user, body.scope),
    });
  let proof;
  try {
    proof = proofFor(req, user);
    if (body.recovery === true) {
      return proof.methods.includes("recovery")
        ? issued()
        : res.status(403).json({
            status: 403,
            data: { message: "Sign in with a one-time link first" },
          });
    }
    if (isPlainBody(body.assertion)) {
      return proof.party &&
        passkeys.verify(HAXCMS, user, proof.party, body.scope, body.assertion)
        ? issued()
        : res.status(401).json({
            status: 401,
            data: { message: "That passkey was not accepted" },
          });
    }
  } catch {
    return storeFailure(res);
  }
  if (
    typeof body.password !== "string" ||
    body.password === "" ||
    Buffer.byteLength(body.password, "utf8") >
      reauthentication.MAX_PASSWORD_BYTES
  ) {
    return invalidInput(res);
  }
  // before the password is looked at, so this says nothing about it
  if (!proof.methods.includes("password")) {
    return res.status(403).json({
      status: 403,
      data: { message: "This account confirms with a passkey" },
    });
  }
  // Security (SEC-REAUTH): the same limit, counted in the same place, as
  // session/login, so this is not a second way to guess a password.
  const settings = HAXCMS.getLoginRateLimitSettings();
  const now = Date.now();
  const attempt = getLoginAttempt(req, user, now, settings);
  if (settings.enabled && attempt.isBlocked()) {
    const retryAfterSeconds = Math.ceil((attempt.blockedUntil() - now) / 1000);
    if (retryAfterSeconds > 0) {
      res.set("Retry-After", String(retryAfterSeconds));
    }
    return res.status(429).json({
      status: 429,
      data: {
        message: "Too many failed login attempts. Please try again later.",
      },
    });
  }
  if (!(await HAXCMS.testLoginAsync(user, body.password, true))) {
    if (settings.enabled) {
      attempt.registerFailure();
    }
    return res.status(401).json({
      status: 401,
      data: { message: "That password is not correct" },
    });
  }
  attempt.clear();
  return issued();
}

module.exports = {
  passAsUnknownRoute,
  signedInUser,
  storeFailure,
  isPlainBody,
  reauthenticateOptions: reauthenticateOptionsRoute,
  assurance: assuranceRoute,
  reauthenticate: reauthenticateRoute,
};
