// POST x/api/v1/plugins/insights.check (haxtheweb/issues#3575): core's side of the insights.check contract
// (haxcms-plugins schema/core-contracts.yaml). A screen asks for results by name and never names a plugin.
//
// Rules:
// - without `fresh`, plugins give back what they saved, so opening a screen sends nothing to another service;
// - `fresh` needs the names it is for, and is limited per user and site;
// - only a result a plugin's manifest says it provides is passed on;
// - `providers` lists the installed plugins that could answer, so a screen can offer to turn one on or finish its
//   settings. One the site is not offered, or that cannot run here, is not listed.
// Mirrors haxcms-php lib/plugins/HAXCMSInsightsCheck.php.
const { changeBudget } = require("../linkChecker.js");

const CONTRACT = "insights.check";
const RESULT_NAME = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/;
const MAX_NAMES = 20;
const MAX_PAGES = 500;
const MAX_URL_LENGTH = 2000;
// new checks per user and site: each one makes another service do real work
const RATE = { enabled: true, windowMs: 15 * 60 * 1000, max: 20 };

const isText = (v) => typeof v === "string";

/** The contract input a request body asks for, or { error }. */
function inputFrom(body) {
  const b =
    body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const input = {};
  if (b.provides !== undefined) {
    if (
      !Array.isArray(b.provides) ||
      b.provides.length === 0 ||
      b.provides.length > MAX_NAMES ||
      !b.provides.every((n) => isText(n) && RESULT_NAME.test(n))
    ) {
      return { error: "invalid provides value" };
    }
    input.provides = [...new Set(b.provides)];
  }
  if (b.pages !== undefined) {
    if (
      !Array.isArray(b.pages) ||
      b.pages.length > MAX_PAGES ||
      !b.pages.every((p) => isText(p) && p !== "" && p.length <= 200)
    ) {
      return { error: "invalid pages value" };
    }
    input.pages = b.pages;
  }
  if (b.url !== undefined && b.url !== "") {
    // an address to show another service: http(s), and never with a user name or password in it
    if (
      !isText(b.url) ||
      b.url.length > MAX_URL_LENGTH ||
      !/^https?:\/\/[^\s/?#@\\]+(?:[/?#][^\s\\]*)?$/i.test(b.url)
    ) {
      return { error: "invalid url value" };
    }
    input.url = b.url;
  }
  if (b.fresh === true) {
    if (!input.provides) {
      return { error: "provides is required" };
    }
    input.fresh = true;
  }
  return { input };
}

/** The result names a manifest says the plugin provides for the contract. */
function providedBy(manifest) {
  const list =
    manifest && Array.isArray(manifest.implements) ? manifest.implements : [];
  const entry = list.find(
    (e) => e && typeof e === "object" && e.name === CONTRACT,
  );
  return entry && Array.isArray(entry.provides) ? entry.provides : [];
}

/** What a screen can say about a plugin that could answer: on, needs-settings, inactive, off, or null to leave it out. */
function stateOf(entry) {
  if (entry.status === "active") {
    return "on";
  }
  if (entry.status === "inactive") {
    return (entry.unmet || []).some((u) =>
      String((u && u.key) || "").startsWith("settings."),
    )
      ? "needs-settings"
      : "inactive";
  }
  return entry.status !== "refused" &&
    entry.offered === true &&
    entry.blocked !== true &&
    !(entry.unfit || []).length
    ? "off"
    : null;
}

/**
 * @param {object} h         the site's plugin engine for this request (null with no plugins)
 * @param {object[]} entries the registry as this site sees it
 * @param {object} body      { provides?, pages?, url?, fresh? }
 * @param {object} opts      { rateKey, now? }
 * @returns {Promise<{ status: number, data: object, retryAfterSeconds?: number }>}
 */
async function insightsCheck(h, entries, body, opts = {}) {
  const { input, error } = inputFrom(body);
  if (error) {
    return { status: 400, data: { message: error } };
  }
  const wanted = (name) => !input.provides || input.provides.includes(name);
  const providers = [];
  const names = new Map();
  for (const entry of h ? entries : []) {
    const p = h.get(entry.id);
    const provides = providedBy(p && p.manifest).filter(wanted);
    const state = provides.length ? stateOf(entry) : null;
    if (!state) {
      continue;
    }
    providers.push({
      plugin: entry.id,
      title: entry.title,
      provides,
      state,
      settingsEditable: entry.settingsEditable === true,
    });
    if (state === "on") {
      names.set(entry.id, provides);
    }
  }
  if (input.fresh && names.size > 0) {
    const budget = changeBudget(
      `insights.check::${opts.rateKey || ""}`,
      input.provides.length,
      typeof opts.now === "number" ? opts.now : Date.now(),
      RATE,
    );
    if (!budget.allowed) {
      return {
        status: 429,
        retryAfterSeconds: budget.retryAfterSeconds,
        data: {
          message: "Too many requests",
          retryAfterSeconds: budget.retryAfterSeconds,
        },
      };
    }
  }
  const results = {};
  const answers =
    names.size > 0 ? await h.callContract(CONTRACT, "check", input) : [];
  for (const { plugin, result } of answers) {
    const given = result && typeof result === "object" ? result.results : null;
    if (!given || typeof given !== "object") {
      continue;
    }
    for (const name of names.get(plugin) || []) {
      // the first plugin to answer a name wins, in cascade order
      if (
        Object.hasOwn(given, name) &&
        given[name] &&
        typeof given[name] === "object" &&
        !Object.hasOwn(results, name)
      ) {
        results[name] = { plugin, ...given[name] };
      }
    }
  }
  return { status: 200, data: { results, providers } };
}

module.exports = { insightsCheck, RATE };
