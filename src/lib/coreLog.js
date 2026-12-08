"use strict";

// Core writes to the log (spec/13 section 7a; haxtheweb/issues#3485).
//
// Core hands its own server-side failures to the plugin log, the same way
// plugins use ctx.log, so a plugin that implements log.sink (the log plugin)
// sees what went wrong while someone works. Core never names that plugin: an
// entry goes to pluginSystem.log, which hands it to whichever plugin
// implements log.sink, or does nothing when none is on. Core keeps writing to
// the runtime's error output as before.
//
// Invariants:
// - logging never changes what a request answers or whether a write fails: an
//   entry is handed over after the fact, and a failure to log is swallowed;
// - an entry never holds a request or response body, a header value, a
//   token, page content, or an absolute path: a file is named by its path
//   inside the HAXcms root (sites/<name>/site.json) or the system config
//   folder (config/...), and a message has those paths replaced the same way;
// - with plugins off or none active, an entry costs one check
//   (pluginSystem.log returns at once).
//
// haxcms-php writes the same entries (lib/HAXCMSCoreLog.php); a route is named
// by its Express pattern here and by its request path there.

const path = require("path");

const MESSAGE_MAX = 300;

let pluginSystem = null;
function plugins() {
  // required when first used: pluginSystem loads HAXCMS, which loads the
  // outline classes that call into here
  if (!pluginSystem) {
    pluginSystem = require("./plugins/pluginSystem.js");
  }
  return pluginSystem;
}

function roots() {
  let haxcms = null;
  try {
    haxcms = require("./HAXCMS.js").HAXCMS;
  } catch {
    haxcms = null;
  }
  const out = [];
  if (haxcms && haxcms.configDirectory) {
    out.push([path.resolve(String(haxcms.configDirectory)), "config"]);
  }
  const root =
    (haxcms && haxcms.HAXCMS_ROOT) || process.env.HAXCMS_ROOT || null;
  if (root) {
    out.push([path.resolve(String(root)), ""]);
  }
  // the longest first, so the config folder inside the root is named as config
  return out.sort((a, b) => b[0].length - a[0].length);
}

/** A file's path inside the HAXcms root or the system config folder; never absolute. */
function relativePath(fullPath) {
  const full = path.resolve(String(fullPath || ""));
  for (const [root, label] of roots()) {
    if (full === root || full.startsWith(root + path.sep)) {
      const inside = path.relative(root, full).split(path.sep).join("/");
      return label ? (inside ? label + "/" + inside : label) : inside;
    }
  }
  return path.basename(full);
}

/** A message fit for the log: one line, no absolute HAXcms paths, at most 300 characters. */
function cleanMessage(value) {
  let text = String(value === undefined || value === null ? "" : value);
  for (const [root, label] of roots()) {
    if (root.length > 1) {
      text = text.split(root + path.sep).join(label ? label + "/" : "");
      text = text.split(root).join(label || ".");
    }
  }
  text = text.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return text.length <= MESSAGE_MAX
    ? text
    : text.substring(0, MESSAGE_MAX) + "…";
}

function errorMessage(error) {
  if (error && typeof error === "object" && error.message !== undefined) {
    return cleanMessage(error.message);
  }
  return cleanMessage(error);
}

/**
 * Hand one entry to the log. `site` (a HAXCMSSite or null) decides the
 * entry's scope: null is the system. Never throws and never waits on the
 * caller: the returned promise always resolves.
 */
function write(site, level, message) {
  try {
    return Promise.resolve(
      plugins().log(site || null, level, cleanMessage(message)),
    ).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

// the route a request matched, as its pattern when Express knows it, so an
// entry names the route and not one page's id
function routeOf(req) {
  if (!req) {
    return "";
  }
  if (req.route && req.route.path) {
    return String(req.baseUrl || "") + String(req.route.path);
  }
  return String(req.originalUrl || req.url || req.path || "").split("?")[0];
}

/** The request being handled, as "METHOD /route", or "" outside a request. */
function currentOperation() {
  let req = null;
  try {
    req = require("./requestContext.js").currentRequest();
  } catch {
    req = null;
  }
  return req ? String(req.method || "").toUpperCase() + " " + routeOf(req) : "";
}

/**
 * A write the fault-injection invariants cover failed (site.json, page
 * content, creating or deleting a page, site settings, an upload): what was
 * being done, the file inside the site, and why.
 */
function writeFailed(action, fullPath, error) {
  const op = currentOperation();
  return write(
    null,
    "error",
    (op ? op + ": " : "") +
      action +
      " " +
      relativePath(fullPath) +
      " failed: " +
      errorMessage(error),
  );
}

/** A site's site.json was refused on load: the site's folder name and why. */
function siteRefused(siteJsonPath, error) {
  const site = path.basename(path.dirname(String(siteJsonPath || "")));
  return write(
    null,
    "error",
    "site " +
      site +
      ": site.json (" +
      relativePath(siteJsonPath) +
      ") was refused on load: " +
      errorMessage(error),
  );
}

/**
 * Express middleware for the API routes: a response with a 5xx status is
 * logged as an error with the method, the route, the status and the error's
 * message (the error a handler threw, else the message the envelope sent).
 * Only reads what the route already answered; changes nothing.
 */
function apiErrorLogMiddleware(req, res, next) {
  const original = res.json;
  res.json = function (body) {
    try {
      if (
        res.statusCode >= 500 &&
        body &&
        typeof body === "object" &&
        body.data &&
        typeof body.data === "object" &&
        typeof body.data.message === "string"
      ) {
        res.locals.haxcmsErrorMessage = body.data.message;
      }
    } catch {
      // never in the way of the answer
    }
    return original.apply(this, arguments);
  };
  res.on("finish", () => {
    if (res.statusCode < 500) {
      return;
    }
    const thrown = res.locals && res.locals.haxcmsRouteError;
    const said = res.locals && res.locals.haxcmsErrorMessage;
    const reason = thrown ? errorMessage(thrown) : cleanMessage(said || "");
    write(
      null,
      "error",
      String(req.method || "").toUpperCase() +
        " " +
        routeOf(req) +
        " answered " +
        res.statusCode +
        (reason ? ": " + reason : ""),
    );
  });
  next();
}

module.exports = {
  write,
  writeFailed,
  siteRefused,
  apiErrorLogMiddleware,
  relativePath,
  cleanMessage,
};
