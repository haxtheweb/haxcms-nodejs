const crypto = require("crypto");
const fs = require("fs-extra");
const path = require("path");
const { writeFileAtomic } = require("./ConfigStorage.js");
const reauthentication = require("./reauthentication.js");

// Passkeys (WebAuthn) for the fresh sign-in check (haxtheweb/issues#3505).
// Parity with haxcms-php system/backend/php/lib/HAXCMSPasskeys.php.
//
// The browser hands over a new passkey's public key in standard form (SPKI),
// so a signature is checked with the platform's own crypto and neither
// backend carries a WebAuthn library.
//
// Security (SEC-ACCOUNT): the rules this file keeps.
//   - Every challenge is made here, for one user and one purpose, lasts five
//     minutes and is accepted once (a nonce from reauthentication.js under a
//     scope no client can ask for).
//   - The page's origin must be this server's own host, over https (or on
//     localhost), and the authenticator must have signed for that same host.
//   - The person must have been verified by the authenticator (fingerprint,
//     face or device PIN), not only present.
//   - A passkey is stored with the host it was made for and only ever
//     answers there. A signature counter that goes backwards is refused.
//   - Only public keys are stored, in _config/settings/passkeys.json, private
//     system config, never in a site's folder.

const CHALLENGE_REGISTER = "webauthn.register";
const CHALLENGE_VERIFY = "webauthn.verify.";
const MAX_PASSKEYS = 20;
const MAX_NAME_LENGTH = 60;
const MAX_FIELD_LENGTH = 8192;
const ES256 = -7;
const RS256 = -257;
const FLAG_PRESENT = 0x01;
const FLAG_VERIFIED = 0x04;
const FLAG_CREDENTIAL = 0x40;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const TRANSPORTS = ["ble", "cable", "hybrid", "internal", "nfc", "usb"];

function fromBase64url(value, maxLength = MAX_FIELD_LENGTH) {
  if (
    typeof value !== "string" ||
    value === "" ||
    value.length > maxLength ||
    !BASE64URL.test(value)
  ) {
    return null;
  }
  return Buffer.from(value, "base64url");
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest();
}

function getStorePath(haxcms) {
  return path.join(
    path.dirname(reauthentication.getStorePath(haxcms)),
    "passkeys.json",
  );
}

// an unreadable store throws, so nobody is ever treated as having no passkey
// because the file could not be read
function load(haxcms) {
  const storePath = getStorePath(haxcms);
  if (!fs.existsSync(storePath)) {
    return [];
  }
  const parsed = JSON.parse(fs.readFileSync(storePath, { encoding: "utf8" }));
  if (!parsed || !Array.isArray(parsed.passkeys)) {
    throw new Error("The passkey store is unreadable");
  }
  return parsed.passkeys.filter(
    (p) =>
      p &&
      typeof p === "object" &&
      typeof p.id === "string" &&
      typeof p.user === "string" &&
      typeof p.rpId === "string" &&
      typeof p.publicKey === "string",
  );
}

function save(haxcms, passkeys) {
  writeFileAtomic(
    getStorePath(haxcms),
    JSON.stringify({ passkeys: passkeys }, null, 2),
    0o600,
    0o700,
  );
}

/** Read, change and write the store as one step. */
function update(haxcms, fn) {
  return reauthentication.withStoreLock(haxcms, function () {
    const passkeys = load(haxcms);
    const outcome = fn(passkeys);
    if (outcome.passkeys) {
      save(haxcms, outcome.passkeys);
    }
    return outcome.result;
  });
}

function listFor(haxcms, user) {
  return load(haxcms).filter((p) => p.user === user);
}

/** What the account's owner sees of a passkey. */
function describe(passkey, rpId) {
  return {
    id: passkey.id,
    name: passkey.name,
    createdAt: passkey.createdAt,
    lastUsedAt: passkey.lastUsedAt,
    host: passkey.rpId,
    worksHere: passkey.rpId === rpId,
  };
}

/**
 * This server's host as WebAuthn names it: { host, rpId }, or null when the
 * address can't have passkeys (an IP address, or no host at all).
 * Security (SEC-ACCOUNT): resolveTrustedHost holds it to
 * config.security.allowedHosts when that is set.
 */
function relyingParty(haxcms, req) {
  const host = String(haxcms.resolveTrustedHost(req) || "").toLowerCase();
  if (!/^[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(host)) {
    return null;
  }
  const rpId = host.replace(/:[0-9]+$/, "");
  if (
    rpId === "" ||
    /^[0-9.]+$/.test(rpId) ||
    rpId.startsWith(".") ||
    rpId.endsWith(".")
  ) {
    return null;
  }
  return { host: host.replace(/:(?:80|443)$/, ""), rpId: rpId };
}

function isLocal(rpId) {
  return rpId === "localhost" || rpId.endsWith(".localhost");
}

function originMatches(origin, party) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin) {
    return false;
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && isLocal(party.rpId))
  ) {
    return false;
  }
  return url.host === party.host;
}

/** The collected client data when it is ours, else null. */
function readClientData(encoded, type, party) {
  const raw = fromBase64url(encoded);
  if (!raw) {
    return null;
  }
  let data;
  try {
    data = JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
  if (
    !data ||
    typeof data !== "object" ||
    data.type !== type ||
    data.crossOrigin === true ||
    typeof data.origin !== "string" ||
    !originMatches(data.origin, party)
  ) {
    return null;
  }
  const challenge = fromBase64url(data.challenge, 512);
  return challenge ? { raw: raw, challenge: challenge.toString("utf8") } : null;
}

/** The authenticator data when it is for this host and verified a person. */
function readAuthenticatorData(encoded, rpId) {
  const raw = fromBase64url(encoded);
  if (!raw || raw.length < 37) {
    return null;
  }
  if (!crypto.timingSafeEqual(raw.subarray(0, 32), sha256(rpId))) {
    return null;
  }
  const flags = raw[32];
  if (!(flags & FLAG_PRESENT) || !(flags & FLAG_VERIFIED)) {
    return null;
  }
  return { raw: raw, flags: flags, counter: raw.readUInt32BE(33) };
}

/** A public key we accept, or null: P-256 or RSA of 2048 to 4096 bits. */
function readPublicKey(der, algorithm) {
  let key;
  try {
    key = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    return null;
  }
  const details = key.asymmetricKeyDetails || {};
  if (
    algorithm === ES256 &&
    key.asymmetricKeyType === "ec" &&
    details.namedCurve === "prime256v1"
  ) {
    const jwk = key.export({ format: "jwk" });
    return { key: key, parts: [jwk.x, jwk.y] };
  }
  if (
    algorithm === RS256 &&
    key.asymmetricKeyType === "rsa" &&
    details.modulusLength >= 2048 &&
    details.modulusLength <= 4096
  ) {
    return { key: key, parts: [key.export({ format: "jwk" }).n] };
  }
  return null;
}

function cleanName(name) {
  const text =
    typeof name === "string"
      ? name.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim()
      : "";
  return Array.from(text).slice(0, MAX_NAME_LENGTH).join("");
}

function challengeFor(haxcms, user, scope) {
  const nonce = reauthentication.issue(haxcms, user, scope).nonce;
  return Buffer.from(nonce, "utf8").toString("base64url");
}

/** What the browser needs to make a new passkey. */
function registrationOptions(haxcms, user, party) {
  const mine = listFor(haxcms, user).filter((p) => p.rpId === party.rpId);
  return {
    rp: { id: party.rpId, name: party.rpId },
    user: {
      // stable for this account and says nothing about it
      id: crypto
        .createHmac("sha256", haxcms.privateKey + haxcms.salt)
        .update("haxcms-passkey-user\n" + user)
        .digest("base64url"),
      name: user,
      displayName: user,
    },
    challenge: challengeFor(haxcms, user, CHALLENGE_REGISTER),
    pubKeyCredParams: [
      { type: "public-key", alg: ES256 },
      { type: "public-key", alg: RS256 },
    ],
    timeout: reauthentication.CHALLENGE_TTL_SECONDS * 1000,
    excludeCredentials: mine.map((p) => ({
      type: "public-key",
      id: p.id,
      transports: p.transports || [],
    })),
    authenticatorSelection: {
      residentKey: "preferred",
      userVerification: "required",
    },
    attestation: "none",
  };
}

/** What the browser needs to answer with a passkey for one scope. */
function verificationOptions(haxcms, user, party, scope) {
  return {
    rpId: party.rpId,
    challenge: challengeFor(haxcms, user, CHALLENGE_VERIFY + scope),
    timeout: reauthentication.CHALLENGE_TTL_SECONDS * 1000,
    userVerification: "required",
    allowCredentials: listFor(haxcms, user)
      .filter((p) => p.rpId === party.rpId)
      .map((p) => ({
        type: "public-key",
        id: p.id,
        transports: p.transports || [],
      })),
  };
}

/**
 * Keep a new passkey.
 * @returns {{ok: true, passkey: object}|{ok: false, reason: string}} reason
 *   is invalid | exists | limit
 */
function register(haxcms, user, party, credential, name, now) {
  const invalid = { ok: false, reason: "invalid" };
  const response =
    credential && typeof credential === "object" ? credential.response : null;
  if (!response || typeof response !== "object") {
    return invalid;
  }
  const id = fromBase64url(credential.id, 1400);
  const client = readClientData(
    response.clientDataJSON,
    "webauthn.create",
    party,
  );
  const auth = readAuthenticatorData(response.authenticatorData, party.rpId);
  const der = fromBase64url(response.publicKey);
  if (!id || !client || !auth || !der || !(auth.flags & FLAG_CREDENTIAL)) {
    return invalid;
  }
  // after the counter: 16 bytes of model id, the credential id's length, the
  // credential id, then its public key
  if (auth.raw.length < 55) {
    return invalid;
  }
  const idEnd = 55 + auth.raw.readUInt16BE(53);
  if (
    auth.raw.length <= idEnd ||
    !auth.raw.subarray(55, idEnd).equals(id) ||
    id.toString("base64url") !== credential.id
  ) {
    return invalid;
  }
  // the key we keep is the one the authenticator reported
  const key = readPublicKey(der, response.publicKeyAlgorithm);
  const reported = auth.raw.subarray(idEnd);
  if (
    !key ||
    !key.parts.every((part) =>
      reported.includes(Buffer.from(part, "base64url")),
    )
  ) {
    return invalid;
  }
  if (
    !reauthentication.consume(
      haxcms,
      user,
      CHALLENGE_REGISTER,
      client.challenge,
      now,
    )
  ) {
    return invalid;
  }
  return update(haxcms, function (passkeys) {
    if (passkeys.some((p) => p.id === credential.id)) {
      return { result: { ok: false, reason: "exists" } };
    }
    const mine = passkeys.filter((p) => p.user === user).length;
    if (mine >= MAX_PASSKEYS) {
      return { result: { ok: false, reason: "limit" } };
    }
    const passkey = {
      id: credential.id,
      user: user,
      rpId: party.rpId,
      name: cleanName(name) || "Passkey " + (mine + 1),
      publicKey: der.toString("base64url"),
      algorithm: response.publicKeyAlgorithm,
      counter: auth.counter,
      transports: (Array.isArray(response.transports)
        ? response.transports
        : []
      ).filter((t) => TRANSPORTS.includes(t)),
      createdAt: typeof now === "number" ? now : Date.now(),
      lastUsedAt: null,
    };
    return {
      passkeys: passkeys.concat([passkey]),
      result: { ok: true, passkey: passkey },
    };
  });
}

/** Whether this answer proves one of the user's passkeys for a scope. */
function verify(haxcms, user, party, scope, assertion, now) {
  const response =
    assertion && typeof assertion === "object" ? assertion.response : null;
  if (
    !response ||
    typeof response !== "object" ||
    typeof assertion.id !== "string"
  ) {
    return false;
  }
  const passkey = listFor(haxcms, user).find(
    (p) => p.id === assertion.id && p.rpId === party.rpId,
  );
  const client = readClientData(response.clientDataJSON, "webauthn.get", party);
  const auth = readAuthenticatorData(response.authenticatorData, party.rpId);
  const signature = fromBase64url(response.signature);
  if (!passkey || !client || !auth || !signature) {
    return false;
  }
  const key = readPublicKey(
    Buffer.from(passkey.publicKey, "base64url"),
    passkey.algorithm,
  );
  let signed = false;
  try {
    signed =
      !!key &&
      crypto.verify(
        "sha256",
        Buffer.concat([auth.raw, sha256(client.raw)]),
        key.key,
        signature,
      );
  } catch {
    signed = false;
  }
  if (
    !signed ||
    !reauthentication.consume(
      haxcms,
      user,
      CHALLENGE_VERIFY + scope,
      client.challenge,
      now,
    )
  ) {
    return false;
  }
  return update(haxcms, function (passkeys) {
    const kept = passkeys.find((p) => p.id === passkey.id && p.user === user);
    // passkeys that sync between devices always report 0; one that counts
    // must go up, or there are two copies of it
    if (
      !kept ||
      ((auth.counter > 0 || kept.counter > 0) && auth.counter <= kept.counter)
    ) {
      return { result: false };
    }
    kept.counter = auth.counter;
    kept.lastUsedAt = typeof now === "number" ? now : Date.now();
    return { passkeys: passkeys, result: true };
  });
}

/** @returns {object|null} the renamed passkey, or null when it isn't theirs */
function rename(haxcms, user, id, name) {
  return update(haxcms, function (passkeys) {
    const kept = passkeys.find((p) => p.id === id && p.user === user);
    if (!kept) {
      return { result: null };
    }
    kept.name = cleanName(name) || kept.name;
    return { passkeys: passkeys, result: kept };
  });
}

function remove(haxcms, user, id) {
  return update(haxcms, function (passkeys) {
    const rest = passkeys.filter((p) => !(p.id === id && p.user === user));
    return rest.length === passkeys.length
      ? { result: false }
      : { passkeys: rest, result: true };
  });
}

module.exports = {
  MAX_PASSKEYS,
  cleanName,
  describe,
  getStorePath,
  listFor,
  register,
  registrationOptions,
  relyingParty,
  remove,
  rename,
  verificationOptions,
  verify,
};
