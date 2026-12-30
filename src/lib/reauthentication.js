// A fresh sign-in check for sensitive actions (haxtheweb/issues#3505).
//
// Someone already signed in proves again that it is them (today: their
// password) and gets a nonce for ONE named action, a scope such as
// `custom-code.save`. The protected route asks for that nonce in the
// X-HAXCMS-Reauthentication header and refuses without it.
//
// Security (SEC-REAUTH): the rules this file keeps.
//   - Proof is checked here, on the server. The browser only collects it.
//   - A nonce names one scope, belongs to one user, lasts 60 seconds and is
//     accepted once: its id is recorded until it would have expired anyway.
//   - The nonce is a MAC, not a container: user and scope are never read from
//     it, they come from the request being checked, so a nonce cannot be moved
//     to another user or another action.
//   - Its key is derived from the server's private key for this purpose only
//     (the same derivation request tokens use), so it lives in private system
//     config and changing that key ends every outstanding nonce.
//   - Used ids are kept in _config/settings/reauthentication.json, private
//     system config, never in a site's folder.
//   - The caller is identified by a real access token. The no-login and CLI
//     shortcuts other routes accept are not accepted here: nobody typed a
//     password there, so there is nothing to check again.
//   - Wrong passwords count against the same limit as sign-in.
//   - HAXiam deployments have no such check: identity is handled upstream.
//
// Parity: haxcms-php keeps the same rules in HAXCMSReauthentication.
//
// Constraints honored: CommonJS, no new dependencies.
//
// Based on customCodeAuthorization.js from haxtheweb/haxcms-nodejs#404.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { writeFileAtomic } = require("./ConfigStorage.js");
const { isHaxiamDeployment } = require("./magicLinks.js");

const NONCE_TTL_SECONDS = 60;
const HEADER = "x-haxcms-reauthentication";
const PURPOSE = "haxcms-reauthentication-v1";
const MAX_PASSWORD_BYTES = 1024;
// <owner>.<action>, lower case: user.password, custom-code.save
const SCOPE_PATTERN =
  /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/;
const MAX_SCOPE_LENGTH = 96;
const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const MAC_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const LOCK_WAIT_MS = 2000;
const LOCK_STALE_MS = 10000;

function isScope(scope) {
  return (
    typeof scope === "string" &&
    scope.length <= MAX_SCOPE_LENGTH &&
    SCOPE_PATTERN.test(scope)
  );
}

function getConfigDirectory(haxcms) {
  return haxcms &&
    typeof haxcms.configDirectory === "string" &&
    haxcms.configDirectory
    ? haxcms.configDirectory
    : path.join(process.cwd(), "_config");
}

function getStorePath(haxcms) {
  return path.join(
    getConfigDirectory(haxcms),
    "settings",
    "reauthentication.json",
  );
}

/**
 * Whether this deployment offers the check at all. Not on HAXiam, and not
 * where requests are let in without an access token (the no-login runner).
 */
function isAvailable(haxcms) {
  if (!haxcms || isHaxiamDeployment(haxcms)) {
    return false;
  }
  if (
    haxcms.HAXCMS_DISABLE_JWT_CHECKS &&
    typeof haxcms.isProductionRuntime === "function" &&
    !haxcms.isProductionRuntime()
  ) {
    return false;
  }
  return true;
}

/**
 * The user a request's access token names, or "" when it has none that
 * verifies. Security (SEC-REAUTH): the token is decoded and checked here; no
 * shortcut another route takes for a missing token applies.
 */
function bearerUser(haxcms, req) {
  const authorization =
    req && req.headers && typeof req.headers.authorization === "string"
      ? req.headers.authorization.trim()
      : "";
  if (authorization.length > 8192 || !/^Bearer \S+$/i.test(authorization)) {
    return "";
  }
  const claims = haxcms.decodeJWT(authorization.slice(7).trim());
  if (
    !claims ||
    typeof claims.user !== "string" ||
    claims.user === "" ||
    typeof claims.id !== "string" ||
    !haxcms.safeStringCompare(haxcms.getRequestToken("user"), claims.id) ||
    !haxcms.validateUser(claims.user)
  ) {
    return "";
  }
  return claims.user;
}

function nonceKey(haxcms) {
  return crypto
    .createHmac("sha256", String(haxcms.privateKey) + String(haxcms.salt))
    .update("haxcms-reauthentication")
    .digest("hex");
}

function macFor(haxcms, id, issuedAt, scope, user) {
  // every part is free of line breaks: ids and tokens are base64url, the
  // time is digits, the scope matched SCOPE_PATTERN, and a user name with a
  // line break is refused by the callers
  return crypto
    .createHmac("sha256", nonceKey(haxcms))
    .update(
      [
        PURPOSE,
        id,
        String(issuedAt),
        scope,
        user,
        haxcms.getRequestToken(user),
      ].join("\n"),
    )
    .digest("base64url");
}

function nowInSeconds(now) {
  return Math.floor((typeof now === "number" ? now : Date.now()) / 1000);
}

/**
 * A nonce for one user and one scope: v1.<id>.<issued, seconds>.<mac>
 * @returns {{nonce: string, scope: string, expiresAt: number, expiresInSeconds: number}}
 */
function issue(haxcms, user, scope, now) {
  if (
    !isScope(scope) ||
    typeof user !== "string" ||
    !user ||
    /[\r\n]/.test(user)
  ) {
    throw new Error("A nonce needs a user and a scope");
  }
  const issuedAt = nowInSeconds(now);
  const id = crypto.randomBytes(16).toString("base64url");
  return {
    nonce: ["v1", id, issuedAt, macFor(haxcms, id, issuedAt, scope, user)].join(
      ".",
    ),
    scope: scope,
    expiresAt: (issuedAt + NONCE_TTL_SECONDS) * 1000,
    expiresInSeconds: NONCE_TTL_SECONDS,
  };
}

function loadUsed(haxcms) {
  const storePath = getStorePath(haxcms);
  if (!fs.existsSync(storePath)) {
    return {};
  }
  // an unreadable store throws: the caller refuses the nonce, which fails closed
  const parsed = JSON.parse(fs.readFileSync(storePath, { encoding: "utf8" }));
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !parsed.used ||
    typeof parsed.used !== "object" ||
    Array.isArray(parsed.used)
  ) {
    throw new Error("The reauthentication store is unreadable");
  }
  return parsed.used;
}

function saveUsed(haxcms, used) {
  writeFileAtomic(
    getStorePath(haxcms),
    JSON.stringify({ used: used }, null, 2),
    0o600,
    0o700,
  );
}

// Synchronous ~ms pause between lock attempts, as in magicLinks.js.
let sleepBuffer = null;
function sleepSync(ms) {
  if (!sleepBuffer) {
    sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
  }
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

/**
 * Security (SEC-REAUTH): run fn() while holding an exclusive lock on the
 * store, so two requests carrying the same nonce cannot both find it unused,
 * in this process or in another one sharing the same _config.
 */
function withStoreLock(haxcms, fn) {
  const storePath = getStorePath(haxcms);
  const dir = path.dirname(storePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const lockPath = storePath + ".lock";
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
    } catch (e) {
      if (!e || e.code !== "EEXIST") {
        throw e;
      }
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // the lock went away between the open and the stat: try again
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error("The reauthentication store is busy");
      }
      sleepSync(15);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* best-effort */
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Accept a nonce for this user and scope, once. Returns true only when it was
 * made for exactly this user and scope, has not expired and has not been
 * accepted before; from then on it is used up.
 */
function consume(haxcms, user, scope, nonce, now) {
  if (
    !isAvailable(haxcms) ||
    !isScope(scope) ||
    typeof user !== "string" ||
    !user ||
    /[\r\n]/.test(user) ||
    typeof nonce !== "string" ||
    nonce.length > 128
  ) {
    return false;
  }
  const parts = nonce.split(".");
  if (
    parts.length !== 4 ||
    parts[0] !== "v1" ||
    !ID_PATTERN.test(parts[1]) ||
    !/^[0-9]{1,12}$/.test(parts[2]) ||
    !MAC_PATTERN.test(parts[3])
  ) {
    return false;
  }
  const id = parts[1];
  const issuedAt = Number(parts[2]);
  const seconds = nowInSeconds(now);
  const age = seconds - issuedAt;
  if (age < 0 || age >= NONCE_TTL_SECONDS) {
    return false;
  }
  if (
    !haxcms.safeStringCompare(
      macFor(haxcms, id, issuedAt, scope, user),
      parts[3],
    )
  ) {
    return false;
  }
  try {
    return withStoreLock(haxcms, function () {
      const used = loadUsed(haxcms);
      // a Map, so an id is only ever a key and never a property name
      const kept = new Map();
      Object.entries(used).forEach(function (entry) {
        if (
          ID_PATTERN.test(entry[0]) &&
          Number.isSafeInteger(entry[1]) &&
          entry[1] > seconds
        ) {
          kept.set(entry[0], entry[1]);
        }
      });
      if (kept.has(id)) {
        return false;
      }
      kept.set(id, issuedAt + NONCE_TTL_SECONDS);
      saveUsed(haxcms, Object.fromEntries(kept));
      return true;
    });
  } catch {
    // a store that cannot be read, written or locked accepts nothing
    return false;
  }
}

/** The nonce a request presents, or "". */
function presented(req) {
  const value = req && req.headers ? req.headers[HEADER] : "";
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Check a protected request: its access token names a user and it carries an
 * unused nonce for `scope` made for that user. The nonce is used up by this.
 * @returns {boolean}
 */
function check(haxcms, req, scope, now) {
  const user = bearerUser(haxcms, req);
  if (user === "") {
    return false;
  }
  return consume(haxcms, user, scope, presented(req), now);
}

/** The body a protected route answers with when check() is false. */
function requiredResponse(scope) {
  return {
    status: 403,
    data: {
      message: "A fresh sign-in check is required",
      code: "REAUTH_REQUIRED",
      scope: scope,
    },
  };
}

module.exports = {
  NONCE_TTL_SECONDS: NONCE_TTL_SECONDS,
  MAX_PASSWORD_BYTES: MAX_PASSWORD_BYTES,
  HEADER: HEADER,
  isScope: isScope,
  isAvailable: isAvailable,
  bearerUser: bearerUser,
  getStorePath: getStorePath,
  issue: issue,
  consume: consume,
  presented: presented,
  check: check,
  requiredResponse: requiredResponse,
};
