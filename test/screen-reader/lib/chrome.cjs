"use strict";

// Chrome on that desktop. The tasks never look in here: they go by speech.
// It answers one question afterwards: did HAX not say it, or did the screen
// reader not pass it on? For that it notes where focus is and what every live
// region was changed to.

const fs = require("fs-extra");
const { spawn } = require("child_process");
const path = require("path");
const puppeteer = require("puppeteer-core");
const { findChromeExecutable } = require("../../e2e/helpers/browser.cjs");

// Runs in the page. Live regions sit in shadow roots, which one
// MutationObserver can't see across, so this looks again every 150ms.
function watchLiveRegions() {
  if (globalThis.__srWatching) return;
  globalThis.__srWatching = true;
  // kept here too: a page Chrome prerendered can come without the binding
  const kept = (globalThis.__srKept = []);
  let count = 0;
  const note = (text) => {
    const entry = { id: `${performance.timeOrigin}:${count++}`, text };
    kept.push(entry);
    if (typeof globalThis.__srLive === "function") globalThis.__srLive(entry);
  };
  const last = new WeakMap();
  let firstLook = true;
  const textOf = (el) => {
    let text = "";
    const walk = (node) => {
      if (node.nodeType === 3) text += ` ${node.data}`;
      if (["STYLE", "SCRIPT"].includes(node.nodeName)) return;
      if (node.shadowRoot) walk(node.shadowRoot);
      for (const child of node.childNodes) walk(child);
    };
    walk(el);
    return text.replace(/\s+/g, " ").trim().slice(0, 200);
  };
  const look = (root) => {
    for (const el of root.querySelectorAll("*")) {
      const role = el.getAttribute("role");
      const live =
        el.getAttribute("aria-live") ||
        (["status", "alert", "log"].includes(role) ? role : "");
      if (live && live !== "off") {
        const text = textOf(el);
        // one that arrives with its words already in it counts too
        if ((last.has(el) || !firstLook) && last.get(el) !== text && text) {
          note(`${el.localName} (${live}): ${text}`);
        }
        last.set(el, text);
      }
      if (el.shadowRoot) look(el.shadowRoot);
    }
  };
  setInterval(() => {
    look(document);
    firstLook = false;
  }, 150);
}

function focusedPath() {
  const steps = [];
  let el = document.activeElement;
  while (el) {
    const name = el.getAttribute("aria-label") || el.label || "";
    steps.push(
      `${el.localName}${el.id ? `#${el.id}` : ""}${name ? `[${name}]` : ""}`,
    );
    el = el.shadowRoot && el.shadowRoot.activeElement;
  }
  return steps.join(" > ");
}

// Puppeteer, from version 25, starts Chrome on Windows as a hidden window. Keys
// and focus still work, but NVDA leaves out what a window that isn't showing
// announces: every live region goes silent. So start it here, and connect.
async function launchShowing({ executablePath, args, env, userDataDir }) {
  const child = spawn(executablePath, args, { env, stdio: "ignore" });
  const portFile = path.join(userDataDir, "DevToolsActivePort");
  const until = Date.now() + 30000;
  for (;;) {
    const [port, address] = await fs
      .readFile(portFile, "utf8")
      .then((text) => text.trim().split(/\r?\n/))
      .catch(() => []);
    if (address) {
      return puppeteer.connect({
        browserWSEndpoint: `ws://127.0.0.1:${port}${address}`,
        defaultViewport: null,
      });
    }
    if (Date.now() > until || child.exitCode !== null) {
      child.kill();
      throw new Error("Chrome did not start");
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function startChrome({ dir, desktop }) {
  const windows = process.platform === "win32";
  const executablePath = findChromeExecutable();
  if (!executablePath) {
    throw new Error(
      "No Chrome found. Install it or set PUPPETEER_EXECUTABLE_PATH.",
    );
  }
  const userDataDir = path.join(dir, "chrome");
  // the save password bubble takes focus and gets read out
  await fs.outputJson(path.join(userDataDir, "Default", "Preferences"), {
    credentials_enable_service: false,
    profile: { password_manager_enabled: false },
  });
  const live = [];
  const args = [
    "--no-sandbox",
    "--test-type", // no banner about --no-sandbox, which would be read out
    "--no-first-run",
    "--no-default-browser-check",
    "--password-store=basic",
    "--disable-features=Translate",
    "--force-renderer-accessibility",
    windows ? "--remote-debugging-port=0" : "--remote-debugging-pipe",
    `--user-data-dir=${userDataDir}`,
    "--window-position=0,0",
    `--window-size=${desktop.width},${desktop.height}`,
    // a real page, so the keyboard starts in the page: about:blank puts it
    // in the address bar
    "data:text/html,<title>Starting</title>",
  ];
  const browser = windows
    ? await launchShowing({
        executablePath,
        args,
        env: desktop.env,
        userDataDir,
      })
    : await puppeteer.launch({
        executablePath,
        headless: false,
        defaultViewport: null,
        pipe: true,
        env: desktop.env,
        userDataDir,
        // Puppeteer's own flags turn on a banner and turn off parts of Chrome
        ignoreDefaultArgs: true,
        args,
      });
  const [page] = await browser.pages();
  const noted = new Set();
  const take = ({ id, text }) => {
    if (noted.has(id)) return;
    noted.add(id);
    live.push(text);
  };
  await page.exposeFunction("__srLive", take);
  await page.evaluateOnNewDocument(watchLiveRegions);

  return {
    // live region changes since the last call
    async takeLive() {
      const kept = await page
        .evaluate(() => (globalThis.__srKept || []).splice(0))
        .catch(() => []); // the page is loading
      kept.forEach(take);
      return live.splice(0);
    },
    focus: () => page.evaluate(focusedPath).catch(() => "(page is loading)"),
    async open(url) {
      await page.bringToFront();
      await page.goto(url, { waitUntil: "domcontentloaded" });
    },
    // for a page that came without it
    watch: () => page.evaluate(watchLiveRegions).catch(() => {}),
    // put words in the plainest live region there is
    announce: (text) =>
      page.evaluate((words) => {
        let region = document.querySelector("[aria-live]");
        if (!region) {
          region = document.createElement("p");
          region.setAttribute("aria-live", "polite");
          document.body.append(region);
        }
        setTimeout(() => {
          region.textContent = words;
        }, 500);
      }, text),
    // open a page as someone who isn't signed in
    async visit(url) {
      const client = await page.createCDPSession();
      await client.send("Network.clearBrowserCookies");
      await client.send("Storage.clearDataForOrigin", {
        origin: new URL(url).origin,
        storageTypes: "all",
      });
      await client.detach();
      await page.goto(url, { waitUntil: "domcontentloaded" });
    },
    // answer requests to addresses matching `pattern` with a server error,
    // until called with nothing
    async refuse(pattern) {
      page.removeAllListeners("request");
      await page.setRequestInterception(!!pattern);
      if (!pattern) return;
      page.on("request", (request) =>
        pattern.test(request.url())
          ? request.respond({ status: 500, body: "" })
          : request.continue(),
      );
    },
    // reload as after a crash: work that wasn't saved doesn't stop it
    async reload() {
      const leave = (dialog) => dialog.accept();
      page.on("dialog", leave);
      await page.reload({ waitUntil: "domcontentloaded" });
      page.off("dialog", leave);
      // the shortcuts are there once the page has started up
      await page
        .waitForNetworkIdle({ idleTime: 1500, timeout: 20000 })
        .catch(() => {});
      // on Windows closing that dialog can put another window in front
      await page.bringToFront();
    },
    screenshot: (file) => page.screenshot({ path: file }).catch(() => {}),
    stop: () => browser.close().catch(() => {}),
  };
}

module.exports = { startChrome };
