const { HAXCMS } = require("../../../lib/HAXCMS.js");
const accountEmail = require("../../../lib/accountEmail.js");
const mail = require("../../../lib/mail.js");
const reauthentication = require("../../../lib/reauthentication.js");
const { fail, forSignedIn, mailFailure } = require("./account.js");
const { isPlainBody, passAsUnknownRoute } = require("./reauthentication.js");

// Mail settings and sign-in links by email (haxtheweb/issues#3579, #3335):
//   GET    configuration/mail
//   PATCH  configuration/mail       { mailSettings }         system.mail
//   DELETE configuration/mail                                system.mail
//   POST   configuration/mail/test
//   POST   session/magic-link/request  { username }          anonymous
// The scope on the right is the fresh sign-in check the route asks for: who
// sets the mail server decides where sign-in links go.
const MAIL_SCOPE = "system.mail";

// a test goes to the person's own confirmed address, or to the From address;
// never to one named in the request
function testAddress(user) {
  return (
    accountEmail.describe(HAXCMS, user).email ||
    mail.readSettings(HAXCMS).fromAddress
  );
}

function answer(res, user) {
  return res.json({
    status: 200,
    data: Object.assign(mail.describe(HAXCMS), { testTo: testAddress(user) }),
  });
}

const getMail = forSignedIn(async function (req, res, user) {
  return answer(res, user);
});

const saveMail = forSignedIn(async function (req, res, user) {
  const checked = mail.checkSettings(
    isPlainBody(req.body) && isPlainBody(req.body.mailSettings)
      ? req.body.mailSettings
      : null,
    mail.readSettings(HAXCMS),
    mail.transports().map((one) => one.id),
  );
  // said before the nonce is used up, so it can be corrected and sent again
  if (checked.field) {
    return res.status(400).json({
      status: 400,
      data: {
        message: "The mail setting " + checked.field + " is not right",
        field: checked.field,
      },
    });
  }
  if (!reauthentication.check(HAXCMS, req, MAIL_SCOPE)) {
    return res.status(403).json(reauthentication.requiredResponse(MAIL_SCOPE));
  }
  await mail.saveSettings(HAXCMS, checked.settings);
  return answer(res, user);
});

const removeMail = forSignedIn(async function (req, res, user) {
  if (!reauthentication.check(HAXCMS, req, MAIL_SCOPE)) {
    return res.status(403).json(reauthentication.requiredResponse(MAIL_SCOPE));
  }
  await mail.clearSettings(HAXCMS);
  return answer(res, user);
});

const testMail = forSignedIn(async function (req, res, user) {
  const to = testAddress(user);
  const sent = await mail.send(HAXCMS, "test", to, {}, mail.languageOf(req));
  return sent.ok
    ? res.json({ status: 200, data: { sentTo: to } })
    : mailFailure(res, sent.reason);
});

/**
 * Ask for a sign-in link.
 * Security (SEC-MAGICLINK): the answer is the same, and comes before anything
 * is looked up, whether or not there is such an account; the link itself is
 * only ever in the message.
 */
function requestMagicLink(req, res, next) {
  if (!accountEmail.canSendLinks(HAXCMS)) {
    return passAsUnknownRoute(res, next);
  }
  if (!HAXCMS.isSameOriginRequest(req)) {
    return fail(res, 403, "Cross-origin request denied");
  }
  const username = isPlainBody(req.body) ? req.body.username : "";
  res.status(202).json({
    status: 202,
    data: {
      message: "If that account has an email address, a link is on its way",
    },
  });
  return accountEmail
    .sendLink(HAXCMS, username, mail.languageOf(req))
    .catch(() => {
      console.error("HAXCMS: a sign-in link could not be sent");
    });
}

module.exports = { getMail, removeMail, requestMagicLink, saveMail, testMail };
