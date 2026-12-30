const { HAXCMS } = require("../../../lib/HAXCMS.js");
const reauthentication = require("../../../lib/reauthentication.js");
const magicLinks = require("../../../lib/magicLinks.js");
const passkeys = require("../../../lib/passkeys.js");
const accountPassword = require("../../../lib/accountPassword.js");
const {
  passAsUnknownRoute,
  signedInUser,
  storeFailure,
  isPlainBody,
} = require("./reauthentication.js");

// The signed-in account's own password and passkeys (haxtheweb/issues#3505):
//   POST   user/password           { newPassword }           user.password
//   GET    user/passkeys
//   POST   user/passkeys/options   start a new one           user.passkeys
//   POST   user/passkeys           { name, credential }
//   PATCH  user/passkeys/:id       { name }
//   DELETE user/passkeys/:id                                 user.passkeys
// The scope on the right is the fresh sign-in check the route asks for.
// Keeping a new passkey asks for none of its own: it answers a challenge that
// was only handed out after one, and the prompt can take longer than a nonce.
const PASSWORD_SCOPE = "user.password";
const PASSKEYS_SCOPE = "user.passkeys";

function fail(res, status, message) {
  return res
    .status(status)
    .json({ status: status, data: { message: message } });
}

/** Who asks, or null after answering. Runs `fn(user)` for a real account. */
function forSignedIn(fn) {
  return async function (req, res, next) {
    if (!reauthentication.isAvailable(HAXCMS)) {
      return passAsUnknownRoute(res, next);
    }
    const user = signedInUser(req, res);
    if (user === null) {
      return;
    }
    try {
      return await fn(req, res, user);
    } catch {
      return storeFailure(res);
    }
  };
}

const changePassword = forSignedIn(async function (req, res, user) {
  if (!accountPassword.isChangeable(HAXCMS, user)) {
    return fail(res, 409, "This password is set outside of HAXcms");
  }
  // said before the nonce is used up, so it can be corrected and sent again
  const problem = accountPassword.problemWith(
    isPlainBody(req.body) ? req.body.newPassword : null,
  );
  if (problem !== "") {
    return fail(
      res,
      400,
      problem === "short"
        ? "A new password needs at least 12 characters"
        : "That new password can't be used",
    );
  }
  const recovery = reauthentication.recoveryUntil(HAXCMS, req, user);
  if (!reauthentication.check(HAXCMS, req, PASSWORD_SCOPE)) {
    return res
      .status(403)
      .json(reauthentication.requiredResponse(PASSWORD_SCOPE));
  }
  accountPassword.change(HAXCMS, req.body.newPassword);
  // Security (SEC-ACCOUNT, SEC-SESSION): sign out everywhere, drop unused
  // one-time links, and give only this browser a new session
  HAXCMS.revokeAllRefreshSessions(user);
  try {
    magicLinks.revokeMagicLinks(HAXCMS, user);
  } catch {
    // best-effort: links expire on their own
  }
  const refreshToken = HAXCMS.getRefreshToken(user);
  if (recovery > 0) {
    reauthentication.startRecovery(HAXCMS, refreshToken, Date.now(), recovery);
  }
  HAXCMS.setRefreshTokenCookie(res, refreshToken, 24 * 60 * 60 * 1000);
  return res.json({
    status: 200,
    data: { changed: true },
    jwt: HAXCMS.getJWT(user),
  });
});

function listed(req, user) {
  const party = passkeys.relyingParty(HAXCMS, req);
  return {
    passkeys: passkeys
      .listFor(HAXCMS, user)
      .map((p) => passkeys.describe(p, party ? party.rpId : "")),
  };
}

const listPasskeys = forSignedIn(async function (req, res, user) {
  return res.json({ status: 200, data: listed(req, user) });
});

const passkeyOptions = forSignedIn(async function (req, res, user) {
  const party = passkeys.relyingParty(HAXCMS, req);
  if (!party) {
    return fail(res, 409, "Passkeys need a domain name, not an IP address");
  }
  if (!reauthentication.check(HAXCMS, req, PASSKEYS_SCOPE)) {
    return res
      .status(403)
      .json(reauthentication.requiredResponse(PASSKEYS_SCOPE));
  }
  return res.json({
    status: 200,
    data: passkeys.registrationOptions(HAXCMS, user, party),
  });
});

const addPasskey = forSignedIn(async function (req, res, user) {
  const party = passkeys.relyingParty(HAXCMS, req);
  const body = isPlainBody(req.body) ? req.body : {};
  const outcome = party
    ? passkeys.register(HAXCMS, user, party, body.credential, body.name)
    : { ok: false, reason: "invalid" };
  if (!outcome.ok) {
    if (outcome.reason === "exists") {
      return fail(res, 409, "That passkey is already added");
    }
    if (outcome.reason === "limit") {
      return fail(res, 409, "This account has the most passkeys it can have");
    }
    return fail(res, 400, "That passkey could not be added");
  }
  return res.json({
    status: 200,
    data: { passkey: passkeys.describe(outcome.passkey, party.rpId) },
  });
});

const renamePasskey = forSignedIn(async function (req, res, user) {
  const name = isPlainBody(req.body) ? passkeys.cleanName(req.body.name) : "";
  if (name === "") {
    return fail(res, 400, "A passkey needs a name");
  }
  const party = passkeys.relyingParty(HAXCMS, req);
  const kept = passkeys.rename(HAXCMS, user, req.params.passkeyId, name);
  return kept
    ? res.json({
        status: 200,
        data: { passkey: passkeys.describe(kept, party ? party.rpId : "") },
      })
    : fail(res, 404, "That passkey was not found");
});

const removePasskey = forSignedIn(async function (req, res, user) {
  if (!reauthentication.check(HAXCMS, req, PASSKEYS_SCOPE)) {
    return res
      .status(403)
      .json(reauthentication.requiredResponse(PASSKEYS_SCOPE));
  }
  return passkeys.remove(HAXCMS, user, req.params.passkeyId)
    ? res.json({ status: 200, data: listed(req, user) })
    : fail(res, 404, "That passkey was not found");
});

module.exports = {
  addPasskey,
  changePassword,
  listPasskeys,
  passkeyOptions,
  removePasskey,
  renamePasskey,
};
