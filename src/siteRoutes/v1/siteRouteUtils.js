const fs = require('fs');
const path = require('path');
const canonicalFormat = require('../../lib/canonicalFormat.js');
const { HAXCMS, systemStructureContext } = require('../../lib/HAXCMS.js');
const { legacySlugMatches } = require('../../lib/slugRules.js');
const {
  platformAllows,
  featureDisabledResponse,
} = require('../../lib/platformFeatures.js');

const FORMAT_ALIASES = {
  json: 'json',
  'application/json': 'json',
  'application/vnd.oai.openapi+json': 'json',
  'application/vnd.oai.openapi+json;version=3.0': 'json',
  md: 'md',
  markdown: 'md',
  'text/markdown': 'md',
  yaml: 'yaml',
  yml: 'yaml',
  'application/yaml': 'yaml',
  'application/x-yaml': 'yaml',
  'text/yaml': 'yaml',
  xml: 'xml',
  'application/xml': 'xml',
  'text/xml': 'xml',
  html: 'html',
  'text/html': 'html',
};

const FORMAT_TO_EXTENSION = {
  json: 'json',
  md: 'md',
  yaml: 'yaml',
  xml: 'xml',
  html: 'html',
};

const FORMAT_TO_MIME = {
  json: 'application/json',
  md: 'text/markdown',
  yaml: 'application/yaml',
  xml: 'application/xml',
  html: 'text/html',
};

const DEFAULT_QUERY_GRAMMAR = [
  'filter.*',
  'page.limit',
  'page.offset',
  'sort',
  'fields',
  'include',
  'format',
  'mode',
];

const DEFAULT_FORMATS = [
  'application/json',
  'text/markdown',
  'application/yaml',
  'application/xml',
  'text/html',
];

function getRequestPath(req) {
  if (req && typeof req.originalUrl === 'string' && req.originalUrl !== '') {
    return req.originalUrl.split('?')[0];
  }
  if (req && typeof req.url === 'string' && req.url !== '') {
    return req.url.split('?')[0];
  }
  if (
    req &&
    req.route &&
    typeof req.route.path === 'string' &&
    req.route.path !== ''
  ) {
    return req.route.path;
  }
  return '';
}

function getApiBasePathFromRequestPath(requestPath = '') {
  // Linear scan equivalent of /^(.*\/x\/api)(?:\/.*)?$/, which backtracks
  // polynomially on long paths. Takes the last "/x/api" that ends the path or
  // is followed by "/"; "." in the old pattern never matched line terminators.
  const value = String(requestPath || '');
  const marker = '/x/api';
  const lineTerminator = /[\n\r\u2028\u2029]/;
  let position = value.lastIndexOf(marker);
  while (position !== -1) {
    const end = position + marker.length;
    const prefix = value.slice(0, end);
    const rest = value.slice(end);
    if (
      !lineTerminator.test(prefix) &&
      (rest === '' || (rest.charAt(0) === '/' && !lineTerminator.test(rest)))
    ) {
      return prefix;
    }
    position = position === 0 ? -1 : value.lastIndexOf(marker, position - 1);
  }
  return '/x/api';
}

function getApiBasePath(req) {
  return getApiBasePathFromRequestPath(getRequestPath(req));
}

function getMultisiteSiteNameFromPath(requestPath = '') {
  const parts = String(requestPath || '')
    .split('/')
    .filter((part) => part !== '');
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === HAXCMS.sitesDirectory && parts[i + 1]) {
      return decodeURIComponent(parts[i + 1]);
    }
  }
  return '';
}
function normalizeSiteNameCandidate(siteName = '') {
  const cleanSiteName = String(siteName || '').trim();
  if (cleanSiteName === '') {
    return '';
  }
  try {
    return decodeURIComponent(cleanSiteName);
  } catch {
    return cleanSiteName;
  }
}

function getSiteNameFromRequestPayload(req) {
  if (!req || typeof req !== 'object') {
    return '';
  }
  const candidateKeys = ['siteName', 'site', 'sitename', 'site_name'];
  const sources = [];
  if (req.params && typeof req.params === 'object') {
    sources.push(req.params);
  }
  if (req.query && typeof req.query === 'object') {
    sources.push(req.query);
  }
  if (req.body && typeof req.body === 'object') {
    sources.push(req.body);
  }
  for (let s = 0; s < sources.length; s++) {
    const source = sources[s];
    for (let k = 0; k < candidateKeys.length; k++) {
      const key = candidateKeys[k];
      if (
        Object.prototype.hasOwnProperty.call(source, key) &&
        String(source[key] || '').trim() !== ''
      ) {
        return normalizeSiteNameCandidate(source[key]);
      }
    }
  }
  return '';
}

function getSiteNameFromRequestReferer(req) {
  const referer = getRequestHeaderValue(req, 'referer');
  if (referer === '') {
    return '';
  }
  try {
    const parsed = new URL(referer);
    const refererSiteName = getMultisiteSiteNameFromPath(parsed.pathname);
    if (refererSiteName !== '') {
      return refererSiteName;
    }
  } catch {
    // intentionally ignored
  }
  return getMultisiteSiteNameFromPath(referer);
}

function getSiteNameFromAuthContext(req) {
  if (
    req &&
    req.haxcmsSiteApiAuth &&
    typeof req.haxcmsSiteApiAuth === 'object' &&
    req.haxcmsSiteApiAuth.siteName
  ) {
    return normalizeSiteNameCandidate(req.haxcmsSiteApiAuth.siteName);
  }
  return '';
}

async function loadResolvedSiteByName(siteName = '') {
  const normalizedSiteName = normalizeSiteNameCandidate(siteName);
  if (normalizedSiteName === '') {
    return null;
  }
  try {
    const site = await HAXCMS.loadSite(normalizedSiteName);
    if (site && site.manifest && site.siteDirectory) {
      return site;
    }
  } catch {
    // intentionally ignored
  }
  return null;
}

async function resolveSiteForRequest(req) {
  const requestPath = getRequestPath(req);
  const pathSiteName = getMultisiteSiteNameFromPath(requestPath);
  if (pathSiteName !== '') {
    const pathResolvedSite = await loadResolvedSiteByName(pathSiteName);
    if (pathResolvedSite) {
      return pathResolvedSite;
    }
  }
  const authContextSiteName = getSiteNameFromAuthContext(req);
  if (authContextSiteName !== '') {
    const authResolvedSite = await loadResolvedSiteByName(authContextSiteName);
    if (authResolvedSite) {
      return authResolvedSite;
    }
  }
  const payloadSiteName = getSiteNameFromRequestPayload(req);
  if (payloadSiteName !== '') {
    const payloadResolvedSite = await loadResolvedSiteByName(payloadSiteName);
    if (payloadResolvedSite) {
      return payloadResolvedSite;
    }
  }
  const refererSiteName = getSiteNameFromRequestReferer(req);
  if (refererSiteName !== '') {
    const refererResolvedSite = await loadResolvedSiteByName(refererSiteName);
    if (refererResolvedSite) {
      return refererResolvedSite;
    }
  }
  return await systemStructureContext();
}

function normalizeManifestItems(site) {
  if (!site || !site.manifest || !site.manifest.items) {
    return [];
  }
  if (Array.isArray(site.manifest.items)) {
    return site.manifest.items.filter((item) => item);
  }
  const items = [];
  for (const key in site.manifest.items) {
    if (site.manifest.items[key]) {
      items.push(site.manifest.items[key]);
    }
  }
  return items;
}

function getOrderedItems(site) {
  const items = normalizeManifestItems(site);
  if (
    site &&
    site.manifest &&
    typeof site.manifest.orderTree === 'function'
  ) {
    try {
      return site.manifest.orderTree(items);
    }
    catch {
      return items;
    }
  }
  return items;
}

function normalizeTagList(tags) {
  if (Array.isArray(tags)) {
    return tags
      .map((tag) => String(tag || '').trim())
      .filter((tag) => tag !== '');
  }
  if (typeof tags === 'string') {
    return tags
      .split(',')
      .map((tag) => tag.trim())
      .filter((tag) => tag !== '');
  }
  return [];
}

function toIsoDateFromUnixTime(value) {
  const parsed = Number(value);
  if (Number.isNaN(parsed) || parsed <= 0) {
    return null;
  }
  return new Date(parsed * 1000).toISOString();
}

function getSiteLanguage(site) {
  if (
    site &&
    site.manifest &&
    site.manifest.metadata &&
    site.manifest.metadata.site &&
    site.manifest.metadata.site.settings &&
    site.manifest.metadata.site.settings.lang
  ) {
    return String(site.manifest.metadata.site.settings.lang);
  }
  if (site && site.language) {
    return String(site.language);
  }
  return 'en';
}

function getSiteTheme(site) {
  if (
    site &&
    site.manifest &&
    site.manifest.metadata &&
    site.manifest.metadata.theme &&
    site.manifest.metadata.theme.element
  ) {
    return String(site.manifest.metadata.theme.element);
  }
  return null;
}

function getSiteBasePath(site) {
  if (
    site &&
    site.manifest &&
    site.manifest.metadata &&
    site.manifest.metadata.site &&
    site.manifest.metadata.site.name
  ) {
    let basePath = String(HAXCMS.basePath || '/');
    if (basePath.charAt(0) !== '/') {
      basePath = '/' + basePath;
    }
    if (basePath.charAt(basePath.length - 1) !== '/') {
      basePath += '/';
    }
    if (
      site.basePath &&
      String(site.basePath).indexOf('/' + HAXCMS.sitesDirectory + '/') !== -1
    ) {
      return `${basePath}${HAXCMS.sitesDirectory}/${site.manifest.metadata.site.name}/`;
    }
    return `${basePath}${site.manifest.metadata.site.name}/`;
  }
  return String(HAXCMS.basePath || '/');
}

function getQueryObject(req) {
  if (req && req.query && typeof req.query === 'object') {
    return req.query;
  }
  return {};
}

function ensureRequestQueryObject(req) {
  if (!req.query || typeof req.query !== 'object') {
    req.query = {};
  }
  return req.query;
}

function ensureRequestBodyObject(req) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    req.body = {};
  }
  return req.body;
}

function getRequestHeaderValue(req, headerName = '') {
  if (!req || !req.headers || typeof req.headers !== 'object') {
    return '';
  }
  const normalizedName = String(headerName || '').toLowerCase().trim();
  if (normalizedName === '') {
    return '';
  }
  const value = req.headers[normalizedName];
  if (Array.isArray(value)) {
    return value.length > 0 ? String(value[0] || '').trim() : '';
  }
  if (typeof value === 'string') {
    return value.trim();
  }
  return '';
}

function getSiteNameFromResolvedSite(site) {
  if (
    site &&
    site.manifest &&
    site.manifest.metadata &&
    site.manifest.metadata.site &&
    typeof site.manifest.metadata.site.name === 'string' &&
    site.manifest.metadata.site.name.trim() !== ''
  ) {
    return site.manifest.metadata.site.name.trim();
  }
  return '';
}

function decodePathToken(value = '') {
  let normalized = String(value || '').trim();
  if (normalized === '') {
    return '';
  }
  try {
    normalized = decodeURIComponent(normalized);
  } catch {
    // intentionally ignored
  }
  normalized = normalizePathForResponse(normalized).replace(/^\/+/, '');
  return normalized;
}

function normalizeOperationName(value = '') {
  return String(value || '')
    .trim()
    .toLowerCase();
}

function getQueryValue(req, key, fallbackValue = '') {
  const query = getQueryObject(req);
  if (!Object.prototype.hasOwnProperty.call(query, key)) {
    return fallbackValue;
  }
  return query[key];
}

function getCsvQuery(req, key) {
  const value = getQueryValue(req, key, '');
  if (Array.isArray(value)) {
    const values = [];
    for (let i = 0; i < value.length; i++) {
      const part = String(value[i] || '').trim();
      if (part !== '') {
        values.push(part);
      }
    }
    return values;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    return [];
  }
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

function getNumberQuery(req, key, fallbackValue, min = null, max = null) {
  const value = getQueryValue(req, key, fallbackValue);
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) {
    return fallbackValue;
  }
  let output = parsed;
  if (typeof min === 'number' && output < min) {
    output = min;
  }
  if (typeof max === 'number' && output > max) {
    output = max;
  }
  return output;
}

function getBooleanQuery(req, key, fallbackValue = null) {
  const query = getQueryObject(req);
  if (!Object.prototype.hasOwnProperty.call(query, key)) {
    return fallbackValue;
  }
  return parseBooleanFromInput(query[key], fallbackValue);
}

function parseBooleanFromInput(value, fallback = null) {
  if (value === null || typeof value === 'undefined' || value === '') {
    return fallback;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return value !== 0;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (
      normalized === '1' ||
      normalized === 'true' ||
      normalized === 'yes' ||
      normalized === 'on'
    ) {
      return true;
    }
    if (
      normalized === '0' ||
      normalized === 'false' ||
      normalized === 'no' ||
      normalized === 'off'
    ) {
      return false;
    }
  }
  return fallback;
}

/**
 * Coerce a boolean-like setting value the way haxcms-php does with
 * filter_var($value, FILTER_VALIDATE_BOOLEAN, FILTER_NULL_ON_FAILURE), so
 * both backends accept and refuse the same values.
 * true: true, 1, "1", "true", "on", "yes"; false: false, 0, "0", "false",
 * "off", "no", "", null (strings are trimmed and case-insensitive).
 * Anything else (other numbers, other strings, arrays, objects) is null.
 */
function coerceBooleanLike(value) {
  if (value === null || typeof value === 'boolean') {
    return value === true;
  }
  if (typeof value === 'number') {
    if (value === 1) {
      return true;
    }
    if (value === 0) {
      return false;
    }
    return null;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'on', 'yes'].includes(normalized)) {
      return true;
    }
    if (['0', 'false', 'off', 'no', ''].includes(normalized)) {
      return false;
    }
  }
  return null;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyAllowedKeys(object, allowedKeys) {
  if (!isPlainObject(object)) {
    return false;
  }
  for (const key of Object.keys(object)) {
    if (!allowedKeys.has(key)) {
      return false;
    }
  }
  return true;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeString(value) {
  return value === null || typeof value === 'undefined' ? '' : String(value);
}

function ensureSiteMetadataContainers(site) {
  if (!site.manifest.metadata) {
    site.manifest.metadata = {};
  }
  if (!site.manifest.metadata.site) {
    site.manifest.metadata.site = {};
  }
  if (!site.manifest.metadata.site.settings) {
    site.manifest.metadata.site.settings = {};
  }
}

function assertSiteFeature(site, res, featureName, message) {
  if (!site || !site.manifest) {
    res.status(400).json({ status: 400, data: { message: 'Site is required' } });
    return false;
  }
  if (!platformAllows(site, featureName)) {
    featureDisabledResponse(res, message);
    return false;
  }
  return true;
}

function normalizeSortTokens(sortValue = '', defaultSort = '') {
  let source = String(sortValue || '').trim();
  if (source === '' && defaultSort) {
    source = String(defaultSort || '').trim();
  }
  if (source === '') {
    return [];
  }
  return source
    .split(',')
    .map((part) => String(part || '').trim())
    .filter((part) => part !== '')
    .map((part) => {
      let desc = false;
      let key = part;
      if (part.charAt(0) === '-') {
        desc = true;
        key = part.substring(1);
      }
      return {
        key,
        desc,
      };
    })
    .filter((part) => part.key !== '');
}

function getValueByPath(obj, pathExpression = '') {
  if (!obj || typeof obj !== 'object') {
    return undefined;
  }
  const parts = String(pathExpression || '')
    .split('.')
    .filter((part) => part !== '');
  if (parts.length === 0) {
    return undefined;
  }
  let active = obj;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (
      active &&
      typeof active === 'object' &&
      Object.prototype.hasOwnProperty.call(active, part)
    ) {
      active = active[part];
      continue;
    }
    return undefined;
  }
  return active;
}

function comparePrimitiveValues(a, b, desc = false) {
  if (a === b) {
    return 0;
  }
  const aUndefined = typeof a === 'undefined' || a === null;
  const bUndefined = typeof b === 'undefined' || b === null;
  if (aUndefined && bUndefined) {
    return 0;
  }
  if (aUndefined) {
    return desc ? 1 : -1;
  }
  if (bUndefined) {
    return desc ? -1 : 1;
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return desc ? b - a : a - b;
  }
  const aValue = String(a).toLowerCase();
  const bValue = String(b).toLowerCase();
  if (aValue === bValue) {
    return 0;
  }
  if (desc) {
    return aValue < bValue ? 1 : -1;
  }
  return aValue < bValue ? -1 : 1;
}

function sortRecords(records = [], sortValue = '', defaultSort = '') {
  const tokens = normalizeSortTokens(sortValue, defaultSort);
  if (tokens.length === 0) {
    return [...records];
  }
  const output = [...records];
  output.sort((a, b) => {
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      let aValue = getValueByPath(a, token.key);
      let bValue = getValueByPath(b, token.key);
      if (typeof aValue === 'undefined' && token.key.indexOf('.') === -1) {
        aValue = getValueByPath(a, `metadata.${token.key}`);
      }
      if (typeof bValue === 'undefined' && token.key.indexOf('.') === -1) {
        bValue = getValueByPath(b, `metadata.${token.key}`);
      }
      const comparison = comparePrimitiveValues(aValue, bValue, token.desc);
      if (comparison !== 0) {
        return comparison;
      }
    }
    return 0;
  });
  return output;
}

function paginateRecords(records = [], req, defaultLimit = 25, maxLimit = 200) {
  const limit = getNumberQuery(req, 'page.limit', defaultLimit, 1, maxLimit);
  const offset = getNumberQuery(req, 'page.offset', 0, 0);
  return {
    page: {
      limit,
      offset,
      total: records.length,
    },
    records: records.slice(offset, offset + limit),
  };
}

function setValueByPath(target, pathExpression, value) {
  const parts = String(pathExpression || '')
    .split('.')
    .filter((part) => part !== '');
  if (parts.length === 0) {
    return;
  }
  let active = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!Object.prototype.hasOwnProperty.call(active, part)) {
      active[part] = {};
    }
    if (!active[part] || typeof active[part] !== 'object') {
      active[part] = {};
    }
    active = active[part];
  }
  active[parts[parts.length - 1]] = value;
}

function projectRecord(record, fields = []) {
  if (!record || typeof record !== 'object') {
    return record;
  }
  if (!Array.isArray(fields) || fields.length === 0) {
    return record;
  }
  const output = {};
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const value = getValueByPath(record, field);
    if (typeof value !== 'undefined') {
      setValueByPath(output, field, value);
    }
  }
  return output;
}

function projectCollection(records = [], fields = []) {
  if (!Array.isArray(fields) || fields.length === 0) {
    return records;
  }
  return records.map((record) => projectRecord(record, fields));
}

/**
 * decodeURIComponent, but a value that is not a valid encoding (a lone %,
 * bytes that are not UTF-8) is kept as it is instead of throwing. haxcms-php
 * SiteRouteUtils::decodeUriComponentOrKeep follows the same rule.
 */
function decodeUriComponentOrKeep(value) {
  const text = String(value);
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function findItemByIdOrSlug(site, idOrSlug) {
  if (!site || !site.manifest || !idOrSlug) {
    return null;
  }
  const value = decodeUriComponentOrKeep(String(idOrSlug || '').trim());
  if (value === '') {
    return null;
  }
  if (typeof site.manifest.getItemById === 'function') {
    const byId = site.manifest.getItemById(value);
    if (byId) {
      return byId;
    }
  }
  if (typeof site.manifest.getItemByProperty === 'function') {
    const bySlug = site.manifest.getItemByProperty('slug', value);
    if (bySlug) {
      return bySlug;
    }
  }
  const allItems = normalizeManifestItems(site);
  for (let i = 0; i < allItems.length; i++) {
    const item = allItems[i];
    if (!item) {
      continue;
    }
    if (String(item.id || '') === value || String(item.slug || '') === value) {
      return item;
    }
  }
  // a slug saved with a leading "/" answers to the value without it
  for (let i = 0; i < allItems.length; i++) {
    if (allItems[i] && legacySlugMatches(allItems[i].slug, value)) {
      return allItems[i];
    }
  }
  return null;
}

// Reading a page is synchronous work (path checks, file read, filtering), so
// a loop over every page of a large site would hold the event loop for its
// whole length and every other request would wait behind it. Loops that read
// each page call this between pages; every YIELD_EVERY_PAGES pages it lets
// waiting requests run. It changes no result, only when the work happens.
const YIELD_EVERY_PAGES = 25;
function yieldEveryFewPages(index) {
  if (index === 0 || index % YIELD_EVERY_PAGES !== 0) {
    return null;
  }
  return new Promise((resolve) => {
    if (typeof setImmediate === 'function') {
      setImmediate(resolve);
    }
    else {
      setTimeout(resolve, 0);
    }
  });
}

async function getItemContent(site, item) {
  if (!site || !item || !item.id || typeof site.loadNode !== 'function') {
    return '';
  }
  const page = site.loadNode(item.id);
  if (!page || typeof site.getPageContent !== 'function') {
    return '';
  }
  try {
    const content = await site.getPageContent(page);
    if (typeof content === 'string') {
      return content;
    }
  }
  catch {
    // intentionally ignored
  }
  return '';
}

function extractCustomElementTagsFromHtml(html = '') {
  const usage = {};
  const source = String(html || '');
  const regex = /<([a-z][a-z0-9-]*-[a-z0-9-]*)\b/gi;
  let matched = regex.exec(source);
  while (matched) {
    const tag = String(matched[1] || '').toLowerCase();
    if (tag !== '') {
      usage[tag] = (usage[tag] || 0) + 1;
    }
    matched = regex.exec(source);
  }
  return usage;
}

async function collectCustomElementUsage(site, items = []) {
  const usage = {};
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    await yieldEveryFewPages(i);
    const html = await getItemContent(site, item);
    const matches = extractCustomElementTagsFromHtml(html);
    for (const key in matches) {
      usage[key] = (usage[key] || 0) + matches[key];
    }
  }
  return usage;
}

function normalizePathForResponse(value = '') {
  return String(value).split(path.sep).join('/');
}

function isManagedDerivativePath(relativePath = '') {
  const normalizedRelativePath = normalizePathForResponse(relativePath).replace(
    /^\/+/,
    '',
  );
  return (
    normalizedRelativePath === 'haxcms-managed' ||
    normalizedRelativePath.indexOf('haxcms-managed/') === 0
  );
}

function collectSiteFiles(site, siteFilePath, search = '') {
  const files = [];
  if (!fs.existsSync(siteFilePath) || !fs.lstatSync(siteFilePath).isDirectory()) {
    return files;
  }
  const searchValue = String(search || '').toLowerCase().trim();
  const ignoredFiles = [
    '.',
    '..',
    '.gitkeep',
    '.DS_Store',
    '._.DS_Store',
    '.htaccess',
    '._htaccess',
  ];
  const directories = [siteFilePath];
  while (directories.length) {
    const activeDirectory = directories.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(activeDirectory);
    }
    catch {
      entries = [];
    }
    for (let i = 0; i < entries.length; i++) {
      const entryName = entries[i];
      if (ignoredFiles.indexOf(entryName) !== -1) {
        continue;
      }
      const absoluteEntryPath = path.join(activeDirectory, entryName);
      let entryStats = null;
      try {
        entryStats = fs.lstatSync(absoluteEntryPath);
      }
      catch {
        entryStats = null;
      }
      if (!entryStats || entryStats.isSymbolicLink()) {
        continue;
      }
      if (entryStats.isDirectory()) {
        const relativeDirectoryPath = normalizePathForResponse(
          path.relative(siteFilePath, absoluteEntryPath),
        );
        if (isManagedDerivativePath(relativeDirectoryPath)) {
          continue;
        }
        directories.push(absoluteEntryPath);
        continue;
      }
      if (!entryStats.isFile()) {
        continue;
      }
      const relativePath = normalizePathForResponse(
        path.relative(siteFilePath, absoluteEntryPath),
      );
      if (relativePath === '' || isManagedDerivativePath(relativePath)) {
        continue;
      }
      if (
        searchValue !== '' &&
        relativePath.toLowerCase().indexOf(searchValue) === -1 &&
        entryName.toLowerCase().indexOf(searchValue) === -1
      ) {
        continue;
      }
      files.push({
        relativePath,
        absolutePath: absoluteEntryPath,
        stats: entryStats,
      });
    }
  }
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return files;
}

function normalizeFormatValue(value = '') {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === '') {
    return '';
  }
  if (Object.prototype.hasOwnProperty.call(FORMAT_ALIASES, normalized)) {
    return FORMAT_ALIASES[normalized];
  }
  return '';
}

function normalizeAllowedFormats(allowedFormats = ['json']) {
  const normalized = [];
  for (let i = 0; i < allowedFormats.length; i++) {
    const format = normalizeFormatValue(allowedFormats[i]);
    if (format && normalized.indexOf(format) === -1) {
      normalized.push(format);
    }
  }
  if (normalized.length === 0) {
    normalized.push('json');
  }
  return normalized;
}

function parseAcceptHeader(acceptHeader = '') {
  if (typeof acceptHeader !== 'string' || acceptHeader.trim() === '') {
    return [];
  }
  return acceptHeader
    .split(',')
    .map((entry) => String(entry || '').trim())
    .filter((entry) => entry !== '')
    .map((entry) => {
      const parts = entry.split(';').map((part) => part.trim());
      const mediaType = parts[0].toLowerCase();
      let quality = 1;
      for (let i = 1; i < parts.length; i++) {
        const section = parts[i];
        if (section.indexOf('q=') === 0) {
          const parsedQuality = Number(section.substring(2));
          if (!Number.isNaN(parsedQuality)) {
            quality = parsedQuality;
          }
        }
      }
      return {
        mediaType,
        quality,
      };
    })
    .sort((a, b) => b.quality - a.quality);
}

function detectResponseFormat(req, allowedFormats = ['json'], defaultFormat = 'json') {
  const normalizedAllowed = normalizeAllowedFormats(allowedFormats);
  const queryFormat = normalizeFormatValue(getQueryValue(req, 'format', ''));
  if (queryFormat && normalizedAllowed.indexOf(queryFormat) !== -1) {
    return queryFormat;
  }
  const normalizedDefault = normalizeFormatValue(defaultFormat);
  if (
    normalizedDefault &&
    normalizedAllowed.indexOf(normalizedDefault) !== -1
  ) {
    return normalizedDefault;
  }
  const requestedAccept = parseAcceptHeader(
    req && req.headers && typeof req.headers.accept === 'string'
      ? req.headers.accept
      : '',
  );
  for (let i = 0; i < requestedAccept.length; i++) {
    const acceptEntry = requestedAccept[i];
    if (acceptEntry.mediaType === '*/*') {
      break;
    }
    const normalizedAccept = normalizeFormatValue(acceptEntry.mediaType);
    if (normalizedAccept && normalizedAllowed.indexOf(normalizedAccept) !== -1) {
      return normalizedAccept;
    }
  }
  return normalizedAllowed[0];
}

function getRepresentationPath(resourcePath, format) {
  const ext = FORMAT_TO_EXTENSION[format] || 'json';
  const cleanPath = String(resourcePath || '')
    .split('?')[0]
    .replace(/\.(json|md|markdown|yaml|yml|xml|html)$/i, '');
  return `${cleanPath}.${ext}`;
}

function setRepresentationHeaders(res, resourcePath, allowedFormats, selectedFormat) {
  if (!res || typeof res.setHeader !== 'function') {
    return;
  }
  const normalizedAllowed = normalizeAllowedFormats(allowedFormats);
  res.setHeader('Vary', 'Accept');
  res.setHeader(
    'Content-Location',
    getRepresentationPath(resourcePath, selectedFormat),
  );
  const alternates = [];
  for (let i = 0; i < normalizedAllowed.length; i++) {
    const format = normalizedAllowed[i];
    const href = getRepresentationPath(resourcePath, format);
    const mimeType = FORMAT_TO_MIME[format] || 'application/octet-stream';
    alternates.push(`<${href}>; rel="alternate"; type="${mimeType}"`);
  }
  if (alternates.length > 0) {
    res.setHeader('Link', alternates.join(', '));
  }
}

function escapeHtmlValue(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // &#039;, the entity PHP's htmlspecialchars(ENT_QUOTES) writes, so both
    // backends give the same bytes
    .replace(/'/g, '&#039;');
}

function escapeXmlValue(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function getSafeXmlTag(tag = '') {
  let normalized = String(tag || '').replace(/[^a-zA-Z0-9_-]/g, '-');
  if (normalized === '' || /^[0-9]/.test(normalized)) {
    normalized = `item-${normalized}`;
  }
  return normalized;
}

function toXmlNode(name, value) {
  const tag = getSafeXmlTag(name);
  if (value === null || typeof value === 'undefined') {
    return `<${tag}></${tag}>`;
  }
  if (Array.isArray(value)) {
    const children = value.map((item) => toXmlNode('item', item)).join('');
    return `<${tag}>${children}</${tag}>`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    const children = keys
      .map((key) => toXmlNode(key, value[key]))
      .join('');
    return `<${tag}>${children}</${tag}>`;
  }
  return `<${tag}>${escapeXmlValue(value)}</${tag}>`;
}

function serializeMarkdown(payload) {
  if (typeof payload === 'string') {
    return payload;
  }
  return canonicalFormat.prettyJson(payload);
}

function serializePayload(payload, format) {
  switch (format) {
    case 'yaml':
      // the canonical YAML both backends write (lib/canonicalFormat.js)
      return canonicalFormat.yaml(payload);
    case 'xml':
      return `<?xml version="1.0" encoding="UTF-8"?>\n${toXmlNode('response', payload)}`;
    case 'md':
      return serializeMarkdown(payload);
    case 'html':
      if (typeof payload === 'string') {
        return payload;
      }
      // the canonical pretty JSON both backends write (4 spaces)
      return `<pre>${escapeHtmlValue(canonicalFormat.prettyJson(payload))}</pre>`;
    case 'json':
    default:
      return canonicalFormat.json(payload);
  }
}

function sendFormattedResponse(req, res, data, options = {}) {
  const statusCode = typeof options.statusCode === 'number' ? options.statusCode : 200;
  const allowedFormats = normalizeAllowedFormats(options.allowedFormats || ['json']);
  const defaultFormat = options.defaultFormat || 'json';
  const envelope = options.envelope === false ? false : true;
  const resourcePath = options.resourcePath || getRequestPath(req);
  const selectedFormat = detectResponseFormat(req, allowedFormats, defaultFormat);
  const payload = envelope ? { status: statusCode, data } : data;
  const rawByFormat = options.rawByFormat && typeof options.rawByFormat === 'object'
    ? options.rawByFormat
    : {};
  setRepresentationHeaders(res, resourcePath, allowedFormats, selectedFormat);
  if (selectedFormat === 'json') {
    return res.status(statusCode).json(payload);
  }
  res.status(statusCode);
  res.setHeader(
    'Content-Type',
    `${FORMAT_TO_MIME[selectedFormat] || 'text/plain'}; charset=utf-8`,
  );
  if (Object.prototype.hasOwnProperty.call(rawByFormat, selectedFormat)) {
    const rawValue = rawByFormat[selectedFormat];
    if (typeof rawValue === 'string') {
      return res.send(rawValue);
    }
    return res.send(serializePayload(rawValue, selectedFormat));
  }
  return res.send(serializePayload(payload, selectedFormat));
}

function itemToSummary(item, apiBasePath = '/x/api') {
  const metadata = item && item.metadata && typeof item.metadata === 'object'
    ? item.metadata
    : {};
  const itemLookupValue =
    item && item.slug ? String(item.slug) : item && item.id ? String(item.id) : '';
  const parentLookupValue = item && item.parent ? String(item.parent) : '';
  const itemIdValue = item && item.id ? String(item.id) : '';
  const links = {
    self: `${apiBasePath}/v1/items/${encodeURIComponent(itemLookupValue)}`,
    content: `${apiBasePath}/v1/content/${encodeURIComponent(itemLookupValue)}`,
  };
  if (parentLookupValue !== '') {
    links.parent = `${apiBasePath}/v1/items/${encodeURIComponent(parentLookupValue)}`;
  }
  if (itemIdValue !== '') {
    links.children = `${apiBasePath}/v1/items?filter.parent=${encodeURIComponent(itemIdValue)}`;
  }
  return {
    id: item && item.id ? item.id : null,
    title: item && item.title ? item.title : '',
    slug: item && item.slug ? item.slug : '',
    parent: item && item.parent ? item.parent : null,
    indent: item && typeof item.indent !== 'undefined' ? Number(item.indent) : 0,
    order: item && typeof item.order !== 'undefined' ? Number(item.order) : 0,
    location: item && item.location ? item.location : '',
    description: item && item.description ? item.description : '',
    metadata,
    tags: normalizeTagList(metadata.tags),
    published: metadata.published !== false,
    links,
    related: [
      {
        rel: 'entity',
        type: 'item',
        href: `${apiBasePath}/v1/entities#item`,
      },
      {
        rel: 'schema',
        type: 'jsonOutlineSchema',
        href: `${apiBasePath}/v1/schemas?filter.kind=jsonOutlineSchema`,
      },
      {
        rel: 'schema',
        type: 'jsonOutlineSchemaItem',
        href: `${apiBasePath}/v1/schemas?filter.kind=jsonOutlineSchemaItem`,
      },
    ],
  };
}

function contentToRecord(item, body = '') {
  return {
    id: item && item.id ? item.id : null,
    slug: item && item.slug ? item.slug : '',
    title: item && item.title ? item.title : '',
    format: 'html',
    mode: 'bundle',
    body: typeof body === 'string' ? body : '',
  };
}
function isMetadataBooleanTrue(value = null) {
  if (value === true || value === 1) {
    return true;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (
      normalized === '1' ||
      normalized === 'true' ||
      normalized === 'yes' ||
      normalized === 'on'
    ) {
      return true;
    }
  }
  return false;
}

function isMetadataBooleanFalse(value = null) {
  if (value === false || value === 0) {
    return true;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (
      normalized === '0' ||
      normalized === 'false' ||
      normalized === 'no' ||
      normalized === 'off'
    ) {
      return true;
    }
  }
  return false;
}

function getItemMetadata(item = null) {
  if (
    item &&
    item.metadata &&
    typeof item.metadata === 'object'
  ) {
    return item.metadata;
  }
  return {};
}

function isItemPublished(item = null) {
  const metadata = getItemMetadata(item);
  if (!Object.prototype.hasOwnProperty.call(metadata, 'published')) {
    return true;
  }
  return !isMetadataBooleanFalse(metadata.published);
}

function isItemHiddenFromMenu(item = null) {
  const metadata = getItemMetadata(item);
  if (!Object.prototype.hasOwnProperty.call(metadata, 'hideInMenu')) {
    return false;
  }
  return isMetadataBooleanTrue(metadata.hideInMenu);
}

function isItemVisibleToAnonymous(item = null) {
  return isItemPublished(item) && !isItemHiddenFromMenu(item);
}

function isAnonymousSiteApiRequest(req) {
  if (
    req &&
    req.haxcmsSiteApiAuth &&
    req.haxcmsSiteApiAuth.authenticated === true
  ) {
    return false;
  }
  return true;
}

// Defense-in-depth assertion for mutation handlers. The route gate
// (validateSiteApiRouteAccess) already enforces auth before dispatch, but
// handlers re-check the resolved auth context so a future routing change can
// never let an unauthenticated request reach a write path. When
// expectedSecurityLevel is provided the resolved level must match exactly.
function isSiteApiRequestAuthenticated(req, expectedSecurityLevel = '') {
  if (
    !req ||
    !req.haxcmsSiteApiAuth ||
    typeof req.haxcmsSiteApiAuth !== 'object' ||
    req.haxcmsSiteApiAuth.authenticated !== true
  ) {
    return false;
  }
  if (
    expectedSecurityLevel !== '' &&
    String(req.haxcmsSiteApiAuth.securityLevel || '') !== expectedSecurityLevel
  ) {
    return false;
  }
  return true;
}

function filterItemsForAnonymousAccess(items = [], req) {
  if (!isAnonymousSiteApiRequest(req)) {
    return [...items];
  }
  return items.filter((item) => isItemVisibleToAnonymous(item));
}

function applyItemFilters(items = [], req, site = null, options = {}) {
  const enforceAnonymousVisibility =
    options && options.enforceAnonymousVisibility === true;
  let output = [...items];
  if (enforceAnonymousVisibility) {
    output = filterItemsForAnonymousAccess(output, req);
  }
  const filterParent = getQueryValue(req, 'filter.parent', '');
  const filterAncestor = getQueryValue(req, 'filter.ancestor', '');
  const filterDepth = getNumberQuery(req, 'filter.depth', null, 0);
  const filterTags = getCsvQuery(req, 'filter.tags').map((tag) => tag.toLowerCase());
  const filterPublished = getBooleanQuery(req, 'filter.published', null);
  const filterPageType = String(getQueryValue(req, 'filter.pageType', '') || '').trim();
  if (filterAncestor !== '' && site && site.manifest && typeof site.manifest.findBranch === 'function') {
    try {
      const branch = site.manifest.findBranch(filterAncestor);
      if (Array.isArray(branch)) {
        const branchIds = new Set();
        for (let i = 0; i < branch.length; i++) {
          if (branch[i] && branch[i].id) {
            branchIds.add(branch[i].id);
          }
        }
        output = output.filter((item) => item && item.id && branchIds.has(item.id));
      }
    }
    catch {
      // intentionally ignored
    }
  }
  if (filterParent !== '') {
    output = output.filter((item) => {
      if (!item) {
        return false;
      }
      return String(item.parent || '') === String(filterParent);
    });
  }
  if (filterDepth !== null && filterAncestor !== '' && site && site.manifest) {
    const ancestorItem = findItemByIdOrSlug(site, filterAncestor);
    if (ancestorItem) {
      const baseIndent = Number(ancestorItem.indent || 0);
      output = output.filter((item) => {
        if (!item) {
          return false;
        }
        const indent = Number(item.indent || 0);
        return indent <= baseIndent + filterDepth;
      });
    }
  }
  if (filterTags.length > 0) {
    output = output.filter((item) => {
      const itemTags = normalizeTagList(
        item && item.metadata ? item.metadata.tags : [],
      ).map((tag) => tag.toLowerCase());
      for (let i = 0; i < filterTags.length; i++) {
        if (itemTags.indexOf(filterTags[i]) !== -1) {
          return true;
        }
      }
      return false;
    });
  }
  if (filterPublished !== null) {
    output = output.filter((item) => {
      const itemPublished = isItemPublished(item);
      return itemPublished === filterPublished;
    });
  }
  if (filterPageType !== '') {
    output = output.filter((item) => {
      if (!item || !item.metadata || !item.metadata.pageType) {
        return false;
      }
      return String(item.metadata.pageType) === filterPageType;
    });
  }
  return output;
}

// haxtheweb/issues#3293: a v1 write wrapper (site.js) loads the site to check
// the request, inside the site write lock, then hands the request to the
// route that saves it, which loaded the same site by the same name again.
// The wrapper remembers what it loaded; the route takes it with
// loadRequestSite. Only a load by exactly the same name is reused, once, so
// the route works on what its own HAXCMS.loadSite(name) would return.
const REQUEST_SITE = Symbol('haxcmsRequestSite');
function rememberRequestSite(req, loadName, site) {
  if (
    req &&
    typeof req === 'object' &&
    typeof loadName === 'string' &&
    loadName !== '' &&
    site
  ) {
    req[REQUEST_SITE] = { loadName, site };
  }
}
async function loadRequestSite(req, name) {
  const remembered = req && typeof req === 'object' ? req[REQUEST_SITE] : null;
  if (remembered) {
    req[REQUEST_SITE] = null;
    if (typeof name === 'string' && name === remembered.loadName) {
      return remembered.site;
    }
  }
  return HAXCMS.loadSite(name);
}

module.exports = {
  DEFAULT_QUERY_GRAMMAR,
  rememberRequestSite,
  loadRequestSite,
  DEFAULT_FORMATS,
  FORMAT_TO_MIME,
  getRequestPath,
  getApiBasePathFromRequestPath,
  getApiBasePath,
  getMultisiteSiteNameFromPath,
  resolveSiteForRequest,
  normalizeManifestItems,
  getOrderedItems,
  normalizeTagList,
  toIsoDateFromUnixTime,
  getSiteLanguage,
  getSiteTheme,
  getSiteBasePath,
  ensureRequestQueryObject,
  ensureRequestBodyObject,
  getRequestHeaderValue,
  getSiteNameFromResolvedSite,
  decodePathToken,
  normalizeOperationName,
  getQueryValue,
  getCsvQuery,
  getNumberQuery,
  getBooleanQuery,
  parseBooleanFromInput,
  isPlainObject,
  hasOnlyAllowedKeys,
  hasOwn,
  normalizeString,
  ensureSiteMetadataContainers,
  coerceBooleanLike,
  assertSiteFeature,
  normalizeSortTokens,
  sortRecords,
  paginateRecords,
  projectRecord,
  projectCollection,
  findItemByIdOrSlug,
  getItemContent,
  yieldEveryFewPages,
  extractCustomElementTagsFromHtml,
  collectCustomElementUsage,
  collectSiteFiles,
  normalizePathForResponse,
  normalizeFormatValue,
  detectResponseFormat,
  setRepresentationHeaders,
  serializePayload,
  sendFormattedResponse,
  itemToSummary,
  contentToRecord,
  isItemPublished,
  isItemVisibleToAnonymous,
  isAnonymousSiteApiRequest,
  isSiteApiRequestAuthenticated,
  applyItemFilters,
  escapeHtmlValue,
  escapeXmlValue,
};
