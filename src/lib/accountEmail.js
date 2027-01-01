const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { writeFileAtomic } = require("./ConfigStorage.js");
const magicLinks = require("./magicLinks.js");
const mail = require("./mail.js");
const reauthentication = require("./reauthentication.js");

// The email address of a HAXcms account, and the sign-in links sent to it
// (haxtheweb/issues#3335). Parity with haxcms-php HAXCMSAccountEmail.php.
//
// Security (SEC-ACCOUNT): the rules this file keeps.
//   - An address counts only once the code sent to it came back: a sign-in
//     link sent to a mistyped address would hand the account to a stranger.
//   - A code is six digits, lasts 15 minutes and takes five tries. Only a
//     keyed hash of it is stored.
//   - Until a new address is confirmed, the one before it stays in use.
//   - Asking for a link never says whether there is such an account or
//     address, and the link is only ever in the message.
//   - The address given while installing is only suggested: nobody was signed
//     in yet, so nothing is sent to it until its owner asks for a code.
//   - Kept in _config/settings/accountEmail.json, private system config.

const CODE_SECONDS = 15 * 60;
const CODE_TRIES = 5;

function getStorePath(haxcms) {
  return path.join(
    path.dirname(reauthentication.getStorePath(haxcms)),
    "accountEmail.json",
  );
}

function load(haxcms) {
  const storePath = getStorePath(haxcms);
  if (!fs.existsSync(storePath)) {
    return new Map();
  }
  const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
  if (!parsed || typeof parsed.accounts !== "object" || !parsed.accounts) {
    throw new Error("The account email store is unreadable");
  }
  return new Map(Object.entries(parsed.accounts));
}

function update(haxcms, fn) {
  return reauthentication.withStoreLock(haxcms, function () {
    const accounts = load(haxcms);
    const result = fn(accounts);
    writeFileAtomic(
      getStorePath(haxcms),
      JSON.stringify({ accounts: Object.fromEntries(accounts) }, null, 2),
      0o600,
      0o700,
    );
    return result;
  });
}

function nowInSeconds(now) {
  return Math.floor((typeof now === "number" ? now : Date.now()) / 1000);
}

function hashCode(haxcms, user, email, code) {
  return crypto
    .createHmac("sha256", haxcms.privateKey + haxcms.salt)
    .update(["haxcms-email-code", user, email, code].join("\n"))
    .digest("base64url");
}

/**
 * HAXcms on Node.js has no installer to ask for an address in: whoever starts
 * it can give one beside HAXCMS_RUNTIME_USERNAME or HAXCMS_INSTALL_USERNAME.
 */
function fromEnvironment() {
  const given = [
    globalThis.HAXCMS_RUNTIME_EMAIL,
    process.env.HAXCMS_RUNTIME_EMAIL,
    process.env.HAXCMS_INSTALL_EMAIL,
  ].map((value) => (typeof value === "string" ? value.trim() : ""));
  return given.find(mail.isEmail) || "";
}

/**
 * Suggested is the address given while installing (haxcms-php's installer
 * keeps it here) or starting HAXcms, until one is confirmed.
 * @returns {{email: string, pending: string, suggested: string}} "" where there is none
 */
function describe(haxcms, user, now) {
  const mine = load(haxcms).get(user) || {};
  const waiting =
    mine.pending && mine.pending.expiresAt > nowInSeconds(now)
      ? mine.pending.email
      : "";
  return {
    email: mine.email || "",
    pending: waiting,
    suggested: mine.email ? "" : mine.suggested || fromEnvironment(),
  };
}

/** Send a code to a new address, in the asker's language. @returns {Promise<object>} mail.send's */
async function start(haxcms, user, email, now, language) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  const sent = await mail.send(
    haxcms,
    "verify",
    email,
    {
      code: code,
      user: user,
      minutes: CODE_SECONDS / 60,
    },
    language,
  );
  if (sent.ok) {
    update(haxcms, function (accounts) {
      accounts.set(
        user,
        Object.assign({}, accounts.get(user), {
          pending: {
            email: email,
            hash: hashCode(haxcms, user, email, code),
            expiresAt: nowInSeconds(now) + CODE_SECONDS,
            tries: 0,
          },
        }),
      );
    });
  }
  return sent;
}

/** Confirm the waiting address with its code. */
function confirm(haxcms, user, code, now) {
  if (typeof code !== "string" || !/^[0-9]{6}$/.test(code)) {
    return false;
  }
  return update(haxcms, function (accounts) {
    const mine = accounts.get(user);
    const pending = mine && mine.pending;
    if (
      !pending ||
      pending.expiresAt <= nowInSeconds(now) ||
      pending.tries >= CODE_TRIES
    ) {
      return false;
    }
    if (
      !haxcms.safeStringCompare(
        pending.hash,
        hashCode(haxcms, user, pending.email, code),
      )
    ) {
      pending.tries += 1;
      return false;
    }
    accounts.set(user, { email: pending.email });
    return true;
  });
}

function remove(haxcms, user) {
  update(haxcms, (accounts) => accounts.delete(user));
}

/** Whether a sign-in link can be asked for on the sign-in screen. */
function canSendLinks(haxcms) {
  try {
    return (
      reauthentication.isAvailable(haxcms) &&
      magicLinks.isMagicLinkEnabled(haxcms) &&
      mail.isAvailable(haxcms) &&
      Array.from(load(haxcms)).some(
        ([user, a]) => a.email && haxcms.validateUser(user),
      )
    );
  } catch {
    return false;
  }
}

/**
 * Send a sign-in link to the account someone named, by its user name or its
 * confirmed address. Says nothing about how it went.
 */
async function sendLink(haxcms, identifier, language) {
  if (!canSendLinks(haxcms) || typeof identifier !== "string") {
    return;
  }
  const wanted = identifier.trim();
  const found = Array.from(load(haxcms)).find(
    ([user, a]) =>
      a.email &&
      (user === wanted || a.email.toLowerCase() === wanted.toLowerCase()) &&
      haxcms.validateUser(user),
  );
  if (!found) {
    return;
  }
  const [user, { email }] = found;
  // links already sent keep working: otherwise anyone who can open the
  // sign-in screen could cancel the one its owner is about to use
  await mail.send(
    haxcms,
    "signIn",
    email,
    () => {
      const link = magicLinks.issueMagicLink(haxcms, {
        user: user,
        channel: "email",
        revokeOutstanding: false,
      });
      return {
        user: user,
        minutes: Math.round(link.ttlSeconds / 60),
        link:
          mail.readSettings(haxcms).address +
          "system/api/v1/session/magic-link?token=" +
          link.token,
      };
    },
    language,
  );
}

module.exports = {
  canSendLinks,
  confirm,
  describe,
  getStorePath,
  remove,
  sendLink,
  start,
};
