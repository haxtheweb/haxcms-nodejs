const generateAppStoreRoute = require("./routes/generateAppStore.js");
const systemStatusRoute = require("./routes/systemStatus.js");
const getApiKeysRoute = require("./routes/getApiKeys.js");
const saveApiKeysRoute = require("./routes/saveApiKeys.js");
const getMediaSettingsRoute = require("./routes/getMediaSettings.js");
const saveMediaSettingsRoute = require("./routes/saveMediaSettings.js");
const getLocalizationSettingsRoute = require("./routes/getLocalizationSettings.js");
const saveLocalizationSettingsRoute = require("./routes/saveLocalizationSettings.js");
const getPerformanceSettingsRoute = require("./routes/getPerformanceSettings.js");
const savePerformanceSettingsRoute = require("./routes/savePerformanceSettings.js");
const saveEnabledSkeletonsRoute = require("./routes/saveEnabledSkeletons.js");
const schemaFileOperationRoute = require("./routes/schemaFileOperation.js");
const saveEnabledThemesRoute = require("./routes/saveEnabledThemes.js");
const saveEnabledBlocksRoute = require("./routes/saveEnabledBlocks.js");
const systemBlocksListRoute = require("./routes/systemBlocksList.js");
const skeletonsListRoute = require("./routes/skeletonsList.js");
const getSkeletonRoute = require("./routes/getSkeleton.js");
const themesListRoute = require("./routes/themesList.js");
const languagesListRoute = require("./routes/languagesList.js");
const getLanguageRoute = require("./routes/getLanguage.js");
const languageTranslationsRoute = require("./routes/languageTranslations.js");
const systemVersionRoute = require("./routes/systemVersion.js");
const systemEntitiesRoute = require("./routes/systemEntities.js");
const systemEntityRecordsRoute = require("./routes/systemEntityRecords.js");
const systemSchemasRoute = require("./routes/systemSchemas.js");

function ensureRequestQuery(req) {
  if (!req.query || typeof req.query !== "object") {
    req.query = {};
  }
  return req.query;
}
async function generateAppStore(req, res, next) {
  return generateAppStoreRoute(req, res, next);
}

async function systemStatus(req, res, next) {
  return systemStatusRoute(req, res, next);
}

async function getApiKeys(req, res, next) {
  return getApiKeysRoute(req, res, next);
}
async function configurationApiKeys(req, res, next) {
  const method = String(req.method || "").toUpperCase();
  if (method === "PATCH") {
    return saveApiKeysRoute(req, res, next);
  }
  return getApiKeysRoute(req, res, next);
}

async function saveApiKeys(req, res, next) {
  return saveApiKeysRoute(req, res, next);
}

async function getMediaSettings(req, res, next) {
  return getMediaSettingsRoute(req, res, next);
}
async function configurationMedia(req, res, next) {
  const method = String(req.method || "").toUpperCase();
  if (method === "PATCH") {
    return saveMediaSettingsRoute(req, res, next);
  }
  return getMediaSettingsRoute(req, res, next);
}

async function saveMediaSettings(req, res, next) {
  return saveMediaSettingsRoute(req, res, next);
}

async function getLocalizationSettings(req, res, next) {
  return getLocalizationSettingsRoute(req, res, next);
}
async function configurationLocalization(req, res, next) {
  const method = String(req.method || "").toUpperCase();
  if (method === "PATCH") {
    return saveLocalizationSettingsRoute(req, res, next);
  }
  return getLocalizationSettingsRoute(req, res, next);
}

async function saveLocalizationSettings(req, res, next) {
  return saveLocalizationSettingsRoute(req, res, next);
}

async function getPerformanceSettings(req, res, next) {
  return getPerformanceSettingsRoute(req, res, next);
}
async function configurationPerformance(req, res, next) {
  const method = String(req.method || "").toUpperCase();
  if (method === "PATCH") {
    return savePerformanceSettingsRoute(req, res, next);
  }
  return getPerformanceSettingsRoute(req, res, next);
}

async function savePerformanceSettings(req, res, next) {
  return savePerformanceSettingsRoute(req, res, next);
}

async function saveEnabledSkeletons(req, res, next) {
  return saveEnabledSkeletonsRoute(req, res, next);
}

async function schemaFileOperation(req, res, next) {
  return schemaFileOperationRoute(req, res, next);
}

async function saveEnabledThemes(req, res, next) {
  return saveEnabledThemesRoute(req, res, next);
}

async function saveEnabledBlocks(req, res, next) {
  return saveEnabledBlocksRoute(req, res, next);
}

async function systemBlocksList(req, res, next) {
  return systemBlocksListRoute(req, res, next);
}

async function configurationBlocks(req, res, next) {
  const method = String(req.method || "").toUpperCase();
  if (method === "PATCH") {
    return saveEnabledBlocksRoute(req, res, next);
  }
  return systemBlocksListRoute(req, res, next);
}

async function skeletonsList(req, res, next) {
  return skeletonsListRoute(req, res, next);
}

async function configurationSkeletons(req, res, next) {
  const method = String(req.method || "").toUpperCase();
  if (method === "PATCH") {
    return saveEnabledSkeletonsRoute(req, res, next);
  }
  return skeletonsListRoute(req, res, next);
}

async function getSkeleton(req, res, next) {
  if (
    req &&
    req.params &&
    Object.prototype.hasOwnProperty.call(req.params, "name") &&
    req.params.name
  ) {
    const query = ensureRequestQuery(req);
    if (!query.name) {
      query.name = req.params.name;
    }
  }
  if (
    req &&
    req.params &&
    Object.prototype.hasOwnProperty.call(req.params, "skeletonName") &&
    req.params.skeletonName
  ) {
    const query = ensureRequestQuery(req);
    if (!query.name) {
      query.name = req.params.skeletonName;
    }
  }
  if (req && req.query && req.query.skeletonName) {
    const query = ensureRequestQuery(req);
    if (!query.name) {
      query.name = req.query.skeletonName;
    }
  }
  if (req && req.body && req.body.skeletonName) {
    const query = ensureRequestQuery(req);
    if (!query.name) {
      query.name = req.body.skeletonName;
    }
  }
  return getSkeletonRoute(req, res, next);
}

async function themesList(req, res, next) {
  return themesListRoute(req, res, next);
}

async function configurationThemes(req, res, next) {
  const method = String(req.method || "").toUpperCase();
  if (method === "PATCH") {
    return saveEnabledThemesRoute(req, res, next);
  }
  return themesListRoute(req, res, next);
}

async function languagesList(req, res, next) {
  return languagesListRoute(req, res, next);
}

async function getLanguage(req, res, next) {
  return getLanguageRoute(req, res, next);
}

async function languageTranslations(req, res, next) {
  return languageTranslationsRoute(req, res, next);
}

async function systemVersion(req, res, next) {
  return systemVersionRoute(req, res, next);
}

async function systemEntities(req, res, next) {
  return systemEntitiesRoute(req, res, next);
}

async function systemEntityRecords(req, res, next) {
  return systemEntityRecordsRoute(req, res, next);
}

async function systemSchemas(req, res, next) {
  return systemSchemasRoute(req, res, next);
}

module.exports = {
  generateAppStore,
  systemStatus,
  systemVersion,
  systemEntities,
  systemEntityRecords,
  systemSchemas,
  getApiKeys,
  configurationApiKeys,
  saveApiKeys,
  getMediaSettings,
  configurationMedia,
  saveMediaSettings,
  getLocalizationSettings,
  configurationLocalization,
  saveLocalizationSettings,
  getPerformanceSettings,
  configurationPerformance,
  savePerformanceSettings,
  saveEnabledSkeletons,
  schemaFileOperation,
  saveEnabledThemes,
  saveEnabledBlocks,
  systemBlocksList,
  configurationBlocks,
  skeletonsList,
  configurationSkeletons,
  getSkeleton,
  themesList,
  configurationThemes,
  languagesList,
  getLanguage,
  languageTranslations,
};
