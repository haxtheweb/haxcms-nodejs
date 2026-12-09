const { convertHaxcmsToSite } = require('./imports/convertHaxcmsToSite.js')
const { convertHtmlToSite } = require('./imports/convertHtmlToSite.js')
const { convertPressbooksToSite } = require('./imports/convertPressbooksToSite.js')
const { convertGitbookToSite } = require('./imports/convertGitbookToSite.js')
const { convertNotionToSite } = require('./imports/convertNotionToSite.js')
const { convertWordpressToSite } = require('./imports/convertWordpressToSite.js')
const { convertDrupalToSite } = require('./imports/convertDrupalToSite.js')
const { convertPloneToSite } = require('./imports/convertPloneToSite.js')
const { convertOpenstaxToSite } = require('./imports/convertOpenstaxToSite.js')
const { convertVitepressToSite } = require('./imports/convertVitepressToSite.js')
const { convertQuartoToSite } = require('./imports/convertQuartoToSite.js')
const {
  convertPluginToSite,
  inspectPluginImport,
} = require('./imports/convertPluginToSite.js')

/**
 * POST /system/api/v1/site/import/:platform
 * Dispatcher that routes platform import requests to the correct converter.
 *
 * Supported platforms: haxcms, html, pressbooks, gitbook, notion, wordpress,
 * drupal, plone, openstax, vitepress, quarto, and any enabled
 * import.platform plugin by its id (importer-hugo) or the id without
 * "importer-" (hugo); see convertPluginToSite.js (haxtheweb/issues#3364).
 * Returns { status: 200, data: { items: [...], filename: string, ... } }.
 */
async function siteImport(req, res) {
  const platform =
    req && req.params && req.params.platform
      ? String(req.params.platform).toLowerCase().trim()
      : ''

  switch (platform) {
    case 'haxcms':
      return convertHaxcmsToSite(req, res)
    case 'html':
      return convertHtmlToSite(req, res)
    case 'pressbooks':
      return convertPressbooksToSite(req, res)
    case 'gitbook':
      return convertGitbookToSite(req, res)
    case 'notion':
      return convertNotionToSite(req, res)
    case 'wordpress':
      return convertWordpressToSite(req, res)
    case 'drupal':
      return convertDrupalToSite(req, res)
    case 'plone':
      return convertPloneToSite(req, res)
    case 'openstax':
      return convertOpenstaxToSite(req, res)
    case 'vitepress':
      return convertVitepressToSite(req, res)
    case 'quarto':
      return convertQuartoToSite(req, res)
    default:
      if ((await convertPluginToSite(req, res, platform)) !== false) {
        return
      }
      return res.status(400).json({
        status: 400,
        data: {
          error: `Unsupported import platform "${platform}"`,
          items: [],
          filename: null,
        },
      })
  }
}

// the platforms core imports itself; none of them counts ahead
const CORE_PLATFORMS = [
  'haxcms',
  'html',
  'pressbooks',
  'gitbook',
  'notion',
  'wordpress',
  'drupal',
  'plone',
  'openstax',
  'vitepress',
  'quarto',
]

/**
 * POST /system/api/v1/site/import/:platform/inspect
 * What an import would bring over, counted, before importing (import.platform
 * inspect, haxtheweb/issues#3364). Takes the same request as the import. Core's
 * own platforms and importer plugins without inspect answer
 * { counted: false }; an importer plugin that counts answers
 * { counted: true, importer, filename, title?, kinds, outline, warnings? }.
 */
async function siteImportInspect(req, res) {
  const platform =
    req && req.params && req.params.platform
      ? String(req.params.platform).toLowerCase().trim()
      : ''
  if (CORE_PLATFORMS.includes(platform)) {
    return res.json({
      status: 200,
      data: { importer: null, filename: null, counted: false },
    })
  }
  if ((await inspectPluginImport(req, res, platform)) !== false) {
    return
  }
  return res.status(400).json({
    status: 400,
    data: {
      error: `Unsupported import platform "${platform}"`,
      items: [],
      filename: null,
    },
  })
}

module.exports = { siteImport, siteImportInspect, CORE_PLATFORMS }
