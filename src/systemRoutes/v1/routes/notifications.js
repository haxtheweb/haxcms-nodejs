const { HAXCMS } = require("../../../lib/HAXCMS.js");
const notifications = require("../../../lib/notifications.js");

/**
 * Notifications for the workbench bell (haxtheweb/issues#3172):
 * GET v1/notifications            everything the bell lists
 * GET v1/notifications/whats-new  the newest release's What's New entries
 * GET v1/notifications/tips       the tip pool, with today's tip marked
 *
 * Sources and the item contract are in src/lib/notifications.js.
 * Mirrors haxcms-php lib/systemRoutes/v1/notifications.php.
 */
function userOf(req) {
  const name =
    typeof HAXCMS.getRequestAuthenticatedUserName === "function"
      ? HAXCMS.getRequestAuthenticatedUserName(req)
      : "";
  return typeof name === "string" && name
    ? name
    : HAXCMS.getActiveUserName() || "";
}

async function listNotifications(req, res) {
  const items = await notifications.collectNotifications({
    HAXCMS,
    user: userOf(req),
    now: new Date(),
  });
  res.send({ status: 200, data: { items } });
}

async function whatsNew(req, res) {
  const latest = await notifications.latestRelease({ HAXCMS, now: new Date() });
  let version = null;
  try {
    version = await HAXCMS.getHAXCMSVersion();
  } catch {
    version = null;
  }
  res.send({
    status: 200,
    data: {
      version: version ? String(version).trim() : "",
      types: latest ? latest.types : [],
      release: latest ? latest.release : null,
    },
  });
}

async function tips(req, res) {
  const pool = await notifications.tipPool({ HAXCMS, now: new Date() });
  const today = pool ? notifications.tipOfTheDay(pool.items, new Date()) : null;
  res.send({
    status: 200,
    data: {
      types: pool ? pool.types : [],
      items: pool ? pool.items : [],
      today: today && today.uuid ? String(today.uuid) : "",
    },
  });
}

module.exports = { listNotifications, whatsNew, tips };
