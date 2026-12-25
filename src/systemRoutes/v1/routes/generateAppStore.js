const { HAXCMS } = require("../../../lib/HAXCMS.js");
const HAXAppStoreService = require("../../../lib/HAXAppStoreService.js");
const AppStoreService = new HAXAppStoreService();
const { readEffectiveApiKeys } = require("../../../lib/apiKeys.js");
const {
  MEDIA_SOURCE_PLUGINS,
  moveSavedKeys,
} = require("../../../lib/mediaSourcePlugins.js");
const blockSettings = require("../../../lib/blockSettings.js");
const {
  frontEndFor,
  mergeAppStore,
} = require("../../../lib/plugins/pluginFrontEnd.js");

function buildProviderConnectionMap() {
  return {
    "www.googleapis.com/youtube/v3|search": "youtube",
    "api.vimeo.com|videos": "vimeo",
    "api.giphy.com|v1/gifs/search": "giphy",
    "api.unsplash.com|search/photos": "unsplash",
    "api.flickr.com|services/rest": "flickr",
    "images-api.nasa.gov|search": "nasa",
    "api.sketchfab.com|v3/search": "sketchfab",
    "api.dailymotion.com|videos": "dailymotion",
    "en.wikipedia.org|w/api.php": "wikipedia",
    "ccmixter.org|api/query": "ccmixter",
  };
}

function normalizeConnectionSegment(value = "") {
  return String(value || "")
    .trim()
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function resolveProviderForApp(app, providerConnectionMap) {
  if (!app || !app.connection || typeof app.connection !== "object") {
    return "";
  }
  if (!app.connection.operations || !app.connection.operations.browse) {
    return "";
  }
  const connectionUrl = normalizeConnectionSegment(app.connection.url);
  const browseEndPoint = normalizeConnectionSegment(
    app.connection.operations.browse.endPoint,
  );
  const signature = `${connectionUrl}|${browseEndPoint}`;
  if (Object.prototype.hasOwnProperty.call(providerConnectionMap, signature)) {
    return providerConnectionMap[signature];
  }
  return "";
}

// Sources that are plugins and need no key. Their search still goes through
// this server, as it did when they were in core. A plugin whose source needs a
// key has its own way to reach the provider.
const PLUGIN_PROVIDERS = ["nasa", "sketchfab", "dailymotion", "ccmixter"];

/**
 * The app with its search sent through this server, when it is a known
 * provider (and one of `only`, when given); otherwise the app as it is.
 */
function brokerApp(app, providerConnectionMap, req, only = null) {
  const provider = resolveProviderForApp(app, providerConnectionMap);
  if (!provider || (only && !only.includes(provider))) {
    return app;
  }
  return {
    ...app,
    connection: rewriteConnectionToBroker(app.connection, provider, req),
  };
}

function parseConnectionUrl(urlString = "") {
  try {
    let parseTarget = `${urlString || ""}`.trim();
    if (!/^[a-z]+:\/\//i.test(parseTarget)) {
      parseTarget = `https://${parseTarget.replace(/^\/+/, "")}`;
    }
    const parsed = new URL(parseTarget);
    const params = {};
    parsed.searchParams.forEach((value, key) => {
      params[key] = value;
    });
    return {
      valid: true,
      params,
    };
  } catch {
    return {
      valid: false,
      params: {},
    };
  }
}

function mergeConnectionData(base = {}, extra = {}) {
  const merged = {};
  const baseKeys = Object.keys(base || {});
  for (let i = 0; i < baseKeys.length; i++) {
    const key = baseKeys[i];
    merged[key] = base[key];
  }
  const extraKeys = Object.keys(extra || {});
  for (let i = 0; i < extraKeys.length; i++) {
    const key = extraKeys[i];
    merged[key] = extra[key];
  }
  return merged;
}

function sanitizeBrokerConnectionData(input = {}) {
  const blockedAuthParams = {
    key: true,
    access_token: true,
    api_key: true,
    client_id: true,
    provider: true,
    appstore_token: true,
    site_token: true,
    siteToken: true,
    siteName: true,
  };
  const sanitized = {};
  const keys = Object.keys(input || {});
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (blockedAuthParams[key]) {
      continue;
    }
    sanitized[key] = input[key];
  }
  return sanitized;
}
function getSiteTokenFromHeader(req) {
  if (!req || !req.headers || typeof req.headers !== "object") {
    return "";
  }
  const rawValue = req.headers["x-haxcms-site-token"];
  if (Array.isArray(rawValue)) {
    return rawValue.length > 0 ? String(rawValue[0] || "").trim() : "";
  }
  if (typeof rawValue === "string") {
    return rawValue.trim();
  }
  return "";
}

function rewriteConnectionToBroker(connection, provider, req) {
  const parsed = parseConnectionUrl(connection.url || "");
  const mergedData = sanitizeBrokerConnectionData(
    mergeConnectionData(parsed.params, connection.data || {}),
  );
  const rewrittenHeaders =
    connection.headers && typeof connection.headers === "object"
      ? { ...connection.headers }
      : {};
  const siteToken = getSiteTokenFromHeader(req);
  if (
    siteToken !== "" &&
    !Object.prototype.hasOwnProperty.call(
      rewrittenHeaders,
      "X-HAXCMS-Site-Token",
    ) &&
    !Object.prototype.hasOwnProperty.call(
      rewrittenHeaders,
      "x-haxcms-site-token",
    )
  ) {
    rewrittenHeaders["X-HAXCMS-Site-Token"] = siteToken;
  }
  const browseOperation =
    connection.operations &&
    connection.operations.browse &&
    typeof connection.operations.browse === "object"
      ? connection.operations.browse
      : {};
  const origin = HAXCMS.getRequestOrigin(req);
  const normalizedDomain = String(origin.domain || "").replace(/\/+$/, "");
  const normalizedBasePath = String(HAXCMS.basePath || "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  const rewrittenUrl = normalizedBasePath
    ? `${normalizedDomain}/${normalizedBasePath}`
    : normalizedDomain;
  return {
    ...connection,
    protocol: origin.protocol,
    url: rewrittenUrl,
    headers: rewrittenHeaders,
    data: mergedData,
    operations: {
      ...(connection.operations || {}),
      browse: {
        ...browseOperation,
        method: browseOperation.method || "GET",
        // D38: broker through the system API (parity with PHP) rather than the site API.
        endPoint: `${HAXCMS.systemRequestBase}v1/integrations/app-store/providers/${encodeURIComponent(provider)}/search`,
      },
    },
  };
}
/**
 * @OA\Get(
 *    path="/generateAppStore",
 *    tags={"hax","api"},
 *    @OA\Parameter(
 *         name="site_token",
 *         description="security token for appstore generation",
 *         in="query",
 *         required=true,
 *         @OA\Schema(type="string")
 *    ),
 *    @OA\Parameter(
 *         name="siteName",
 *         description="site context used to validate site token",
 *         in="query",
 *         required=true,
 *         @OA\Schema(type="string")
 *    ),
 *    @OA\Response(
 *        response="200",
 *        description="Generate the AppStore spec for HAX editor directions"
 *   )
 * )
 */
async function generateAppStore(req, res) {
  const siteToken = getSiteTokenFromHeader(req);
  const siteName =
    req && req.query && req.query.siteName
      ? String(req.query.siteName).trim()
      : "";
  // test if this is a valid user login with this specialty token that HAX looks for
  if (
    siteToken !== "" &&
    siteName !== "" &&
    HAXCMS.validateRequestToken(
      siteToken,
      HAXCMS.getRequestTokenUserName(req) + ":" + siteName,
      req.query,
    )
  ) {
    // the sources that need a key are plugins (haxtheweb/issues#3567); core
    // offers one only where its plugin cannot (lib/mediaSourcePlugins.js)
    const coreSources = await moveSavedKeys(HAXCMS);
    const effectiveApiKeys = await readEffectiveApiKeys(HAXCMS);
    const baseApps = AppStoreService.baseSupportedApps();
    const providerConnectionMap = buildProviderConnectionMap();
    const loadKeys = {};
    const baseAppKeys = Object.keys(baseApps || {});
    for (let i = 0; i < baseAppKeys.length; i++) {
      const key = baseAppKeys[i];
      if (MEDIA_SOURCE_PLUGINS.includes(key) && !coreSources.includes(key)) {
        continue;
      }
      const value = effectiveApiKeys[key];
      if (typeof value === "string" && value !== "") {
        loadKeys[key] = value;
      }
    }
    let appStore = AppStoreService.loadBaseAppStore(loadKeys);
    appStore = appStore
      .filter((app) => app && typeof app === "object")
      .map((app) => brokerApp(app, providerConnectionMap, req));
    // pull in the core one we supply, though only upload works currently
    let tmp = HAXCMS.siteConnectionJSON(siteToken, siteName, req);
    appStore.push(tmp);
    let staxList, autoloaderList;
    // templates (stax) come from config only; HAX ships none built in
    if (HAXCMS.config.appStore && Array.isArray(HAXCMS.config.appStore.stax)) {
      staxList = HAXCMS.config.appStore.stax;
    } else {
      staxList = [];
    }
    // haxtheweb/issues#2818: the blocks chosen under System settings, or
    // config.json's autoloader when nothing was chosen (lib/blockSettings.js)
    autoloaderList = blockSettings.editorAutoloader(HAXCMS);
    const finalAutoloaderList = autoloaderList;
    // what the site's enabled plugins add (haxcms-plugins spec/07 8.3): blocks, apps and stax after core's own.
    // A plugin's blocks are on while the plugin is; the block chooser lists core blocks only
    const site = await HAXCMS.loadSite(siteName);
    const fe = await frontEndFor(HAXCMS, req, site, { siteToken });
    const pluginApps = (fe.apps || []).map((app) =>
      brokerApp(app, providerConnectionMap, req, PLUGIN_PROVIDERS),
    );
    return res.json(
      mergeAppStore(
        {
          status: 200,
          apps: appStore,
          stax: staxList,
          autoloader: finalAutoloaderList,
        },
        { ...fe, apps: pluginApps },
      ),
    );
  }
  // D27: invalid request token — return D1 failure envelope (403)
  return res.status(403).json({
    status: 403,
    data: {
      message: "invalid request token",
    },
  });
}
module.exports = generateAppStore;
