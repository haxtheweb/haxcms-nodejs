/**
 * The addresses under x/ that the site's front end draws itself, with no page behind them: the internalRoutes of
 * haxcms-site-store.js in webcomponents. A server answers these with the site shell and 200, and any other x/
 * address like an unknown page, 404. haxcms-php keeps the same list (lib/HAXCMSInternalRoutes.php, and
 * boilerplate/site/config.php for a site on its own).
 */
const INTERNAL_ROUTES = [
  "displays/search",
  "displays/tags",
  "random",
  "home",
  "print",
];

/**
 * @param {string} requestPath path inside the site ("/x/displays/search")
 * @returns {boolean}
 */
function isInternalRoute(requestPath) {
  const path = String(requestPath || "")
    .split("?")[0]
    .replace(/^\/+|\/+$/g, "");
  return path.startsWith("x/") && INTERNAL_ROUTES.includes(path.slice(2));
}

module.exports = { INTERNAL_ROUTES, isInternalRoute };
