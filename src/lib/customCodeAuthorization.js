const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const store = require("./customCodeStore.js");

const NONCE_TTL_MS = 60000;
const PURPOSE = "haxcms-user-code-reauthentication-v2";
const ROUTES = [
  "session/reauthenticate",
  "configuration/custom-code",
  "configuration/custom-code/history",
  "configuration/custom-code/sites",
];

function identity(haxcms, req) {
  const authorization = req.headers && req.headers.authorization;
  if (
    typeof authorization !== "string" ||
    authorization.length > 8192 ||
    !/^Bearer \S+$/i.test(authorization)
  ) {
    throw store.failure(
      "SESSION_INVALID",
      "A valid HAX Bearer session is required.",
      401,
    );
  }
  // Use the real verifier, not validateJWT's CLI/development bypass.
  const claims = haxcms.decodeJWT(authorization.slice(7));
  if (
    !claims ||
    typeof claims.user !== "string" ||
    !haxcms.validateUser(claims.user) ||
    typeof claims.id !== "string" ||
    !haxcms.safeStringCompare(haxcms.getRequestToken("user"), claims.id) ||
    !Number.isSafeInteger(claims.exp) ||
    claims.exp * 1000 <= Date.now()
  ) {
    throw store.failure(
      "SESSION_INVALID",
      "The HAX session is invalid or expired.",
      401,
    );
  }
  const token = req.headers["x-haxcms-user-token"];
  if (
    typeof token !== "string" ||
    !haxcms.safeStringCompare(haxcms.getRequestToken(claims.user), token)
  ) {
    throw store.failure(
      "USER_TOKEN_INVALID",
      "The user token does not match the authenticated account.",
      403,
    );
  }
  // Root site API requests have no tenant segment after the configured base.
  // Validate the same deployment/tenant context as the account API, while
  // retaining any explicit (including mismatched) path tenant prefix.
  const isSite = require("./customCodeScope.js").isSiteRoute(req);
  const identityRequest = isSite
    ? {
        ...req,
        headers: req.headers,
        cookies: req.cookies,
        originalUrl: String(req.originalUrl || req.url).replace(
          "/x/api/",
          "/system/api/",
        ),
      }
    : req;
  const iam = haxcms.validateIAMRouteAuthorization(true, identityRequest);
  // Site aliases cannot select another account's settings. IAM still binds
  // the verified principal to the deployment's tenant/path identity.
  const requestPath = String(req.originalUrl || req.url || "").split("?")[0];
  const tenant = haxcms.isIAMEnabled()
    ? haxcms.getIAMTenantUserName(req)
    : null;
  if (
    !iam.allowed ||
    (haxcms.isIAMEnabled() && (!tenant || tenant !== claims.user)) ||
    requestPath.includes("/" + haxcms.sitesDirectory + "/")
  ) {
    throw store.failure(
      "PERMISSION_DENIED",
      "Access to this user's custom code is denied.",
      403,
    );
  }
  store.configuration(haxcms);
  return { user: claims.user, token };
}

async function secret(root, create = false) {
  const configured = process.env.HAXCMS_REAUTHENTICATION_SECRET;
  if (configured !== undefined) {
    if (!/^[a-fA-F0-9]{64}$/.test(configured))
      throw store.failure(
        "CUSTOM_CODE_UNAVAILABLE",
        "The reauthentication secret must contain 32 random bytes encoded as 64 hex characters.",
        503,
      );
    return Buffer.from(configured, "hex");
  }
  const filename = path.join(root, ".reauthentication-key");
  try {
    const handle = await fs.open(
      filename,
      require("node:fs").constants.O_RDONLY |
        require("node:fs").constants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== 32 || (stat.mode & 0o077) !== 0)
        throw store.failure(
          "CUSTOM_CODE_UNAVAILABLE",
          "Invalid reauthentication key permissions or length.",
          503,
        );
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error.code !== "ENOENT" || !create) throw error;
    const key = crypto.randomBytes(32);
    await fs.writeFile(filename, key, { flag: "wx", mode: 0o600 });
    return key;
  }
}

function aad(root, account) {
  return Buffer.from(
    JSON.stringify([PURPOSE, root, account.user, account.token]),
  );
}

function issueNonce(key, root, account, issuedAt = Date.now()) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(root, account));
  const content = JSON.stringify({
    version: 1,
    purpose: PURPOSE,
    user: account.user,
    issuedAt,
  });
  const encrypted = Buffer.concat([
    cipher.update(content, "utf8"),
    cipher.final(),
  ]);
  return [
    "v1",
    iv.toString("base64url"),
    encrypted.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
  ].join(".");
}

async function verify(haxcms, req) {
  const account = identity(haxcms, req);
  try {
    const root = await store.directory(haxcms, account.user);
    if (!root) throw new Error();
    const key = await secret(root);
    const nonce = req.headers["x-haxcms-reauthentication"];
    if (typeof nonce !== "string" || nonce.length > 2048) throw new Error();
    const parts = nonce.split(".");
    if (parts.length !== 4 || parts[0] !== "v1") throw new Error();
    const decoded = parts.slice(1).map((value) => {
      if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
      const bytes = Buffer.from(value, "base64url");
      if (bytes.toString("base64url") !== value) throw new Error();
      return bytes;
    });
    if (decoded[0].length !== 12 || decoded[2].length !== 16) throw new Error();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, decoded[0]);
    decipher.setAAD(aad(root, account));
    decipher.setAuthTag(decoded[2]);
    const claims = JSON.parse(
      Buffer.concat([decipher.update(decoded[1]), decipher.final()]).toString(
        "utf8",
      ),
    );
    const age = Date.now() - claims.issuedAt;
    if (
      claims.version !== 1 ||
      claims.purpose !== PURPOSE ||
      claims.user !== account.user ||
      !Number.isSafeInteger(claims.issuedAt) ||
      age < 0 ||
      age >= NONCE_TTL_MS
    )
      throw new Error();
    return account;
  } catch {
    throw store.failure(
      "REAUTH_REQUIRED",
      "Confirm your password again. Your draft is preserved.",
      403,
    );
  }
}

async function readAttempts(root) {
  const attempts = await store.readJson(path.join(root, "attempts.json"), {});
  if (
    !attempts ||
    typeof attempts !== "object" ||
    Array.isArray(attempts) ||
    Object.values(attempts).some(
      (entry) =>
        !entry ||
        !["failures", "firstFailure", "blockedUntil", "checks", "window"].every(
          (key) => Number.isSafeInteger(entry[key]) && entry[key] >= 0,
        ),
    )
  )
    throw store.failure(
      "CUSTOM_CODE_STORAGE_INVALID",
      "Password-attempt storage is unreadable.",
    );
  return attempts;
}

async function cooldownStatus(haxcms, req) {
  const account = identity(haxcms, req);
  const root = await store.directory(haxcms, account.user);
  const attempts = root ? await readAttempts(root) : {};
  const entry = attempts[store.accountId(account.user)];
  const serverTime = Date.now();
  let retryUntil = 0;
  if (entry && entry.blockedUntil > serverTime) retryUntil = entry.blockedUntil;
  else if (
    entry &&
    !entry.blockedUntil &&
    serverTime - entry.firstFailure < 15 * 60000 &&
    entry.checks >= 20 &&
    entry.window + 60000 > serverTime
  )
    retryUntil = entry.window + 60000;
  // Read-only status: never reset failures, extend a deadline, or issue a nonce.
  return { retryUntil, serverTime };
}

async function reauthenticate(haxcms, req) {
  const authorize = async () =>
    require("./customCodeScope.js").resolve(haxcms, req, identity(haxcms, req));
  await authorize();
  const body = req.body;
  if (
    !body ||
    Array.isArray(body) ||
    Object.keys(body).length !== 1 ||
    typeof body.password !== "string" ||
    !body.password ||
    Buffer.byteLength(body.password) > 1024
  ) {
    throw store.failure(
      "AUTH_INPUT_INVALID",
      "Send only a password string between 1 and 1024 bytes.",
      400,
    );
  }
  return store.withLock(
    haxcms,
    identity(haxcms, req).user,
    async (root, assertLock) => {
      const account = identity(haxcms, req);
      await authorize();
      const filename = path.join(root, "attempts.json");
      const attempts = await readAttempts(root);
      const id = crypto.createHash("sha256").update(account.user).digest("hex");
      let entry = Object.prototype.hasOwnProperty.call(attempts, id)
        ? attempts[id]
        : null;
      const now = Date.now();
      if (entry && entry.blockedUntil > now) {
        throw Object.assign(
          store.failure(
            "AUTH_RATE_LIMITED",
            "Too many incorrect passwords. Your draft is preserved.",
            429,
          ),
          { retryAfterSeconds: Math.ceil((entry.blockedUntil - now) / 1000) },
        );
      }
      if (
        !entry ||
        entry.blockedUntil ||
        now - entry.firstFailure >= 15 * 60000
      )
        entry = {
          failures: 0,
          firstFailure: now,
          blockedUntil: 0,
          checks: 0,
          window: now,
        };
      if (now - entry.window >= 60000) {
        entry.window = now;
        entry.checks = 0;
      }
      if (entry.checks >= 20)
        throw Object.assign(
          store.failure("AUTH_RATE_LIMITED", "Too many password checks.", 429),
          {
            retryAfterSeconds: Math.max(
              1,
              Math.ceil((entry.window + 60000 - now) / 1000),
            ),
          },
        );
      entry.checks++;
      // testLoginAsync binds the password to THIS verified account name, including
      // HAX's super-user and legacy hash handling. It never accepts another name.
      const accepted = await haxcms.testLoginAsync(
        account.user,
        body.password,
        true,
      );
      // A completed password check always counts for this account, even if
      // the selected site is revoked during verification. Target changes
      // must not provide a way to skip the persistent password cooldown.
      identity(haxcms, req);
      if (!accepted) {
        entry.failures++;
        if (entry.failures >= 3) entry.blockedUntil = Date.now() + 60000;
      } else {
        entry.failures = 0;
        entry.firstFailure = Date.now();
      }
      attempts[id] = entry;
      assertLock();
      await store.atomicJson(filename, attempts, async () => {
        identity(haxcms, req);
        assertLock();
      });
      await authorize();
      if (entry.blockedUntil)
        throw Object.assign(
          store.failure(
            "AUTH_RATE_LIMITED",
            "Too many incorrect passwords. Your draft is preserved.",
            429,
          ),
          { retryAfterSeconds: 60 },
        );
      if (!accepted)
        throw store.failure(
          "PASSWORD_INVALID",
          "Incorrect password. Your draft is preserved.",
          401,
        );
      const key = await secret(root, true);
      await authorize();
      assertLock();
      const issuedAt = Date.now();
      return {
        nonce: issueNonce(key, root, account, issuedAt),
        expiresAt: issuedAt + NONCE_TTL_MS,
        expiresInSeconds: 60,
      };
    },
  );
}

module.exports = {
  NONCE_TTL_MS,
  ROUTES,
  identity,
  verify,
  reauthenticate,
  cooldownStatus,
  issueNonce,
};
