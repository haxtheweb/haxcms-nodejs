const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  setupE2ERuntime,
  teardownE2ERuntime,
  E2E_USER_NAME,
  E2E_USER_PASSWORD,
} = require("./helpers/harness.cjs");
const { launchBrowser } = require("./helpers/browser.cjs");

test(
  "real browser sites execute only their owner's saved JavaScript and CSS",
  { timeout: 90000 },
  async (t) => {
    let runtime, browser;
    t.after(async () => {
      if (browser) await browser.close();
      await teardownE2ERuntime(runtime);
    });
    runtime = await setupE2ERuntime();
    const { HAXCMS } = require("../../src/lib/HAXCMS.js");
    HAXCMS.superUser = {
      name: "browser-second-account",
      password: HAXCMS.hashPassword("browser-second-password"),
    };
    async function api(url, method, headers, body) {
      const response = await fetch(runtime.baseUrl + "/system/api/v1/" + url, {
        method,
        headers: { ...headers, "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      return result;
    }
    async function login(username, password) {
      const result = await api(
        "session/login",
        "POST",
        {},
        { username, password },
      );
      return {
        Authorization: "Bearer " + result.jwt,
        "X-HAXCMS-User-Token": result.userToken,
      };
    }
    const first = await login(E2E_USER_NAME, E2E_USER_PASSWORD);
    const second = await login(
      "browser-second-account",
      "browser-second-password",
    );
    async function create(headers, name) {
      await api("sites", "POST", headers, {
        site: { name },
        theme: "clean-one",
      });
    }
    await create(first, "first-existing-site");
    await create(second, "second-existing-site");
    for (const [headers, password, marker] of [
      [first, E2E_USER_PASSWORD, "one"],
      [second, "browser-second-password", "two"],
    ]) {
      const confirmed = await api("session/reauthenticate", "POST", headers, {
        password,
      });
      const authorization = {
        ...headers,
        "X-HAXCMS-Reauthentication": confirmed.data.nonce,
      };
      await api("configuration/custom-code", "PATCH", authorization, {
        language: "javascript",
        code: `const badge = document.createElement('div'); badge.id = 'code-owner-badge'; badge.textContent = '${marker}'; document.body.appendChild(badge);`,
      });
      await api("configuration/custom-code", "PATCH", authorization, {
        language: "css",
        code: `html { --user-code-owner: ${marker}; outline: 6px solid magenta; outline-offset: -6px; } p { outline: 3px solid magenta; }`,
      });
    }
    await create(first, "first-new-site");
    browser = await launchBrowser();
    const page = await browser.newPage();
    for (const [name, marker] of [
      ["first-existing-site", "one"],
      ["second-existing-site", "two"],
      ["first-new-site", "one"],
    ]) {
      await page.goto(runtime.baseUrl + "/_sites/" + name + "/", {
        waitUntil: "domcontentloaded",
      });
      await page.waitForSelector("#code-owner-badge", { visible: true });
      await page.waitForFunction(
        () => {
          const builder = document.querySelector("haxcms-site-builder");
          return builder && builder.themeLoaded;
        },
        { timeout: 30000 },
      );
      const outline = await page.evaluate(() => {
        const style = getComputedStyle(document.documentElement);
        return {
          width: style.outlineWidth,
          color: style.outlineColor,
          offset: style.outlineOffset,
          stylesheetPresent: Array.from(
            document.querySelectorAll('link[rel="stylesheet"]'),
          ).some((link) => link.href.includes("/system/custom-code/accounts/")),
        };
      });
      assert.deepEqual(outline, {
        width: "6px",
        color: "rgb(255, 0, 255)",
        offset: "-6px",
        stylesheetPresent: true,
      });
      assert.deepEqual(
        await page.evaluate(() => ({
          text: document.querySelector("#code-owner-badge").textContent,
          count: document.querySelectorAll("#code-owner-badge").length,
          css: getComputedStyle(document.documentElement)
            .getPropertyValue("--user-code-owner")
            .trim(),
        })),
        { text: marker, count: 1, css: marker },
      );
    }
    // Even an authenticated second-account request for the first site uses
    // the site's owner rather than the requesting principal.
    await page.setExtraHTTPHeaders(second);
    await page.goto(runtime.baseUrl + "/_sites/first-existing-site/", {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector("#code-owner-badge", { visible: true });
    assert.equal(
      await page.$eval("#code-owner-badge", (node) => node.textContent),
      "one",
    );
  },
);
