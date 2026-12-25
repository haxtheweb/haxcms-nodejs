// A bearer token a plugin issued (the oauth plugin's), accepted as the person who approved it.
//
// Core's own access token is a JWT. A bearer that is anything else is offered to the plugins, once, before any route
// checks who is calling: the system engine fires rest.before.request (haxcms-plugins spec/06) and a plugin that knows
// the token either refuses it or names the person as subject.user. The rest of core then sees an ordinary signed-in
// request. Mirrored in haxcms-php (lib/plugins/HAXCMSPluginCredential.php).
//
// Security (SEC-SESSION), invariants:
// - a token is only ever as good as the plugin's answer for this one request: its method, its path and, for a plugin's
//   own operation, which one; a write the person did not approve is refused here, before the route;
// - the access token made for the rest of the request never leaves the server. The one route that answers with the
//   caller's own token gives back the one the caller sent, and the routes that hand out new ones are refused;
// - the request keeps no cookie, so a session that came along with it can never add to what the token allows;
// - a deployment with IAM (HAXiam) accepts no plugin token;
// - what is decided on is what the router serves. Routes are also mounted under <sites folder>/*, where * spans
//   slashes and letter case does not count, so an address that names both APIs (/x/api/.../system/api/...) could be
//   read here as a site route and served as a system route: it is refused. The site is the folder the site API itself
//   reads from the address (the first one after the sites folder), or none.
const pluginSystem = require("./pluginSystem.js");

const JWT_SHAPE = /^[^.\s]+\.[^.\s]+\.[^.\s]+$/;
// the session answers a client needs to work as the person; every other one signs in, out or hands out tokens
const SESSION_READS = new Set([
  "v1/session",
  "v1/session/user",
  "v1/session/connection-settings",
]);

// every /system/api or /x/api an address names, in any letter case: the router matches in any case
const API_MARK = /\/(?:system|x)\/api(?=\/|$)/gi;

/**
 * The API path without the site's folder or the install's own, and the site named in it. null for an address that
 * names no API, { ambiguous: true } for one that names more than one.
 * @param {string} url
 * @param {string} [sitesDirectory] the install's sites folder; both usual names when not given
 */
function apiPathOf(url, sitesDirectory) {
  const full = String(url || "").split("?")[0];
  const marks = [...full.matchAll(API_MARK)];
  if (!marks.length) {
    return null;
  }
  // Security (SEC-ROUTE): one address, one API
  if (marks.length > 1) {
    return { ambiguous: true };
  }
  const at = marks[0].index;
  // .../_sites/<site>/x/api/...: the same folder the site API reads (getSiteNameFromSiteApiRequestPath in app.js)
  const folders = sitesDirectory
    ? [String(sitesDirectory)]
    : ["_sites", "sites"];
  const before = full
    .slice(0, at)
    .split("/")
    .filter((s) => s !== "");
  const folder = before.findIndex((s) => folders.includes(s));
  const site = folder === -1 ? "" : before[folder + 1] || "";
  try {
    return {
      path: full.slice(at),
      site: site ? decodeURIComponent(site) : null,
    };
  } catch {
    // no site has a name that does not decode
    return null;
  }
}

/** The plugin operation a path is, when it is one: { plugin, operationId } with a null operationId for any other route
 * under plugins/<id>/ (enable, settings, assets), or null for a core route. */
function pluginOperationOf(h, method, path, match) {
  const m = /^\/(system|x)\/api\/v1\/plugins\/([^/]+)(\/.*)?$/i.exec(path);
  // contributions, elements.json, webmcp.json and openapi.* are core's own, not plugin ids (spec/05)
  if (!m || /^contributions$|\./i.test(m[2])) {
    return null;
  }
  const p = h.get(m[2]);
  const found =
    p && p.status === "active"
      ? match(
          p,
          method,
          m[3] || "/",
          m[1].toLowerCase() === "x" ? "site" : "system",
        )
      : null;
  return { plugin: m[2], operationId: found ? found.operationId : null };
}

/**
 * @param {object} HAXCMS
 * @param {{ matchOperation: Function, pluginRequestHeaders: Function }} routes  from pluginRoutes.js
 * @returns {Function} express middleware
 */
function pluginCredentialMiddleware(HAXCMS, routes) {
  return async (req, res, next) => {
    const sent = String((req.headers && req.headers.authorization) || "");
    const bearer = /^bearer\s+(\S+)$/i.exec(sent.trim());
    if (
      !bearer ||
      JWT_SHAPE.test(bearer[1]) ||
      process.env.HAXCMS_PLUGINS === "off" ||
      HAXCMS.HAXCMS_DISABLE_JWT_CHECKS ||
      (typeof HAXCMS.isIAMEnabled === "function" && HAXCMS.isIAMEnabled())
    ) {
      return next();
    }
    const api = apiPathOf(req.originalUrl || req.url, HAXCMS.sitesDirectory);
    if (!api) {
      return next();
    }
    const refuse = (status, message) => {
      if (status === 401) {
        res.set("WWW-Authenticate", 'Bearer error="invalid_token"');
      }
      return res.status(status).json({ status, data: { message } });
    };
    try {
      const h = await pluginSystem.systemHost({ user: null });
      if (!h || !h.plugins.some((p) => p.status === "active")) {
        return next();
      }
      if (api.ambiguous) {
        return refuse(400, "this address names more than one API");
      }
      const method = String(req.method || "GET").toUpperCase();
      // routes match in any letter case, so what is decided on is one spelling; ids and names keep theirs
      const path = api.path.toLowerCase().replace(/\/+$/, "");
      const answer = await h.fire("rest.before.request", {
        method,
        path,
        operationId: null,
        plugin: null,
        ...pluginOperationOf(h, method, api.path, routes.matchOperation),
        site: api.site,
        headers: routes.pluginRequestHeaders(req.headers),
        query: req.query || {},
        body: {},
        user: null,
      });
      await pluginSystem.settle(h);
      if (answer && answer.veto) {
        return refuse(answer.veto.status || 403, answer.veto.message);
      }
      const user = answer && answer.subject && answer.subject.user;
      if (
        !user ||
        typeof user.id !== "string" ||
        user.id === "" ||
        !HAXCMS.validateUser(user.id)
      ) {
        // no plugin knows it: the route answers as it does for any bearer it cannot use
        return next();
      }
      const suffix = path.replace(/^\/system\/api\//, "");
      if (
        suffix.startsWith("v1/session") &&
        !(method === "GET" && SESSION_READS.has(suffix))
      ) {
        return refuse(403, "access denied");
      }
      req.haxcmsPresentedBearer = bearer[1];
      req.headers.authorization = `Bearer ${HAXCMS.getJWT(user.id)}`;
      delete req.headers.cookie;
      req.cookies = {};
      return next();
    } catch (e) {
      console.warn(`plugin credential: ${e && e.message}`);
      return refuse(503, "this token could not be checked; try again");
    }
  };
}

module.exports = { pluginCredentialMiddleware, apiPathOf };
