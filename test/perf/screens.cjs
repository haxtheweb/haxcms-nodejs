"use strict";

// What the editor leaves behind: turn edit mode on and off on one page, then
// open and close each settings screen, over and over. Everything a screen
// builds should be free once it is closed, so the nodes kept per open are the
// regression signal: near 0 is healthy, a screen that leaks keeps its whole
// panel every time.
//
//   <screen>NodesPerOpen      DOM nodes still held per open and close
//   <screen>ListenersPerOpen  event listeners still held per open and close
//   screenFailures            screens that did not open or close (must be 0)
//
// The navigation scenarios (memory.cjs) don't see this: they never open a
// settings screen, and they enter edit mode on every fifth page.
//
// Constraints honored: CommonJS (.cjs), NO optional chaining.

const { siteBaseUrl } = require("./fixture.cjs");
const { perVisit } = require("./budgets.cjs");
const { loginInPage } = require("./memory.cjs");

const OPEN_TIMEOUT_MS = 60000;

// the settings route, and the element that is on screen once it is open
const SCREENS = [
  { name: "blocks", route: "blocks", tag: "haxcms-allowed-blocks-ui" },
  { name: "features", route: "features", tag: "haxcms-site-platform-ui" },
  { name: "editor", route: "editor", tag: "haxcms-editor-settings-dialog-ui" },
  { name: "structure", route: "structure", tag: "outline-designer" },
];

// Installs globalThis.__perfAll(test): every element in the page that passes,
// inside shadow roots too.
const INSTALL_WALK = function () {
  globalThis.__perfAll = function (test) {
    const found = [];
    const walk = function (root) {
      root.querySelectorAll("*").forEach(function (el) {
        if (test(el)) {
          found.push(el);
        }
        if (el.shadowRoot) {
          walk(el.shadowRoot);
        }
      });
    };
    walk(document);
    return found;
  };
  globalThis.__perfShown = function (tag) {
    return (
      globalThis.__perfAll(function (el) {
        return el.localName === tag && el.getBoundingClientRect().height > 0;
      }).length > 0
    );
  };
};

function wait(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

function settled(promise) {
  return promise.then(
    function () {
      return true;
    },
    function () {
      return false;
    },
  );
}

async function sample(page, cdp) {
  await cdp.send("HeapProfiler.collectGarbage");
  await cdp.send("HeapProfiler.collectGarbage");
  const metrics = await page.metrics();
  return { nodes: metrics.Nodes, listeners: metrics.JSEventListeners };
}

async function openAndClose(page, screen) {
  await page.evaluate(function (route) {
    document
      .querySelector("haxcms-site-editor-ui")
      .setAdminPath(route, "push", false);
  }, screen.route);
  const opened = await settled(
    page.waitForFunction(
      function (tag) {
        return globalThis.__perfShown(tag);
      },
      { timeout: OPEN_TIMEOUT_MS, polling: 100 },
      screen.tag,
    ),
  );
  if (!opened) {
    return false;
  }
  // what the screen loads after it is up, as a person would wait for
  await wait(800);
  // the screen's own Close button, inside the window it opened in
  await page.evaluate(function () {
    const inWindow = function (el) {
      let at = el;
      while (at) {
        if (/^(simple-modal|haxcms-site-admin|dialog)$/.test(at.localName)) {
          return true;
        }
        at = at.parentNode || at.host;
      }
      return false;
    };
    const close = globalThis.__perfAll(function (el) {
      const name = (
        el.getAttribute("aria-label") ||
        el.textContent ||
        ""
      ).trim();
      return (
        el.localName === "button" &&
        /^close/i.test(name) &&
        el.getBoundingClientRect().height > 0 &&
        inWindow(el)
      );
    })[0];
    if (close) {
      close.click();
    }
  });
  const closed = await settled(
    page.waitForFunction(
      function (tag) {
        return !globalThis.__perfShown(tag);
      },
      { timeout: 10000, polling: 100 },
      screen.tag,
    ),
  );
  await wait(400);
  return closed;
}

async function setEditMode(page, on) {
  await page.evaluate(function (value) {
    globalThis.HAXCMS.instance.store.editMode = value;
  }, on);
  await wait(on ? 900 : 500);
}

async function toggleEdit(page) {
  await setEditMode(page, true);
  await setEditMode(page, false);
  return true;
}

function round(value) {
  return Math.round(value * 10) / 10;
}

/**
 * @param {object} browser puppeteer browser
 * @param {object} opts { baseUrl, sitesDir, site, items, credentials, opens }
 */
async function runScreensScenario(browser, opts) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  try {
    await page.setViewport({ width: 1280, height: 900 });
    await page.evaluateOnNewDocument(INSTALL_WALK);
    const cdp = await page.createCDPSession();
    await cdp.send("HeapProfiler.enable");
    const url =
      siteBaseUrl(opts.baseUrl, opts.sitesDir, opts.site) + opts.items[0].slug;
    await page.goto(url, { waitUntil: "networkidle0", timeout: 180000 });
    const status = await loginInPage(page, opts.credentials, opts.site);
    if (status !== 200) {
      throw new Error("perf screens login failed: " + status);
    }
    await page.goto(url, { waitUntil: "networkidle0", timeout: 180000 });
    await page.waitForFunction(
      function () {
        const ui = document.querySelector("haxcms-site-editor-ui");
        return (
          globalThis.HAXCMS.instance.store.isLoggedIn === true &&
          !!ui &&
          typeof ui.setAdminPath === "function"
        );
      },
      { timeout: 60000 },
    );
    await wait(1500);
    const results = { opens: opts.opens };
    let failures = 0;
    const measure = async function (name, cycle) {
      // the first two load code and fill caches that are kept on purpose
      await cycle();
      await cycle();
      await wait(1000);
      const start = await sample(page, cdp);
      let ok = true;
      for (let i = 0; i < opts.opens && ok; i++) {
        ok = await cycle();
      }
      await wait(1000);
      const end = await sample(page, cdp);
      if (!ok) {
        failures++;
        return;
      }
      results[name + "NodesPerOpen"] = round(
        perVisit(start.nodes, end.nodes, opts.opens),
      );
      results[name + "ListenersPerOpen"] = round(
        perVisit(start.listeners, end.listeners, opts.opens),
      );
    };
    await measure("editMode", function () {
      return toggleEdit(page);
    });
    for (let i = 0; i < SCREENS.length; i++) {
      await measure(SCREENS[i].name, function () {
        return openAndClose(page, SCREENS[i]);
      });
    }
    results.screenFailures = failures;
    return results;
  } finally {
    await context.close();
  }
}

module.exports = { runScreensScenario, SCREENS };
