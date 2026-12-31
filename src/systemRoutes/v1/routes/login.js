const { HAXCMS } = require("../../../lib/HAXCMS.js");
const { getLoginAttempt } = require("../../../lib/loginRateLimiter.js");
async function loginRoute(req, res) {
  // primary branch: username / password login
  if (req.body && req.body.username && req.body.password) {
    const u = req.body.username;
    const p = req.body.password;
    const settings = HAXCMS.getLoginRateLimitSettings();
    const now = Date.now();
    // Security: throttled on ip::username AND on the username alone so a
    // distributed guess against one account is still limited.
    const attempt = getLoginAttempt(req, u, now, settings);
    if (settings.enabled && attempt.isBlocked()) {
      const retryAfterSeconds = Math.ceil(
        (attempt.blockedUntil() - now) / 1000,
      );
      if (retryAfterSeconds > 0) {
        res.set("Retry-After", String(retryAfterSeconds));
      }
      // D2: JSON D1 envelope (was sendStatus plain-text)
      return res.status(429).json({
        status: 429,
        data: {
          message: "Too many failed login attempts. Please try again later.",
        },
      });
    }
    // test if this is a valid user login
    if (!(await HAXCMS.testLoginAsync(u, p, true))) {
      if (settings.enabled) {
        attempt.registerFailure();
      }
      // D2/Q8: login failure returns 401 (was 403) with JSON D1 envelope
      return res.status(401).json({
        status: 401,
        data: { message: "Invalid username or password" },
      });
    }
    attempt.clear();
    // DRAFT plugin platform: user.before.login (spec/06), once the password is verified and before any token
    // is issued. A veto refuses the sign-in.
    const pluginSystem = require("../../../lib/plugins/pluginSystem.js");
    const pluginUser = pluginSystem.userRecord(String(u));
    const pluginPre = await pluginSystem.event(
      null,
      "user.before.login",
      pluginUser,
      { user: null },
    );
    if (pluginPre.veto) {
      return res.status(403).json({
        status: 403,
        data: {
          message: pluginPre.veto.message,
          plugin: pluginPre.veto.plugin,
        },
      });
    }
    // set a refresh_token COOKIE that will ship w/ all calls automatically
    // Security (SEC-SESSION), PHP parity: use the centralized helper so
    // Secure/SameSite/HttpOnly/path flags are consistent at every call site.
    HAXCMS.setRefreshTokenCookie(
      res,
      HAXCMS.getRefreshToken(u),
      24 * 60 * 60 * 1000,
    );
    // Security (SEC-SESSION): connection-settings omits request tokens for
    // anonymous callers and the editor loads it once per page, so hand the
    // request tokens back with the JWT for an in-page login: userToken always,
    // siteToken when a site context resolves (login from a site page), the
    // same shape refresh and connection-test return.
    let sessionTokens = {};
    try {
      sessionTokens = await HAXCMS.getSessionRequestTokens(req, u);
    } catch {
      sessionTokens = {};
    }
    await pluginSystem.event(null, "user.after.login", pluginUser, {
      user: pluginUser,
    });
    if (!sessionTokens || typeof sessionTokens.userToken !== "string") {
      // Security: `u` is the identity just verified by HAXCMS.testLogin above
      // for this request, so mint the fallback token against it rather than
      // a process-global username.
      sessionTokens = Object.assign({}, sessionTokens, {
        userToken: HAXCMS.getRequestToken(u),
      });
    }
    return res.json(
      Object.assign(
        {
          status: 200,
          jwt: HAXCMS.getJWT(u),
        },
        sessionTokens,
      ),
    );
  }
  // login end point requested yet a jwt already exists
  // this is something of a revalidate case (PHP parity: login.php login())
  else if (
    (req.body && Object.keys(req.body).length && req.body["jwt"]) ||
    (req.query && Object.keys(req.query).length && req.query["jwt"])
  ) {
    const jwt = getRevalidatedJwt(req);
    if (jwt !== "") {
      // PHP parity: answer with a token the client can store, not a boolean
      return res.json({
        status: 200,
        jwt: jwt,
      });
    }
    // D2/Q8: JWT revalidate failure returns 401 (was 403) with JSON envelope
    return res.status(401).json({
      status: 401,
      data: { message: "Invalid token" },
    });
  } else {
    // D2/Q8: no credentials supplied returns 401 (was 403) with JSON envelope
    res.status(401).json({
      status: 401,
      data: { message: "Login is required" },
    });
  }
}

/**
 * The jwt sent with the revalidate request: body first, then query, the same
 * precedence PHP gets from its merged params.
 */
function getSuppliedJwt(req) {
  const sources = [req.body, req.query];
  for (let i = 0; i < sources.length; i++) {
    const source = sources[i];
    if (source && typeof source.jwt === "string" && source.jwt.trim() !== "") {
      return source.jwt.trim();
    }
  }
  return "";
}

/**
 * The token a revalidate request may go on using, or "" when nothing verifies.
 *
 * Security (SEC-SESSION): this is the token that was sent, unchanged. A new one
 * would let an access token outlive a logout or a revoked refresh session; only
 * session/refresh extends a session.
 *
 * PHP decodes the supplied (body /
 * query) jwt and falls back to the bearer header when it is blank; a token
 * only counts when it decodes, carries this server's user request token and
 * names a valid user (same checks as HAXCMS.validateJWT).
 */
function getRevalidatedJwt(req) {
  if (
    HAXCMS.isCLI() ||
    (HAXCMS.HAXCMS_DISABLE_JWT_CHECKS && !HAXCMS.isProductionRuntime())
  ) {
    // login is off: nothing was issued, so there is no session to outlive
    const user = HAXCMS.getActiveUserName();
    return user ? HAXCMS.getJWT(user) : "";
  }
  let token = getSuppliedJwt(req);
  if (
    token === "" &&
    req.headers &&
    typeof req.headers.authorization === "string"
  ) {
    const authorizationHeader = req.headers.authorization.trim();
    if (authorizationHeader.toLowerCase().indexOf("bearer ") === 0) {
      token = authorizationHeader.substring(7).trim();
    }
  }
  if (token === "") {
    return "";
  }
  const decoded = HAXCMS.decodeJWT(token);
  if (
    decoded &&
    typeof decoded.id === "string" &&
    // Security (SEC-SESSION), PHP parity: constant-time, type-strict compare.
    HAXCMS.safeStringCompare(HAXCMS.getRequestToken("user"), decoded.id) &&
    decoded.user &&
    HAXCMS.validateUser(decoded.user)
  ) {
    return token;
  }
  return "";
}

module.exports = loginRoute;
