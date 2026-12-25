/**
 * Plugin front-end delivery (haxcms-plugins spec/07 8.3): what enabled plugins add to the editor and pages, merged
 * into payloads core already serves. The engine's frontEnd() computes the lists; this file supplies the site's
 * absolute base URL and merges them. Every plugin file is an absolute same-origin URL, because the editor and
 * dynamic-import-registry otherwise resolve a path against the CDN base path. Parity: haxcms-php
 * lib/plugins/HAXCMSPluginFrontEnd.php.
 */
const pluginSystem = require("./pluginSystem.js");

const EMPTY = Object.freeze({
  autoloader: {},
  registry: {},
  apps: [],
  stax: [],
  merlin: [],
  admin: [],
  webmcp: [],
  xapi: {},
});

/**
 * The absolute base URL of a site (https://host/sites/demo/), or of the HAXcms root when siteName is empty.
 */
function baseUrl(HAXCMS, req, siteName = "") {
  const origin = HAXCMS.getRequestOrigin(req);
  const protocol = String(origin.protocol || "https").replace(/:$/, "");
  let base = String(HAXCMS.basePath || "/");
  if (!base.startsWith("/")) {
    base = "/" + base;
  }
  if (!base.endsWith("/")) {
    base += "/";
  }
  const isMultisite =
    typeof HAXCMS.servesMultisite === "function"
      ? HAXCMS.servesMultisite()
      : HAXCMS.operatingContext === "multisite";
  const name = String(siteName || "").trim();
  if (isMultisite && name !== "") {
    base += `${HAXCMS.sitesDirectory}/${encodeURIComponent(name)}/`;
  }
  return `${protocol}://${origin.domain}${base}`;
}

/**
 * An app that names its plugin's own routes with no trailing slash
 * (/v1/plugins/youtube) pointed at this site's API, the same as the engine
 * does for one below them (/v1/plugins/example/appstore). Any other app comes
 * back as it is.
 */
function pointAtOwnRoutes(app, base, siteToken = "") {
  const connection = app && app.connection ? app.connection : {};
  if (
    typeof connection.url !== "string" ||
    !/^\/v1\/plugins\/[a-z0-9-]+$/.test(connection.url)
  ) {
    return app;
  }
  const root = new URL(base);
  return {
    ...app,
    connection: {
      ...connection,
      protocol: root.protocol.slice(0, -1),
      url: `${root.host}${root.pathname}x/api${connection.url}`,
      headers: {
        ...(connection.headers || {}),
        ...(siteToken ? { "X-HAXCMS-Site-Token": siteToken } : {}),
      },
    },
  };
}

/**
 * What the plugins enabled for a site (or, with no site, the system) add to the front end; the empty lists when
 * the plugin platform is off or nothing is enabled. Never throws: a failure here must not break the editor.
 */
async function frontEndFor(HAXCMS, req, site, opts = {}) {
  try {
    const h = site
      ? await pluginSystem.host(site, { user: null })
      : await pluginSystem.systemHost({ user: null });
    if (!h || typeof h.frontEnd !== "function") {
      return EMPTY;
    }
    const name =
      site && site.manifest && site.manifest.metadata
        ? site.manifest.metadata.site.name
        : "";
    const base = baseUrl(HAXCMS, req, site ? name : "");
    const fe = h.frontEnd(base, opts);
    return {
      ...fe,
      apps: (fe.apps || []).map((app) =>
        pointAtOwnRoutes(app, base, opts.siteToken),
      ),
    };
  } catch (e) {
    console.warn(`plugin front end: ${e && e.message}`);
    return EMPTY;
  }
}

/**
 * The tools an agent in anyone's tab may use (spec/07 7.3): tier 0 of what frontEndFor gives. A private site offers
 * none, as core registers none there.
 */
function publicTools(fe, site) {
  const settings =
    site &&
    site.manifest &&
    site.manifest.metadata &&
    site.manifest.metadata.site &&
    site.manifest.metadata.site.settings;
  if (!site || (settings && settings.private)) {
    return [];
  }
  return (fe.webmcp || []).filter((tool) => tool.tier === 0);
}

/**
 * Core's appstore payload with the plugins' blocks, apps and stax added after core's own (spec/07 8.3). Plugin
 * blocks go through the same enabledBlocks filter as core's.
 */
function mergeAppStore(payload, fe, enabledSet = null) {
  const blocks = Object.entries(fe.autoloader || {}).filter(
    ([tag]) => !enabledSet || enabledSet.has(tag),
  );
  // core's list keeps its own shape (an array of tags) unless a plugin adds a block: HAX reads both, an object's
  // numeric keys as tags
  const autoloader = blocks.length
    ? Object.assign({}, payload.autoloader, Object.fromEntries(blocks))
    : payload.autoloader;
  return {
    ...payload,
    apps: (payload.apps || []).concat(fe.apps || []),
    stax: (payload.stax || []).concat(fe.stax || []),
    autoloader,
  };
}

module.exports = {
  baseUrl,
  frontEndFor,
  mergeAppStore,
  publicTools,
  EMPTY,
};
