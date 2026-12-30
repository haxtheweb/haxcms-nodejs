const { HAXCMS } = require("../../../lib/HAXCMS.js");
const { getLoginAttempt } = require("../../../lib/loginRateLimiter.js");
const reauthentication = require("../../../lib/reauthentication.js");

// A fresh sign-in check for sensitive actions (haxtheweb/issues#3505):
//   GET  session/assurance       what proof this account can give
//   POST session/reauthenticate  { scope, password } -> a nonce for that scope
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

function assuranceRoute(req, res, next) {
  if (!reauthentication.isAvailable(HAXCMS)) {
    return passAsUnknownRoute(res, next);
  }
  if (signedInUser(req, res) === null) {
    return;
  }
  return res.json({
    status: 200,
    data: {
      // passkeys join this list in a later phase of haxtheweb/issues#3505
      methods: ["password"],
      passkeyCount: 0,
      passkeysAvailable: false,
      expiresInSeconds: reauthentication.NONCE_TTL_SECONDS,
    },
  });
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
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    !reauthentication.isScope(body.scope) ||
    typeof body.password !== "string" ||
    body.password === "" ||
    Buffer.byteLength(body.password, "utf8") >
      reauthentication.MAX_PASSWORD_BYTES
  ) {
    return res.status(400).json({
      status: 400,
      data: { message: "A scope and a password are required" },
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
  return res.json({
    status: 200,
    data: reauthentication.issue(HAXCMS, user, body.scope),
  });
}

module.exports = {
  assurance: assuranceRoute,
  reauthenticate: reauthenticateRoute,
};
