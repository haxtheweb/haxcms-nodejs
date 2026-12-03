const { HAXCMS } = require("../../../lib/HAXCMS.js");
const pluginSystem = require("../../../lib/plugins/pluginSystem.js");

/**
 * GET v1/plugins: every installed plugin with its status, read only in the
 * plugin platform's first landing (spec/03 "The plugin registry",
 * haxtheweb/issues#3172). Enabling and disabling come with a later landing.
 * Mirrors haxcms-php lib/systemRoutes/v1/plugins.php.
 */
function listPlugins(req, res) {
  res.send({
    status: 200,
    data: {
      target: pluginSystem.target(),
      specVersion: pluginSystem.SPEC_VERSION,
      items: pluginSystem.registry(HAXCMS),
    },
  });
}

module.exports = { listPlugins };
