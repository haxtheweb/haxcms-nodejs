"use strict";

// Browser lifecycle + response collection for E2E tests.
// Uses puppeteer-core + the system Chrome binary (found via convertUtils
// findChromeExecutable). Never installs full puppeteer.

const puppeteer = require("puppeteer-core");
const fs = require("fs");

// HAXCMS_E2E_VIEWPORT="820x900" runs the suite at another size, e.g. the
// ~820px window where menus used to open over the dialog header
// (haxtheweb/issues#3508). Visual baselines are 1280x800 renders, so
// visual.cjs skips comparing (and writing) them at any other size.
function viewportFromEnv(value) {
  const m = /^\s*(\d{3,4})\s*x\s*(\d{3,4})\s*$/i.exec(String(value || ""));
  return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
}
const BASE_VIEWPORT = { width: 1280, height: 800 };
const DEFAULT_VIEWPORT =
  viewportFromEnv(process.env.HAXCMS_E2E_VIEWPORT) || BASE_VIEWPORT;
// HttpsFirstBalancedModeAutoEnable: recent Chrome turns on HTTPS-First
// (balanced) by itself and then refuses a plain-HTTP page on port 80 with
// net::ERR_BLOCKED_BY_CLIENT. Test servers such as the haxcms-php DDEV project
// (http://haxcms.ddev.site, used by its weekly perf run) are HTTP on purpose.
// localhost and ephemeral ports were never upgraded, so local runs are
// unchanged.
const DEFAULT_LAUNCH_ARGS = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-features=HttpsFirstBalancedModeAutoEnable",
];

// Chrome detection. Mirrors src/lib/convertUtils.js findChromeExecutable()
// (lines 275-296) exactly — that function is the canonical detector used by
// htmlToPdfBuffer but is NOT exported from convertUtils, and we are not allowed
// to modify src/. So we replicate the identical logic here to stay consistent.
function findChromeExecutable() {
  const envPath = process.env.PUPPETEER_EXECUTABLE_PATH;
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }
  const candidates = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
  ];
  for (let i = 0; i < candidates.length; i++) {
    if (fs.existsSync(candidates[i])) {
      return candidates[i];
    }
  }
  return null;
}

// Launch headless Chrome using the system binary. Mirrors the launch pattern
// from convertUtils.js htmlToPdfBuffer (line ~322).
async function launchBrowser(opts) {
  opts = opts || {};
  const executablePath = findChromeExecutable();
  if (!executablePath) {
    throw new Error(
      "No Chrome/Chromium executable found. Install Chrome or set PUPPETEER_EXECUTABLE_PATH.",
    );
  }
  const browser = await puppeteer.launch({
    executablePath,
    headless: opts.headless !== false,
    args: opts.args || DEFAULT_LAUNCH_ARGS,
  });
  return browser;
}

// Pin the color scheme: without this, screenshots follow the machine's OS
// theme, so baselines captured on a dark-mode desktop never match CI. Call it
// on any page not made by newPage() (e.g. ctx.newPage() in an isolated context).
async function pinColorScheme(page, colorScheme) {
  await page.emulateMediaFeatures([
    { name: "prefers-color-scheme", value: colorScheme || "light" },
  ]);
}

// The dashboard opens its "Getting started" tour about a second after it is
// ready, for any user whose browser has not closed it before. Every test
// browser starts from a fresh profile, so the tour covered the dashboard in
// screenshots (and raced clicks). Record the tour as seen for the E2E user
// before any page script runs, the same way the dashboard records it when the
// tour is closed: the app-hax.gettingStarted preference in user-scaffold's long-term
// memory (localStorage "user-scaffold-ltMemory", profile v1). Existing data
// is kept. captureScreenshot (visual.cjs) still closes the tour, with a
// warning, if it opens anyway, so a change to that storage shows up instead
// of flaking. Same as haxcms-php test/e2e/helpers/browser.cjs.
const E2E_TOUR_USER = process.env.HAXCMS_E2E_USERNAME || "e2e-harness-user";
function seedGettingStartedSeen(userName) {
  try {
    const key = "user-scaffold-ltMemory";
    let memory = {};
    try {
      memory = JSON.parse(localStorage.getItem(key) || "{}") || {};
    } catch {
      memory = {};
    }
    let profile = memory.profile;
    if (!profile || typeof profile !== "object" || profile.v !== 1) {
      profile = {
        v: 1,
        preferences: {},
        session: {},
        sites: {},
        migrations: { readingProgress: new Date().toISOString() },
      };
    }
    profile.preferences = profile.preferences || {};
    // utils/lib/user-preferences.js: "app-hax.gettingStarted" maps a user
    // name to "done" or "skipped" (any other value fails its schema)
    const prefKey = "app-hax.gettingStarted";
    const seen = profile.preferences[prefKey] || {};
    if (!seen[userName]) {
      seen[userName] = "done";
    }
    profile.preferences[prefKey] = seen;
    memory.profile = profile;
    // the editor's getting started welcome opens on a timer on a first visit
    // and takes the keyboard; on a slow runner it opened mid-typing (seen as
    // focus in super-daemon). Mark it seen, as "Don't show this welcome
    // again" does; the welcome's own tests live in webcomponents
    // (haxtheweb/issues#3520)
    memory.hasSeenHaxWelcome = true;
    localStorage.setItem(key, JSON.stringify(memory));
  } catch {
    // storage unavailable (opaque origin): nothing to seed
  }
}

// Create a page with the fixed E2E viewport.
async function newPage(browser, opts) {
  opts = opts || {};
  const page = await browser.newPage();
  await page.setViewport(opts.viewport || DEFAULT_VIEWPORT);
  await pinColorScheme(page, opts.colorScheme);
  await page.evaluateOnNewDocument(seedGettingStartedSeen, E2E_TOUR_USER);
  // Capture console + pageerrors so test failures surface useful context.
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      console.warn(`[browser console.error] ${msg.text()}`);
    }
  });
  page.on("pageerror", (err) => {
    console.warn(
      `[browser pageerror] ${err && err.message ? err.message : err}`,
    );
  });
  return page;
}

// ResponseCollector: attaches to page.on('response') and records API responses
// matching the system/x API path prefixes. Provides lookup + await helpers.
function createResponseCollector(page, opts) {
  opts = opts || {};
  const matchPatterns = opts.patterns || ["/system/api/v1/", "/x/api/"];
  const responses = [];
  const pendingResolvers = [];

  async function recordResponse(response) {
    const url = response.url();
    let matched = false;
    for (let i = 0; i < matchPatterns.length; i++) {
      if (url.indexOf(matchPatterns[i]) !== -1) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return;
    }
    let bodyText = "";
    // true when the browser discarded the body before we could read it, which
    // happens when the response triggers a navigation/reload (e.g. logout)
    let bodyUnavailable = false;
    try {
      bodyText = await response.text();
    } catch {
      bodyText = "";
      bodyUnavailable = true;
    }
    const record = {
      url,
      status: response.status(),
      bodyText,
      bodyUnavailable,
      timestamp: Date.now(),
    };
    responses.push(record);
    // Resolve any awaiters waiting for a matching url substring.
    for (let i = pendingResolvers.length - 1; i >= 0; i--) {
      const entry = pendingResolvers[i];
      if (url.indexOf(entry.substring) !== -1) {
        pendingResolvers.splice(i, 1);
        entry.resolve(record);
      }
    }
  }

  page.on("response", recordResponse);

  function getResponsesFor(urlSubstring) {
    const filtered = [];
    for (let i = 0; i < responses.length; i++) {
      if (responses[i].url.indexOf(urlSubstring) !== -1) {
        filtered.push(responses[i]);
      }
    }
    return filtered;
  }

  function awaitCollectorFor(urlSubstring, timeoutMs) {
    const timeout = timeoutMs || 10000;
    // If we already have a match, resolve immediately.
    const existing = getResponsesFor(urlSubstring);
    if (existing.length > 0) {
      return Promise.resolve(existing[existing.length - 1]);
    }
    return new Promise((resolve, reject) => {
      const entry = { substring: urlSubstring, resolve };
      pendingResolvers.push(entry);
      setTimeout(() => {
        const idx = pendingResolvers.indexOf(entry);
        if (idx !== -1) {
          pendingResolvers.splice(idx, 1);
          reject(
            new Error(
              `ResponseCollector timed out after ${timeout}ms waiting for "${urlSubstring}"`,
            ),
          );
        }
      }, timeout);
    });
  }

  function detach() {
    page.off("response", recordResponse);
  }

  return {
    getResponsesFor,
    awaitCollectorFor,
    detach,
    getAll: () => responses.slice(),
  };
}

module.exports = {
  viewportFromEnv,
  findChromeExecutable,
  launchBrowser,
  newPage,
  createResponseCollector,
  pinColorScheme,
  DEFAULT_VIEWPORT,
};
