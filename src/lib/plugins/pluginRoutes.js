// DRAFT (plugin platform, contingent on https://github.com/haxtheweb/haxcms-plugins/pull/15).
//
// Mounts plugin operations (spec/05): each plugin's config/openapi.yaml paths live under
//   site scope    /x/api/v1/plugins/<id>/...        (and /<sitesDirectory>/<site>/x/api/v1/plugins/<id>/...)
//   system scope  /system/api/v1/plugins/<id>/...
// The engine enforces each operation's declared security from the credentials app.js resolved for the request.
// Core's own routes here are the plugin registry and enablement (spec/03, The plugin registry):
//   GET  /system/api/v1/plugins                  the registry for the system        (JWT + user token)
//   POST /system/api/v1/plugins/<id>/enable      enable for the whole system        (JWT + user token)
//   POST /system/api/v1/plugins/<id>/disable
//   GET  /x/api/v1/plugins                       the registry as one site sees it   (JWT + site token)
//   POST /x/api/v1/plugins/<id>/enable           enable for that site               (JWT + site token)
//   POST /x/api/v1/plugins/<id>/disable
//   GET, POST .../plugins/<id>/settings          a plugin's settings form and values; secrets are write-only
//   GET  .../plugins/<id>/assets/<path>          one of its front-end files (frontend/dist), no credentials
//   GET  /x/api/v1/plugins/<id>/unpacked/<path>  a file of a package it unpacked in the site, sandboxed, no credentials
//   GET  .../plugins/openapi.json|yaml           what the plugins that are on add to the API, for that scope
//   GET  .../plugins/<id>/openapi.json|yaml      the same for one plugin
//   POST /x/api/v1/plugins/insights.check        results plugins add to core's screens (JWT + site token)
//   GET  /system/api/v1/plugins/<id>/page/<tag>  one of its admin elements on a page of its own, no credentials
// assets, unpacked, page, openapi.json, openapi.yaml, enable, disable and settings are reserved sub-paths: a plugin operation cannot
// take them. PLATFORM_ROUTES, SITE_PLATFORM_ROUTES and SYSTEM_PLATFORM_ROUTES below are the list, and src/openapi documents each entry.
const pluginSystem = require("./pluginSystem.js");
const { insightsCheck } = require("./insightsCheck.js");
const { packageFileFor, packageHeaders } = require("./pluginFiles.js");
const { localizeContributions } = require("./pluginLocales.js");
const reauthentication = require("../reauthentication.js");
const fs = require("fs");
const path = require("path");

// plugin registries and openapi files are YAML or JSON
function loadYaml() {
  return require("yaml");
}
function readYaml(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return file.endsWith(".json") ? JSON.parse(text) : loadYaml().parse(text);
  } catch {
    return null;
  }
}
/** frontEnd() lists for a host; empty when the engine cannot answer (an older spec copy, a failure). */
function frontEndLists(h, req, site) {
  try {
    const { HAXCMS } = require("../HAXCMS.js");
    const { baseUrl } = require("./pluginFrontEnd.js");
    const name =
      site && site.manifest && site.manifest.metadata
        ? site.manifest.metadata.site.name
        : "";
    return h.frontEnd(baseUrl(HAXCMS, req, name));
  } catch (e) {
    console.warn(`plugin front end: ${e && e.message}`);
    return { merlin: [], admin: [], webmcp: [] };
  }
}
function readRegistry(dir, name) {
  const d = path.join(dir, "registries", name);
  if (!fs.existsSync(d)) {
    return [];
  }
  return fs
    .readdirSync(d)
    .filter((f) => /\.(ya?ml|json)$/.test(f))
    .sort()
    .map((f) => readYaml(path.join(d, f)))
    .filter(Boolean);
}

/**
 * The routes core answers itself under .../plugins, the same at system scope (/system/api/v1/plugins) and site scope
 * (/x/api/v1/plugins). Both OpenAPI specs document exactly these; "credentials" false means no sign-in is asked for.
 */
const PLATFORM_ROUTES = [
  { method: "get", path: "", handler: "registry", credentials: true },
  {
    method: "get",
    path: "/contributions",
    handler: "contributions",
    credentials: true,
  },
  {
    method: "get",
    path: "/openapi.json",
    handler: "contract",
    credentials: true,
  },
  {
    method: "get",
    path: "/openapi.yaml",
    handler: "contract",
    credentials: true,
  },
  {
    method: "post",
    path: "/{plugin}/enable",
    handler: "enable",
    credentials: true,
  },
  {
    method: "post",
    path: "/{plugin}/disable",
    handler: "disable",
    credentials: true,
  },
  {
    method: "get",
    path: "/{plugin}/settings",
    handler: "settings",
    credentials: true,
  },
  {
    method: "post",
    path: "/{plugin}/settings",
    handler: "saveSettings",
    credentials: true,
  },
  {
    method: "get",
    path: "/{plugin}/openapi.json",
    handler: "pluginContract",
    credentials: true,
  },
  {
    method: "get",
    path: "/{plugin}/openapi.yaml",
    handler: "pluginContract",
    credentials: true,
  },
  {
    method: "get",
    path: "/{plugin}/assets/{assetPath}",
    handler: "asset",
    credentials: false,
  },
  // the plugin element registry (spec/07 8.3): wc-autoload merges it after the built-in wc-registry.json
  {
    method: "get",
    path: "/elements.json",
    handler: "elements",
    credentials: false,
  },
  // the WebMCP tools for anyone (spec/07 7.3): the page shell names it when it lists something
  {
    method: "get",
    path: "/webmcp.json",
    handler: "webmcp",
    credentials: false,
  },
];

/** The routes core answers itself under .../plugins at site scope only, in the same shape. */
const SITE_PLATFORM_ROUTES = [
  // a file of a package the plugin unpacked in the site (spec/07 8.4), in an origin of its own
  {
    method: "get",
    path: "/{plugin}/unpacked/{filePath}",
    handler: "packageFile",
    credentials: false,
  },
  // a page's content as the plugins leave it for visitors (spec/07 8.3): the page shell names it when one changes content
  {
    method: "get",
    path: "/content.html",
    handler: "pageContent",
    credentials: false,
  },
  // what the plugins' blocks track (spec/07 8.3), for learner progress: the page shell names it when it lists something
  {
    method: "get",
    path: "/xapi.json",
    handler: "xapi",
    credentials: false,
  },
  // core's side of the insights.check contract (insightsCheck.js), at the contract's own name: a dot is never in a
  // plugin id
  {
    method: "post",
    path: "/insights.check",
    handler: "insightsCheck",
    credentials: true,
  },
];

/** The routes core answers itself under .../plugins at system scope only, in the same shape. */
const SYSTEM_PLATFORM_ROUTES = [
  {
    method: "get",
    path: "/{plugin}/page/{tag}",
    handler: "page",
    credentials: false,
  },
];

const USER_TOKEN_REQUIRED =
  "X-HAXCMS-User-Token header is required for this endpoint";
const SITE_TOKEN_REQUIRED =
  "X-HAXCMS-Site-Token header is required for this endpoint";

/**
 * Security (SEC-ROUTE): what an operation's declared security asks of this request, decided here before the engine
 * is called. Returns null when the call may go ahead as it is, "none" when it goes ahead as an anonymous call, or
 * the 401 body that refuses it. The same rule as haxcms-php HAXCMSPluginRoutes::operationAccess.
 *  - x-hax-public: nothing is asked;
 *  - a requirement is met when every scheme in it is: bearerAuth by the access token, siteTokenHeader by this
 *    site's token (a user token never stands in for it), userTokenHeader by the user token or, on a site route,
 *    by that site's token; a scheme this backend does not know is never met;
 *  - an empty requirement next to a real one ({} with { bearerAuth }) makes the operation optional: a caller who
 *    meets none of the real ones is anonymous;
 *  - no security at all, or {} alone, fails closed: the full credentials of the scope are required.
 * @param {object} op     the engine's record of the operation (public, security)
 * @param {object} auth   { jwt, userToken, siteToken }
 * @param {string} scope  "site" or "system"
 * @returns {null|string|{error: string}}
 */
function operationAccess(op, auth, scope) {
  if (op && op.public) {
    return null;
  }
  const isRequirement = (req) =>
    !!req && typeof req === "object" && !Array.isArray(req);
  const declared = Array.isArray(op && op.security) ? op.security : [];
  let real = declared.filter(
    (req) => isRequirement(req) && Object.keys(req).length > 0,
  );
  let optional = declared.some(
    (req) => isRequirement(req) && Object.keys(req).length === 0,
  );
  if (real.length === 0) {
    real = [
      scope === "site"
        ? { bearerAuth: [], siteTokenHeader: [] }
        : { bearerAuth: [], userTokenHeader: [] },
    ];
    optional = false;
  }
  const jwt = !!(auth && auth.jwt);
  const has = new Map([
    ["bearerAuth", jwt],
    ["siteTokenHeader", jwt && !!auth.siteToken],
    [
      "userTokenHeader",
      jwt && (!!auth.userToken || (scope === "site" && !!auth.siteToken)),
    ],
  ]);
  let needsSite = false;
  for (const req of real) {
    const schemes = Object.keys(req);
    if (schemes.includes("siteTokenHeader")) {
      needsSite = true;
    }
    if (schemes.every((scheme) => has.get(scheme) === true)) {
      return null;
    }
  }
  if (optional) {
    return "none";
  }
  if (!jwt) {
    return { error: "unauthorized" };
  }
  return { error: needsSite ? SITE_TOKEN_REQUIRED : USER_TOKEN_REQUIRED };
}

/**
 * Security (SEC-SESSION): the request's headers as a plugin gets them. The Cookie header carries the HttpOnly
 * refresh token, which is core's alone, so it is never handed over; Authorization is (spec/12: a plugin that issues
 * its own tokens reads them there). The same rule as haxcms-php HAXCMSPluginRoutes::requestHeaders.
 * @param {object} headers  req.headers
 * @returns {object}
 */
function pluginRequestHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    if (String(name).toLowerCase() !== "cookie") {
      out[name] = value;
    }
  }
  return out;
}

/** The headers for a plugin's own operation: a token a plugin issued (pluginCredential.js) as the caller sent it. */
function presentedHeaders(req) {
  const out = pluginRequestHeaders(req.headers);
  if (req.haxcmsPresentedBearer) {
    out.authorization = `Bearer ${req.haxcmsPresentedBearer}`;
  }
  return out;
}

/** Finds the operation whose path template matches; scope must match too. */
function matchOperation(p, method, rest, scope) {
  for (const [operationId, op] of Object.entries(p.ops)) {
    if (op.verb !== String(method).toLowerCase() || op.scope !== scope) {
      continue;
    }
    const names = [];
    const re = new RegExp(
      "^" +
        op.path
          .replace(/[.*+?^$()|[\]\\]/g, "\\$&")
          .replace(/\\?\{([^}]+)\\?\}/g, (m, n) => {
            names.push(n);
            return "([^/]+)";
          }) +
        "$",
    );
    const mm = re.exec(rest);
    if (mm) {
      return {
        operationId,
        params: Object.fromEntries(
          names.map((n, i) => [n, decodeURIComponent(mm[i + 1])]),
        ),
      };
    }
  }
  return null;
}

/**
 * The document around one of a plugin's admin elements: a page of its own, for something the dashboard has no place
 * for (the oauth plugin's approval page). Core writes all of it; the plugin only names the element.
 */
function pluginPage(tag, title, src) {
  const esc = (s) =>
    String(s).replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<script type="module" src="${esc(src)}"></script>
</head>
<body>
<main><${tag}></${tag}></main>
</body>
</html>
`;
}

// Security (SEC-HEADERS): a page where someone approves something is never framed, runs only this server's own scripts
// and talks only to this server.
const PLUGIN_PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/**
 * @param {object} app      the express app
 * @param {object} deps     functions app.js already has:
 *   resolveSite(req)        -> HAXCMSSite or null (multisite path, auth context, payload, referer)
 *   resolveAuth(req, site)  -> { userName, jwt: bool, userToken: bool, siteToken: bool }
 *   basePath                -> the HAXcms base path ("/")
 *   sitesDirectory          -> "sites"
 */
/**
 * The fresh sign-in check a plugin operation or enable asks for (spec/05, haxtheweb/issues#3505).
 * @param {object} req the request
 * @param {string|null|undefined} scope the scope it needs, when it needs one
 * @returns {{scope: string|null, refused: object|null}} scope: the one the caller proved, to hand to the engine;
 *   refused: the 403 body when a check is needed and the request carries no good nonce for it
 */
function presentedReauth(req, scope) {
  if (typeof scope !== "string" || scope === "") {
    return { scope: null, refused: null };
  }
  // required lazily: HAXCMS.js requires the modules that require this one
  const { HAXCMS } = require("../HAXCMS.js");
  return reauthentication.check(HAXCMS, req, scope)
    ? { scope, refused: null }
    : { scope: null, refused: reauthentication.requiredResponse(scope) };
}

function mountPluginRoutes(app, deps) {
  const credentialsOf = (auth) =>
    auth.jwt && (auth.userToken || auth.siteToken)
      ? "both"
      : auth.jwt
        ? "jwt"
        : "none";
  const userOf = (auth) =>
    auth.userName
      ? {
          id: auth.userName,
          name: auth.userName,
          displayName: auth.userName,
          roles: ["admin"],
          avatar: null,
        }
      : null;

  const handle = (scope) => async (req, res) => {
    try {
      // system-scope operations run on the system engine, never on some site's (spec/13 section 8b)
      const site =
        scope === "system"
          ? null
          : await deps.resolveSite(req).catch(() => null);
      if (scope !== "system" && !site) {
        return res.status(404).json({
          status: 404,
          data: {
            message: "Unable to resolve site context for plugin route",
          },
        });
      }
      const auth = deps.resolveAuth(req, site);
      const h =
        scope === "system"
          ? await pluginSystem.systemHost({ user: userOf(auth) })
          : await pluginSystem.host(site, { user: userOf(auth) });
      const id = req.params.plugin;
      // the last wildcard is the operation path (the first, on /<sites>/*/x/api/..., is the site path)
      const rest =
        "/" +
        String(
          (req.params[1] !== undefined ? req.params[1] : req.params[0]) || "",
        ).replace(/^\/+/, "");
      const p = h.get(id);
      if (!p || p.status !== "active") {
        return res
          .status(404)
          .json({ status: 404, data: { message: "not found" } });
      }
      // find the operation whose path template matches (scope must match too)
      const match = matchOperation(p, req.method, rest, scope);
      if (!match) {
        return res
          .status(404)
          .json({ status: 404, data: { message: "not found" } });
      }
      const access = operationAccess(p.ops[match.operationId], auth, scope);
      if (access && typeof access === "object") {
        return res.status(401).json(access);
      }
      // Security (SEC-REAUTH): an operation that names a fresh sign-in check
      // (x-hax-reauth, spec/05) runs only for a caller who presents an unused
      // nonce for that scope, made for them. It is checked and used up here,
      // before any plugin code; the engine refuses the call again without it.
      const reauth = presentedReauth(req, p.ops[match.operationId].reauth);
      if (reauth.refused) {
        return res.status(403).json(reauth.refused);
      }
      const r = await h.call(
        match.operationId,
        {
          params: match.params,
          query: req.query || {},
          body: req.body || {},
          headers: presentedHeaders(req),
        },
        // an anonymous call is counted against the caller's address (spec/05)
        {
          credentials: access === "none" ? "none" : credentialsOf(auth),
          client: req.ip || null,
          reauth: reauth.scope,
        },
      );
      // what the operation logged goes to the log sinks
      await pluginSystem.settle(h);
      for (const [k, v] of Object.entries(r.headers || {})) {
        res.set(k, v);
      }
      return res
        .status(r.status || 200)
        .json(r.body === undefined ? null : r.body);
    } catch {
      return res
        .status(500)
        .json({ status: 500, data: { message: "server error" } });
    }
  };

  const base = deps.basePath || "/";

  // GET .../plugins/contributions (spec/07): declarative UI from enabled plugins for one surface, plus the advertised
  // core contracts by contract and result name, so core screens enable features without naming a plugin.
  // ?surface=cli or mcp gives what the hax CLI or haxcms-mcp offers (spec/07, Choices); admin screens by default
  const choiceSurface = (req) => {
    const v = req && req.query ? String(req.query.surface || "") : "";
    return ["admin", "cli", "mcp"].includes(v) ? v : "admin";
  };
  // ?lang=fr on the registry, contributions, settings, enable and disable: what plugins say about themselves in that
  // language, where they have it (pluginLocales.js); anything else answers English
  const langOf = (req) => {
    const v = req && req.query ? req.query.lang : "";
    return typeof v === "string" ? v : "";
  };
  const contributions = (surface) => async (req, res) => {
    const site = surface === "site" ? await deps.resolveSite(req) : null;
    const auth = deps.resolveAuth(req, site);
    // both credentials for the dashboard, site credentials for a site's admin screens (spec/13 section 8)
    const allowed =
      surface === "site"
        ? !!site && auth.jwt && auth.siteToken
        : auth.jwt && auth.userToken;
    if (!allowed) {
      return res
        .status(401)
        .json({ status: 401, data: { message: "access denied" } });
    }
    const h =
      surface === "site"
        ? await pluginSystem.host(site, { user: userOf(auth) })
        : await pluginSystem.systemHost({ user: userOf(auth) });
    if (!h) {
      return res.json({
        status: 200,
        data: {
          contributions: [],
          choices: {},
          contracts: {},
          merlin: [],
          admin: [],
          webmcp: [],
        },
      });
    }
    const items = [];
    for (const p of h.plugins.filter((x) => x.status === "active")) {
      for (const c of readRegistry(p.dir, "dashboard")) {
        if ((c.surface || "dashboard") === surface) {
          items.push({ plugin: p.id, ...c });
        }
      }
    }
    items.sort((a, b) => (a.order || 0) - (b.order || 0));
    // Merlin declarations and admin elements of enabled plugins, their files at absolute URLs (spec/07 8.3)
    const fe = frontEndLists(h, req, site);
    return res.json({
      status: 200,
      // choices (spec/07): the importers (and any other contract a person picks one implementer for) offered on
      // admin screens, with what each asks for, so the import screen builds its form without naming a plugin
      data: localizeContributions(
        {
          contributions: items,
          choices: h.contractChoices(choiceSurface(req)),
          contracts: h.advertisedContracts(),
          merlin: fe.merlin,
          admin: fe.admin,
          webmcp: fe.webmcp || [],
        },
        h.plugins,
        langOf(req),
      ),
    });
  };
  // GET /.well-known/<name> (spec/05): a public, system-scope GET a plugin marks with x-hax-well-known, served at the
  // standard location too. Only reserved names; the first active plugin that declares one serves it.
  const WELL_KNOWN = new Set([
    "oauth-authorization-server",
    "oauth-protected-resource",
    "openid-configuration",
  ]);
  app.get(`${base}.well-known/:name`, async (req, res, next) => {
    if (!WELL_KNOWN.has(req.params.name)) {
      return next();
    }
    try {
      // well-known metadata is system-wide: the system engine answers it
      const h = await pluginSystem.systemHost({ user: null });
      if (!h) {
        return next();
      }
      for (const p of h.plugins.filter((x) => x.status === "active")) {
        const api = readYaml(
          require("path").join(p.dir, "config", "openapi.yaml"),
        );
        for (const verbs of Object.values((api && api.paths) || {})) {
          const op = verbs && verbs.get;
          if (op && op["x-hax-well-known"] === req.params.name) {
            const r = await h.call(
              op.operationId,
              {
                params: {},
                query: req.query || {},
                body: {},
                headers: pluginRequestHeaders(req.headers),
              },
              // counted against the caller's address like any anonymous call (spec/05)
              { credentials: "none", client: req.ip || null },
            );
            return res
              .status(r.status || 200)
              .json(r.body === undefined ? null : r.body);
          }
        }
      }
      return next();
    } catch {
      return res
        .status(500)
        .json({ status: 500, data: { message: "server error" } });
    }
  });

  // ---- the plugin registry and enablement (spec/03) ----
  const refuse = (res, status, message) =>
    res.status(status).json({ status, data: { message } });
  // a media source key still saved in core goes to its plugin first, so the
  // list says what is really on (lib/mediaSourcePlugins.js)
  const moveMediaKeys = () => {
    const { HAXCMS } = require("../HAXCMS.js");
    return require("../mediaSourcePlugins.js").moveSavedKeys(HAXCMS);
  };
  const systemRegistry = async (req, res) => {
    const auth = deps.resolveAuth(req, null);
    if (!auth.jwt || !auth.userToken) {
      return refuse(res, 401, "access denied");
    }
    await moveMediaKeys();
    const data = await pluginSystem.registry(null, {
      user: userOf(auth),
      sitesDirectory: deps.sitesDirectory,
      lang: langOf(req),
    });
    return res.json({ status: 200, data });
  };
  const siteRegistry = async (req, res) => {
    const site = await deps.resolveSite(req).catch(() => null);
    const auth = deps.resolveAuth(req, site);
    if (!site || !auth.jwt || !auth.siteToken) {
      return refuse(res, 401, "access denied");
    }
    await moveMediaKeys();
    const data = await pluginSystem.registry(site, {
      user: userOf(auth),
      lang: langOf(req),
    });
    return res.json({ status: 200, data });
  };
  // POST x/api/v1/plugins/insights.check: results plugins add to core's screens. Not a site write: a check waits for
  // another service, and it must not hold the site's write lock meanwhile (a plugin's own stores lock themselves)
  const insightsCheckRoute = () => async (req, res) => {
    try {
      const site = await deps.resolveSite(req).catch(() => null);
      const auth = deps.resolveAuth(req, site);
      if (!site || !auth.jwt || !auth.siteToken) {
        return refuse(res, 401, "access denied");
      }
      const user = userOf(auth);
      const h = await pluginSystem.host(site, { user });
      const entries = h ? await pluginSystem.registry(site, { user }) : [];
      const r = await insightsCheck(h, entries, req.body, {
        rateKey: `${auth.userName || ""}::${site.manifest.metadata.site.name || ""}`,
      });
      if (h) {
        // what a plugin logged goes to the log sinks
        await pluginSystem.settle(h);
      }
      if (r.retryAfterSeconds) {
        res.set("Retry-After", String(r.retryAfterSeconds));
      }
      res.set("Cache-Control", "no-store");
      return res.status(r.status).json({ status: r.status, data: r.data });
    } catch {
      return refuse(res, 500, "server error");
    }
  };
  // A change to a site's plugins writes under its _config folder. It is
  // committed here, with the change that made it, so the site's history says
  // when a plugin was turned on and the files are not left to ride along in
  // the next unrelated commit (haxtheweb/issues#3593 T7). A system-wide
  // change has no site; a commit that fails never fails the change.
  const commitSiteConfig = async (site, what, plugin) => {
    if (!site || typeof site.gitCommit !== "function") {
      return;
    }
    // a plugin id is lowercase letters, digits and dashes; anything else is
    // left out of the message
    const id = /^[a-z0-9][a-z0-9-]*$/.test(String(plugin))
      ? String(plugin)
      : "";
    try {
      await site.gitCommit(id ? `${what}: ${id}` : what);
    } catch {
      // the change is saved; its commit is best effort
    }
  };
  const toggle = (scope, action) => async (req, res) => {
    try {
      const site =
        scope === "site" ? await deps.resolveSite(req).catch(() => null) : null;
      const auth = deps.resolveAuth(req, site);
      const allowed =
        scope === "site"
          ? !!site && auth.jwt && auth.siteToken
          : auth.jwt && auth.userToken;
      if (!allowed) {
        return refuse(res, 401, "access denied");
      }
      // Security (SEC-REAUTH): a plugin may ask for a fresh sign-in check
      // before it is turned on (spec/03). Turning one off never asks.
      const reauth =
        action === "enable"
          ? presentedReauth(
              req,
              await pluginSystem.enableReauthScope(
                site,
                String(req.params.plugin),
                { user: userOf(auth), sitesDirectory: deps.sitesDirectory },
              ),
            )
          : { scope: null, refused: null };
      if (reauth.refused) {
        return res.status(403).json(reauth.refused);
      }
      // an enable may carry the plugin's enable choices, and a system enable everySite (spec/03)
      const body =
        req.body && typeof req.body === "object" && !Array.isArray(req.body)
          ? req.body
          : {};
      const r = await pluginSystem[action](site, String(req.params.plugin), {
        user: userOf(auth),
        sitesDirectory: deps.sitesDirectory,
        lang: langOf(req),
        ...(action === "enable"
          ? {
              options: body.options,
              everySite: scope === "system" && body.everySite === true,
              reauth: reauth.scope,
            }
          : {}),
      });
      if (r.status !== 200) {
        const body = r.body || {};
        const data = { message: body.error || "refused" };
        for (const k of [
          "dependencies",
          "dependents",
          "status",
          "previous",
          "code",
          "scope",
        ]) {
          if (body[k] !== undefined) {
            data[k] = body[k];
          }
        }
        return res.status(r.status).json({ status: r.status, data });
      }
      await commitSiteConfig(
        site,
        action === "enable" ? "Plugin turned on" : "Plugin turned off",
        req.params.plugin,
      );
      return res.json({ status: 200, data: r.body });
    } catch {
      return refuse(res, 500, "server error");
    }
  };
  // ---- settings (spec/13 section 7): the form and values; secrets are never sent back ----
  const settingsRoute = (scope, write) => async (req, res) => {
    try {
      const site =
        scope === "site" ? await deps.resolveSite(req).catch(() => null) : null;
      const auth = deps.resolveAuth(req, site);
      const allowed =
        scope === "site"
          ? !!site && auth.jwt && auth.siteToken
          : auth.jwt && auth.userToken;
      if (!allowed) {
        return refuse(res, 401, "access denied");
      }
      const opts = { user: userOf(auth), lang: langOf(req) };
      const r = write
        ? await pluginSystem.saveSettings(
            site,
            String(req.params.plugin),
            req.body && req.body.values !== undefined
              ? req.body.values
              : req.body,
            opts,
          )
        : await pluginSystem.settings(site, String(req.params.plugin), opts);
      if (r.status !== 200) {
        return res.status(r.status).json({
          status: r.status,
          data: { message: (r.body && r.body.error) || "refused" },
        });
      }
      if (write) {
        await commitSiteConfig(
          site,
          "Plugin settings saved",
          req.params.plugin,
        );
      }
      return res.json({ status: 200, data: r.body });
    } catch {
      return refuse(res, 500, "server error");
    }
  };
  // ---- front-end files (spec/07, assets): frontend/dist of a plugin that is on, nothing else ----
  const assetRoute = (scope) => async (req, res) => {
    try {
      const site =
        scope === "site" ? await deps.resolveSite(req).catch(() => null) : null;
      const h =
        scope === "site"
          ? await pluginSystem.host(site, { user: null })
          : await pluginSystem.systemHost({ user: null });
      const rest = String(
        (req.params[1] !== undefined ? req.params[1] : req.params[0]) || "",
      );
      const found = h ? h.asset(String(req.params.plugin), rest) : null;
      if (!found || found.status !== 200) {
        return refuse(res, 404, "not found");
      }
      res.set("Content-Type", found.type);
      res.set("X-Content-Type-Options", "nosniff");
      res.set("Cache-Control", "public, max-age=300");
      return res.status(200).send(fs.readFileSync(found.file));
    } catch {
      return refuse(res, 500, "server error");
    }
  };
  // GET /x/api/v1/plugins/<id>/unpacked/<path> (spec/07 8.4): a file of a package the plugin unpacked in the site, such
  // as a SCORM course. files/ itself never shows a page; here one runs, and only in an origin of its own (pluginFiles.js).
  // The address has no files/ in it: every address with one is sent as a download (uploadSecurity.js, .htaccess).
  const packageFileRoute = () => async (req, res) => {
    try {
      const site = await deps.resolveSite(req).catch(() => null);
      const h = site ? await pluginSystem.host(site, { user: null }) : null;
      const rest = String(
        (req.params[1] !== undefined ? req.params[1] : req.params[0]) || "",
      );
      const found = h
        ? packageFileFor(
            site.siteDirectory,
            h.get(String(req.params.plugin)),
            rest,
          )
        : null;
      if (!found) {
        return refuse(res, 404, "not found");
      }
      // a package with a files/ folder of its own has an address every upload rule reads as a download
      res.removeHeader("Content-Disposition");
      // setHeader, not set: Express would add a charset, and a package's pages name their own
      for (const [k, v] of Object.entries(packageHeaders(found.type))) {
        res.setHeader(k, v);
      }
      // ranges (a video is asked for in parts), ETag and 304
      return res.sendFile(
        found.file,
        { root: found.root, cacheControl: false },
        (e) => {
          if (e && !res.headersSent) {
            refuse(res, 404, "not found");
          }
        },
      );
    } catch {
      return refuse(res, 500, "server error");
    }
  };
  // GET .../plugins/elements.json (spec/07 8.3): tag -> path, relative to this address, for the elements of every
  // installed plugin that is not refused, so placed blocks render for visitors. Public, like assets; {} when there are none
  const elementsRoute = (scope) => async (req, res) => {
    try {
      const site =
        scope === "site" ? await deps.resolveSite(req).catch(() => null) : null;
      // no site resolved: nothing to list (the route answers the same shape everywhere)
      if (scope === "site" && !site) {
        res.set("Cache-Control", "no-cache");
        return res.status(200).json({});
      }
      const { HAXCMS } = require("../HAXCMS.js");
      const { frontEndFor } = require("./pluginFrontEnd.js");
      const fe = await frontEndFor(HAXCMS, req, site);
      res.set("Cache-Control", "no-cache");
      res.set("X-Content-Type-Options", "nosniff");
      return res.status(200).json(fe.registry || {});
    } catch {
      return refuse(res, 500, "server error");
    }
  };
  // GET .../plugins/webmcp.json (spec/07 7.3): the tier 0 WebMCP tools, { tools }. Public, like the element registry
  const webmcpRoute = (scope) => async (req, res) => {
    try {
      const site =
        scope === "site" ? await deps.resolveSite(req).catch(() => null) : null;
      const { HAXCMS } = require("../HAXCMS.js");
      const { frontEndFor, publicTools } = require("./pluginFrontEnd.js");
      const fe = site ? await frontEndFor(HAXCMS, req, site) : {};
      res.set("Cache-Control", "no-cache");
      res.set("X-Content-Type-Options", "nosniff");
      return res.status(200).json({ tools: publicTools(fe, site) });
    } catch {
      return refuse(res, 500, "server error");
    }
  };
  // GET .../plugins/xapi.json (spec/07 8.3): tag -> what the block tracks, for the plugins that are on. Public, like
  // the element registry, since learner progress is kept in each visitor's browser; {} when there are none
  const xapiRoute = () => async (req, res) => {
    try {
      const site = await deps.resolveSite(req).catch(() => null);
      const { HAXCMS } = require("../HAXCMS.js");
      const { frontEndFor } = require("./pluginFrontEnd.js");
      const fe = site ? await frontEndFor(HAXCMS, req, site) : {};
      res.set("Cache-Control", "no-cache");
      res.set("X-Content-Type-Options", "nosniff");
      return res.status(200).json(fe.xapi || {});
    } catch {
      return refuse(res, 500, "server error");
    }
  };
  // GET .../plugins/content.html?page=<id> (spec/07 8.3): one page's content after the plugins' content stages, for
  // the front end to draw on a page change (haxtheweb/issues#3518). Public, and only what a visitor may read: an
  // unpublished or unknown page is 404. The same markup the page's own file holds, never a document of its own.
  const pageContentRoute = () => async (req, res) => {
    try {
      const site = await deps.resolveSite(req).catch(() => null);
      const id =
        req.query && typeof req.query.page === "string" ? req.query.page : "";
      const {
        isItemPublished,
      } = require("../../siteRoutes/v1/siteRouteUtils.js");
      const item =
        site && id
          ? (site.manifest.items || []).find((one) => String(one.id) === id)
          : null;
      if (!item || !isItemPublished(item)) {
        return refuse(res, 404, "not found");
      }
      const content = await site.getPageContent(item);
      const { renderContent } = require("./pluginRender.js");
      const drawn = await renderContent(site, {
        item,
        content: typeof content === "string" ? content : "",
        mode: "dynamic",
      });
      res.set("Cache-Control", "no-cache");
      res.set("X-Content-Type-Options", "nosniff");
      res.set("X-Robots-Tag", "noindex");
      res.type("html");
      return res.status(200).send(drawn);
    } catch {
      return refuse(res, 500, "server error");
    }
  };
  // ---- the contract (spec/13 section 5): what the plugins that are on add to the API, for one scope ----
  const contract = (scope, one) => async (req, res) => {
    try {
      const site =
        scope === "site" ? await deps.resolveSite(req).catch(() => null) : null;
      const auth = deps.resolveAuth(req, site);
      const allowed =
        scope === "site"
          ? !!site && auth.jwt && auth.siteToken
          : auth.jwt && auth.userToken;
      if (!allowed) {
        return refuse(res, 401, "access denied");
      }
      const h =
        scope === "site"
          ? await pluginSystem.host(site, { user: userOf(auth) })
          : await pluginSystem.systemHost({ user: userOf(auth) });
      const opts = one
        ? { scope, plugin: String(req.params.plugin) }
        : { scope };
      const doc = h
        ? h.unifiedContract(opts)
        : { openapi: "3.1.0", info: { title: "HAXcms plugins" }, paths: {} };
      // one plugin's document exists only while that plugin is on and has operations in this scope
      if (one && Object.keys(doc.paths || {}).length === 0) {
        return refuse(res, 404, "not found");
      }
      if (/\.yaml$/.test(req.path)) {
        res.set("Content-Type", "application/yaml; charset=utf-8");
        return res.status(200).send(loadYaml().stringify(doc));
      }
      return res.status(200).json(doc);
    } catch {
      return refuse(res, 500, "server error");
    }
  };
  const handlers = {
    registry: (scope) => (scope === "site" ? siteRegistry : systemRegistry),
    contributions: (scope) =>
      contributions(scope === "site" ? "site" : "dashboard"),
    contract: (scope) => contract(scope, false),
    pluginContract: (scope) => contract(scope, true),
    enable: (scope) => toggle(scope, "enable"),
    disable: (scope) => toggle(scope, "disable"),
    settings: (scope) => settingsRoute(scope, false),
    saveSettings: (scope) => settingsRoute(scope, true),
    asset: (scope) => assetRoute(scope),
    packageFile: () => packageFileRoute(),
    elements: (scope) => elementsRoute(scope),
    webmcp: (scope) => webmcpRoute(scope),
    pageContent: () => pageContentRoute(),
    xapi: () => xapiRoute(),
    insightsCheck: () => insightsCheckRoute(),
  };
  for (const [prefix, scope] of [
    [`${base}system/api/v1/plugins`, "system"],
    [`${base}x/api/v1/plugins`, "site"],
    [`${base}${deps.sitesDirectory}/*/x/api/v1/plugins`, "site"],
  ]) {
    const routes =
      scope === "site"
        ? PLATFORM_ROUTES.concat(SITE_PLATFORM_ROUTES)
        : PLATFORM_ROUTES;
    for (const route of routes) {
      app[route.method](
        prefix +
          route.path
            .replace("{plugin}", ":plugin")
            .replace(/\{(assetPath|filePath)\}/, "*"),
        handlers[route.handler](scope),
      );
    }
  }

  // GET system/api/v1/plugins/<id>/page/<tag>: one of a plugin's admin elements on a page of its own
  app.get(
    `${base}system/api/v1/plugins/:plugin/page/:tag`,
    async (req, res) => {
      try {
        const h = await pluginSystem.systemHost({ user: null });
        const p = h ? h.get(String(req.params.plugin)) : null;
        const el =
          p && p.status === "active"
            ? h
                .elements(p)
                .find((e) => e.role === "admin" && e.tag === req.params.tag)
            : null;
        const at = el
          ? /^frontend\/dist\/([A-Za-z0-9._/-]+)$/.exec(String(el.path))
          : null;
        if (!at) {
          return refuse(res, 404, "not found");
        }
        res.set("Content-Type", "text/html; charset=utf-8");
        res.set("Content-Security-Policy", PLUGIN_PAGE_CSP);
        res.set("X-Frame-Options", "DENY");
        res.set("Referrer-Policy", "no-referrer");
        res.set("Cache-Control", "no-store");
        return res
          .status(200)
          .send(
            pluginPage(
              el.tag,
              p.manifest.title || p.id,
              `${base}system/api/v1/plugins/${p.id}/assets/${at[1]}`,
            ),
          );
      } catch {
        return refuse(res, 500, "server error");
      }
    },
  );

  // everything else under .../plugins/<id>/ is that plugin's own operations
  app.all(`${base}x/api/v1/plugins/:plugin/*`, handle("site"));
  app.all(
    `${base}${deps.sitesDirectory}/*/x/api/v1/plugins/:plugin/*`,
    handle("site"),
  );
  app.all(`${base}system/api/v1/plugins/:plugin/*`, handle("system"));
}

module.exports = {
  mountPluginRoutes,
  PLATFORM_ROUTES,
  SITE_PLATFORM_ROUTES,
  SYSTEM_PLATFORM_ROUTES,
  operationAccess,
  presentedReauth,
  pluginRequestHeaders,
  matchOperation,
  pluginPage,
};
