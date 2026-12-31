const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { writeFileAtomic } = require("./ConfigStorage.js");
const { systemConfigStorage } = require("./systemConfigStore.js");
const { isHaxiamDeployment } = require("./magicLinks.js");
const reauthentication = require("./reauthentication.js");
const { getLanguage } = require("./languageRegistry.js");

// Mail delivery (haxtheweb/issues#3579): one SMTP server for the install,
// set in system settings, and one way to send through it.
// Parity with haxcms-php system/backend/php/lib/HAXCMSMail.php.
//
// Security (SEC-MAIL): the rules this file keeps.
//   - Nothing is sent until someone has set it up, and nothing is set up on
//     HAXiam, where a deployment decides this for everyone.
//   - The SMTP password is kept in private system config, never sent back by
//     any route, and only ever given to the server it was entered for:
//     changing the server, port or user name forgets it.
//   - A user name and password never travel over a connection that is not
//     encrypted, except to this same machine.
//   - From is the install's own address. A line break in an address, name or
//     subject is refused, so no header can be added.
//   - Every link starts with the address saved here, never the request's Host.
//   - Sending is limited per recipient and for the whole install, and the log
//     that counts it holds no address, only a keyed hash. What plugins send is
//     counted apart, so they can never use up the room sign-in links need.
//   - A plugin's message goes to addresses from its saved settings: its engine
//     (ctx.mail) checks that, and only hands over plain text.
//   - A plugin's message that could not be sent is kept in private system
//     config and tried again by the scheduler, for three days at most and
//     never more than 200 at a time. HAXcms's own messages are not kept: a
//     sign-in link expires, and nobody waits for it later.

const MAIL_KEY = "mail";
const SECURITY = ["starttls", "tls", "none"];
const TIMEOUT_MS = 15000;
const WINDOW_SECONDS = 15 * 60;
const PER_RECIPIENT = 3;
const PER_INSTALL = 60;
// what plugins send, counted apart from HAXcms's own messages
const PLUGIN_PER_RECIPIENT = 10;
const PLUGIN_PER_INSTALL = 60;
// messages from plugins that wait for another try
const QUEUE_MAX = 200;
const QUEUE_MS = 3 * 24 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const RETRY_MAX_MS = 24 * 60 * 60 * 1000;
// a run ends before the scheduler's own limit; the rest goes with the next
const QUEUE_RUN_MS = 30000;
// the server itself is the trouble: no message gets through
const SERVER_TROUBLE = {
  connect: "the mail server could not be reached",
  tls: "the mail server could not be reached over a secure connection",
  auth: "the mail server refused the user name or password",
};
const EMAIL =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
// any control character, so also a line break
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;

function isEmail(value) {
  return typeof value === "string" && value.length <= 254 && EMAIL.test(value);
}

/** Where mail can be set up at all. */
function isOffered(haxcms) {
  return !!haxcms && !isHaxiamDeployment(haxcms);
}

function readSettings(haxcms) {
  const empty = {
    host: "",
    port: 587,
    security: "starttls",
    username: "",
    password: "",
    fromAddress: "",
    fromName: "",
    replyTo: "",
    address: "",
  };
  let saved = null;
  try {
    saved = systemConfigStorage(haxcms, "secret-config").read(MAIL_KEY);
  } catch {
    saved = null;
  }
  return saved && typeof saved === "object" && !Array.isArray(saved)
    ? Object.assign(empty, saved)
    : empty;
}

function isSetUp(settings) {
  return (
    settings.host !== "" &&
    settings.fromAddress !== "" &&
    settings.address !== ""
  );
}

/** Whether mail can be sent right now. */
function isAvailable(haxcms) {
  return isOffered(haxcms) && isSetUp(readSettings(haxcms));
}

/** The settings as a person sees them: everything but the password. */
function describe(haxcms) {
  const settings = readSettings(haxcms);
  const hasPassword = settings.password !== "";
  delete settings.password;
  return Object.assign(settings, {
    hasPassword: hasPassword,
    ready: isOffered(haxcms) && isSetUp(settings),
  });
}

function isThisMachine(host) {
  return ["localhost", "127.0.0.1"].includes(host.toLowerCase());
}

/** The install's address as links start with it, or "" when it is not one. */
function cleanAddress(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return "";
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return "";
  }
  return url.origin + url.pathname.replace(/\/+$/, "") + "/";
}

/**
 * Check what someone wants to save against what is saved.
 * @returns {{settings: object}|{field: string}} the field that is wrong
 */
function checkSettings(input, current) {
  const given = input && typeof input === "object" ? input : {};
  const text = (name, max) => {
    const value = name in given ? given[name] : current[name];
    return typeof value === "string" &&
      value.length <= max &&
      !CONTROL.test(value)
      ? value.trim()
      : null;
  };
  const next = {
    host: text("host", 253),
    port: "port" in given ? Number(given.port) : current.port,
    security: text("security", 16),
    username: text("username", 254),
    fromAddress: text("fromAddress", 254),
    fromName: text("fromName", 120),
    replyTo: text("replyTo", 254),
    address: text("address", 500),
  };
  if (next.host === null || !HOST.test(next.host)) {
    return { field: "host" };
  }
  if (!Number.isInteger(next.port) || next.port < 1 || next.port > 65535) {
    return { field: "port" };
  }
  if (!SECURITY.includes(next.security)) {
    return { field: "security" };
  }
  if (next.username === null) {
    return { field: "username" };
  }
  if (!isEmail(next.fromAddress)) {
    return { field: "fromAddress" };
  }
  if (next.fromName === null) {
    return { field: "fromName" };
  }
  if (next.replyTo !== "" && !isEmail(next.replyTo)) {
    return { field: "replyTo" };
  }
  next.address = cleanAddress(next.address || "");
  if (next.address === "") {
    return { field: "address" };
  }
  // the saved password only ever goes to the server it was entered for
  const sameServer =
    next.host === current.host &&
    next.port === current.port &&
    next.username === current.username;
  const typed = typeof given.password === "string" ? given.password : "";
  if (typed.length > 1024 || typed.includes("\u0000")) {
    return { field: "password" };
  }
  next.password = typed !== "" ? typed : sameServer ? current.password : "";
  if (next.username === "") {
    next.password = "";
  } else if (next.password === "") {
    return { field: "password" };
  }
  if (
    next.security === "none" &&
    next.username !== "" &&
    !isThisMachine(next.host)
  ) {
    return { field: "security" };
  }
  return { settings: next };
}

async function saveSettings(haxcms, settings) {
  await systemConfigStorage(haxcms, "secret-config").write(MAIL_KEY, settings);
}

/** Stop sending mail, and forget the server and what was waiting for it. */
async function clearSettings(haxcms) {
  fs.rmSync(queueFolder(haxcms), { recursive: true, force: true });
  await systemConfigStorage(haxcms, "secret-config").write(MAIL_KEY, {});
}

function getLogPath(haxcms) {
  return path.join(
    path.dirname(reauthentication.getStorePath(haxcms)),
    "mailLog.json",
  );
}

/**
 * Count one message of a kind to a recipient, or say no.
 * Security (SEC-MAIL, SEC-RATELIMIT): a log that can't be read or written
 * says no.
 */
function takeTurn(haxcms, kind, to, now) {
  const seconds = Math.floor(
    (typeof now === "number" ? now : Date.now()) / 1000,
  );
  const who = crypto
    .createHmac("sha256", haxcms.privateKey + haxcms.salt)
    .update("haxcms-mail-log\n" + kind + "\n" + String(to).toLowerCase())
    .digest("base64url");
  const plugin = kind === "plugin";
  try {
    return reauthentication.withStoreLock(haxcms, function () {
      const logPath = getLogPath(haxcms);
      let sent = [];
      if (fs.existsSync(logPath)) {
        sent = JSON.parse(fs.readFileSync(logPath, "utf8")).sent;
        if (!Array.isArray(sent)) {
          return false;
        }
      }
      sent = sent.filter(
        (s) => s && Number.isInteger(s.at) && s.at > seconds - WINDOW_SECONDS,
      );
      if (
        sent.filter((s) => !!s.plugin === plugin).length >=
          (plugin ? PLUGIN_PER_INSTALL : PER_INSTALL) ||
        sent.filter((s) => s.who === who).length >=
          (plugin ? PLUGIN_PER_RECIPIENT : PER_RECIPIENT)
      ) {
        return false;
      }
      sent.push(
        Object.assign(
          { at: seconds, who: who },
          plugin ? { plugin: true } : {},
        ),
      );
      writeFileAtomic(logPath, JSON.stringify({ sent: sent }), 0o600, 0o700);
      return true;
    });
  } catch {
    return false;
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * What HAXcms writes in a language: mailMessages/<code>.json, the same files
 * as haxcms-php lib/mail-messages. {name} is filled in as plain text; a line
 * that is only {link} becomes a link in the HTML part. The registry names the
 * file, so what a request sends never becomes part of a path.
 * @returns {{code: string, dir: string, messages: object}|null}
 */
function inLanguage(language) {
  const tag = typeof language === "string" ? language.trim() : "";
  if (tag === "" || tag.length > 35) {
    return null;
  }
  const found = getLanguage(tag) || getLanguage(tag.split(/[-_]/)[0]);
  const code = found ? found.locale || found.code : "";
  const file = path.join(__dirname, "mailMessages", code + ".json");
  if (code === "" || !fs.existsSync(file)) {
    return null;
  }
  return {
    code: code,
    dir: found.dir === "rtl" ? "rtl" : "ltr",
    messages: JSON.parse(fs.readFileSync(file, "utf8")),
  };
}

/**
 * The language to write to whoever sent this request in: the first one in its
 * Accept-Language that HAXcms has, else English. The workbench sends the
 * language it is shown in; anything else sends its browser's.
 */
function languageOf(req) {
  const header = req && req.headers ? req.headers["accept-language"] : "";
  const tags =
    typeof header === "string" ? header.slice(0, 500).split(",") : [];
  for (const tag of tags.slice(0, 20)) {
    const found = inLanguage(tag.split(";")[0]);
    if (found) {
      return found.code;
    }
  }
  return "en";
}

function htmlPage(subject, body, language) {
  const { code, dir } = inLanguage(language) || { code: "en", dir: "ltr" };
  return (
    '<!doctype html><html lang="' +
    code +
    '" dir="' +
    dir +
    '"><head><meta charset="utf-8"><title>' +
    escapeHtml(subject) +
    '</title></head><body style="font-family:sans-serif;font-size:16px;line-height:1.5">' +
    body +
    "</body></html>"
  );
}

/**
 * A plugin's message: its text as it is, and an HTML part made from it. An
 * empty line starts a paragraph; a line that is only a web address is a link.
 */
function composeText(subject, text, language) {
  const body = text.replace(/^\n+/, "").replace(/(?<!\n)\n+$/, "");
  const html = body
    .split(/\n{2,}/)
    .map((paragraph) => {
      const lines = paragraph.split("\n").map((line) => {
        const escaped = escapeHtml(line);
        return /^https?:\/\/[\x21-\x7e]+$/.test(line)
          ? '<a href="' + escaped + '">' + escaped + "</a>"
          : escaped;
      });
      return "<p>" + lines.join("<br>") + "</p>";
    })
    .join("");
  return {
    subject: subject,
    text: body + "\n",
    html: htmlPage(subject, html, language),
  };
}

/** One of the messages in mailMessages/, filled in; English when there is no such language. */
function compose(kind, values, language) {
  const { messages } = inLanguage(language) || inLanguage("en");
  const fill = (text) =>
    text.replace(/\{(\w+)\}/g, (all, name) =>
      Object.prototype.hasOwnProperty.call(values, name)
        ? String(values[name])
        : all,
    );
  const lines = messages[kind].lines;
  return {
    subject: fill(messages[kind].subject),
    text: lines.map(fill).join("\n\n") + "\n",
    html: htmlPage(
      fill(messages[kind].subject),
      lines
        .map((line) => {
          const text = escapeHtml(fill(line));
          if (line === "{link}") {
            return '<p><a href="' + text + '">' + text + "</a></p>";
          }
          return line === "{code}"
            ? '<p style="font-size:28px;font-weight:bold;letter-spacing:4px">' +
                text +
                "</p>"
            : "<p>" + text + "</p>";
        })
        .join(""),
      language,
    ),
  };
}

/** How the person's site is named in a message: its host and path. */
function siteLabel(address) {
  return address.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

// tests put a function here, so no test sends real mail
let capture = null;
function captureMail(fn) {
  capture = fn;
}

async function deliver(settings, message) {
  if (capture) {
    return capture(message, settings);
  }
  const { createTransport } = await import("nodemailer");
  const transport = createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.security === "tls",
    requireTLS: settings.security === "starttls",
    ignoreTLS: settings.security === "none",
    auth:
      settings.username === ""
        ? undefined
        : { user: settings.username, pass: settings.password },
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  try {
    await transport.sendMail(message);
  } finally {
    transport.close();
  }
}

// what went wrong, in one word, with nothing of the server's own answer
function reasonFor(error) {
  const code = error && typeof error.code === "string" ? error.code : "";
  if (code === "EAUTH" || code === "ENOAUTH" || code === "EOAUTH2") {
    return "auth";
  }
  if (code === "EENVELOPE" || code === "EMESSAGE") {
    return "refused";
  }
  if (code === "ETLS" || /TLS|SSL|certificate/i.test(String(error?.message))) {
    return "tls";
  }
  return "connect";
}

/**
 * Send one of the messages in mailMessages/. Never throws.
 * @param {string} kind signIn | verify | test
 * @param {string} to one address, from saved config or an account
 * @param {object|function} values what the message fills in; a function is
 *   only called once the message may be sent
 * @param {string} language what to write it in (languageOf)
 * @returns {Promise<{ok: boolean, reason: string}>} reason is "" | off |
 *   recipient | limit | auth | tls | refused | connect
 */
async function send(haxcms, kind, to, values = {}, language = "en") {
  const settings = readSettings(haxcms);
  if (!isOffered(haxcms) || !isSetUp(settings)) {
    return { ok: false, reason: "off" };
  }
  if (!isEmail(to)) {
    return { ok: false, reason: "recipient" };
  }
  if (!takeTurn(haxcms, kind, to)) {
    return { ok: false, reason: "limit" };
  }
  return hand(
    settings,
    (site) => {
      const filled = typeof values === "function" ? values() : values;
      return compose(kind, Object.assign({ site: site }, filled), language);
    },
    to,
  );
}

/** Give one message to the server. Never throws. */
async function hand(settings, composed, to, replyTo) {
  const site = siteLabel(settings.address);
  try {
    const message = composed(site);
    if (CONTROL.test(message.subject)) {
      return { ok: false, reason: "refused" };
    }
    await deliver(
      settings,
      Object.assign(message, {
        from: {
          name: settings.fromName || site,
          address: settings.fromAddress,
        },
        to: { name: "", address: to },
        replyTo: replyTo || settings.replyTo || undefined,
        headers: { "Auto-Submitted": "auto-generated" },
      }),
    );
    return { ok: true, reason: "" };
  } catch (e) {
    const reason = reasonFor(e);
    console.error("HAXCMS: a message could not be sent (" + reason + ")");
    // a 4xx answer means not now, such as a mailbox that is full
    const notNow =
      reason === "refused" && e.responseCode >= 400 && e.responseCode < 500;
    return Object.assign(
      { ok: false, reason: reason },
      notNow ? { notNow: true } : {},
    );
  }
}

/**
 * A site's address on this install, or the install's own (no name): from the
 * mail settings, never the request. "" when mail is not set up. A server that
 * serves one site has no folder in its address.
 */
function siteAddress(haxcms, name) {
  const address = isAvailable(haxcms) ? readSettings(haxcms).address : "";
  const single = haxcms.runtimeServerMode
    ? haxcms.runtimeServerMode === "single-site"
    : haxcms.operatingContext === "single";
  return address === "" || !name || single
    ? address
    : address +
        (haxcms.sitesDirectory || "_sites") +
        "/" +
        encodeURIComponent(name) +
        "/";
}

// messages plugins handed over, sent one after another
let later = [];
let sending = null;

/**
 * Send a plugin's message once the request that caused it has been answered.
 * @param {object} message plugin, to, subject, text, replyTo; checked by the
 *   plugin engine (spec/13 section 4b), checked again here
 */
function sendLater(haxcms, message) {
  later.push([haxcms, message]);
  if (!sending) {
    sending = new Promise((resolve) => setImmediate(resolve)).then(sendWaiting);
  }
}

/** Send what is waiting. A server that can't be reached is tried once, not once for each message. */
async function sendWaiting() {
  try {
    while (later.length > 0) {
      const now = later;
      later = [];
      let down = false;
      for (const [haxcms, message] of now) {
        if (down) {
          queue(haxcms, message);
          continue;
        }
        const r = await sendForPlugin(haxcms, message);
        down = r.reason in SERVER_TROUBLE;
        if (!r.ok) {
          const kept = canWait(r) && queue(haxcms, message);
          logNotSent(message, r.reason, kept);
        }
      }
    }
  } finally {
    sending = null;
  }
}

function logNotSent(message, reason, waits) {
  console.error(
    "HAXCMS: a message from the plugin " +
      String(message.plugin).replace(/[^a-z0-9-]/g, "") +
      " was not sent (" +
      reason +
      ")" +
      (waits ? " and will be tried again" : ""),
  );
}

/** Whether another try can help. */
function canWait(answer) {
  return (
    answer.reason in SERVER_TROUBLE ||
    answer.reason === "limit" ||
    answer.notNow === true
  );
}

function queueFolder(haxcms) {
  return path.join(
    path.dirname(reauthentication.getStorePath(haxcms)),
    "mailQueue",
  );
}

/** The files of the messages that wait, the oldest first. */
function queued(haxcms) {
  try {
    return fs
      .readdirSync(queueFolder(haxcms))
      .filter((name) => /^\d{13}-[0-9a-f]{16}\.json$/.test(name))
      .sort();
  } catch {
    return [];
  }
}

const isOver = (name, now) => now - Number(name.slice(0, 13)) > QUEUE_MS;

let inOrder = 0;

/** Keep a message for the scheduler to try again. @returns {boolean} whether it was kept */
function queue(haxcms, message) {
  const folder = queueFolder(haxcms);
  const now = Date.now();
  try {
    let waiting = 0;
    for (const name of queued(haxcms)) {
      if (isOver(name, now)) {
        fs.rmSync(path.join(folder, name), { force: true });
      } else {
        waiting++;
      }
    }
    if (waiting >= QUEUE_MAX) {
      console.error("HAXCMS: too many messages are waiting to be sent");
      return false;
    }
    // messages of the same moment stay in order
    inOrder = (inOrder + 1) % 0x100000000;
    const order = inOrder.toString(16).padStart(8, "0");
    writeFileAtomic(
      path.join(
        folder,
        `${now}-${order}${crypto.randomBytes(4).toString("hex")}.json`,
      ),
      JSON.stringify({ message: message }),
      0o600,
      0o700,
    );
  } catch {
    return false;
  }
  // the scheduler learns that there is something to do
  require("./scheduler.js").changed(haxcms.configDirectory);
  return true;
}

/** Whether a message from a plugin waits for another try. */
function hasQueued(haxcms) {
  return queued(haxcms).length > 0;
}

/**
 * Try the messages that wait again. For the scheduler: throws when the server
 * is the trouble, so it is asked again after 5 minutes, then 15, 45 and so on,
 * and an administrator sees why. A message for one mailbox that said not now
 * waits as long on its own.
 * @param {number} [now]
 */
async function sendQueued(haxcms, now = Date.now()) {
  const folder = queueFolder(haxcms);
  const started = Date.now();
  for (const name of queued(haxcms)) {
    if (Date.now() - started > QUEUE_RUN_MS) {
      return;
    }
    const file = path.join(folder, name);
    let kept = null;
    try {
      kept = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      // sent or given up on meanwhile, or not readable
    }
    const message = kept && kept.message;
    if (!message || typeof message !== "object" || isOver(name, now)) {
      if (message) {
        logNotSent(message, "after three days", false);
      }
      fs.rmSync(file, { force: true });
      continue;
    }
    if (kept.next > now) {
      continue;
    }
    const r = await sendForPlugin(haxcms, message);
    if (r.reason in SERVER_TROUBLE) {
      throw new Error(SERVER_TROUBLE[r.reason]);
    }
    if (r.reason === "limit" || r.reason === "off") {
      // the next run
      continue;
    }
    if (r.notNow) {
      const tries = (kept.tries || 0) + 1;
      const wait = Math.min(
        RETRY_MS * 3 ** (Math.min(tries, 10) - 1),
        RETRY_MAX_MS,
      );
      writeFileAtomic(
        file,
        JSON.stringify({ message: message, tries: tries, next: now + wait }),
        0o600,
        0o700,
      );
      continue;
    }
    if (!r.ok) {
      logNotSent(message, r.reason, false);
    }
    fs.rmSync(file, { force: true });
  }
}

/** Resolves once every message handed over so far was sent or given up on. */
async function whenSent() {
  while (sending) {
    await sending;
  }
}

/** One message of a plugin's, now. Never throws. Answers as send() does. */
async function sendForPlugin(haxcms, message) {
  const settings = readSettings(haxcms);
  if (!isOffered(haxcms) || !isSetUp(settings)) {
    return { ok: false, reason: "off" };
  }
  if (
    !isEmail(message.to) ||
    (message.replyTo !== "" && !isEmail(message.replyTo))
  ) {
    return { ok: false, reason: "recipient" };
  }
  if (!takeTurn(haxcms, "plugin", message.to)) {
    return { ok: false, reason: "limit" };
  }
  return hand(
    settings,
    () => composeText(message.subject, message.text, message.language),
    message.to,
    message.replyTo,
  );
}

module.exports = {
  WINDOW_SECONDS,
  captureMail,
  checkSettings,
  clearSettings,
  compose,
  describe,
  getLogPath,
  hasQueued,
  isAvailable,
  isEmail,
  isOffered,
  languageOf,
  readSettings,
  saveSettings,
  send,
  sendLater,
  sendQueued,
  siteAddress,
  whenSent,
};
