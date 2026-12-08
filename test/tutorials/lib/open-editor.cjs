"use strict";

// Get a fresh, isolated HAXcms to a site's page in the editor, before the
// recording starts: sign-in and site creation aren't what a clip teaches.
// Reuses the e2e harness (test/e2e/helpers) so clips and tests drive the
// same real system the same way.

const {
  setupE2ERuntime,
  teardownE2ERuntime,
  launchBrowser,
  newPage,
  createResponseCollector,
  selectors,
  FIXED_SITE_NAME,
  deepQuery,
  E2E_USER_NAME,
  E2E_USER_PASSWORD,
  waitFor,
  waitForDeep,
  typeIntoShadow,
  loginSetInput,
  loginClickButton,
  findCreateSiteResponse,
  patchHaxcmsRootForHarness,
  relocateCreatedSite,
  TEST_IDS,
  testId,
} = require("../../e2e/helpers");

const SITE = FIXED_SITE_NAME.toLowerCase();

async function openEditor({ width = 1280, height = 720 } = {}) {
  const runtime = await setupE2ERuntime();
  patchHaxcmsRootForHarness(runtime);
  const browser = await launchBrowser();
  const page = await newPage(browser);
  await page.setViewport({ width, height });
  const collector = createResponseCollector(page);
  const close = async () => {
    try {
      collector.detach();
    } catch {
      /* ignore */
    }
    try {
      await browser.close();
    } catch {
      /* ignore */
    }
    try {
      await teardownE2ERuntime(runtime);
    } catch {
      /* ignore */
    }
  };
  try {
    await page.goto(runtime.baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("simple-modal", { timeout: 25000 });
    await loginSetInput(page, "username", E2E_USER_NAME);
    await loginClickButton(page, "Next");
    await loginSetInput(page, "password", E2E_USER_PASSWORD);
    await loginClickButton(page, "Login");
    const login = await collector.awaitCollectorFor("session/login", 20000);
    if (!login || login.status !== 200) {
      throw new Error("sign-in failed");
    }

    const ucf = await waitForDeep(
      page,
      selectors.dashboard.useCaseFilterChain,
      30000,
    );
    await ucf.evaluate((el) => el.continueAction(-1));
    await waitForDeep(page, selectors.create.siteNameInputChain, 15000);
    await typeIntoShadow(
      page,
      selectors.create.siteNameInputChain,
      FIXED_SITE_NAME,
    );
    const create = await deepQuery(
      page,
      selectors.create.createSiteButtonChain,
    );
    await create.evaluate((b) => b.click());
    const made = await findCreateSiteResponse(collector, SITE, 60000);
    if (!made || made.status !== 200) {
      throw new Error("site creation failed");
    }
    relocateCreatedSite(runtime, FIXED_SITE_NAME);

    await page.goto(runtime.baseUrl + "/_sites/" + SITE + "/", {
      waitUntil: "networkidle2",
      timeout: 60000,
    });
    await page.waitForSelector("haxcms-site-editor-ui", { timeout: 30000 });
    const ready = await waitFor(
      () =>
        page.evaluate((sel) => {
          const ui = document.querySelector("haxcms-site-editor-ui");
          const b = ui && ui.shadowRoot && ui.shadowRoot.querySelector(sel);
          return !!(b && !b.hasAttribute("disabled"));
        }, testId(TEST_IDS.editorEditSave)),
      30000,
    );
    if (!ready) {
      throw new Error("the editor's Edit button never became ready");
    }
    return { runtime, browser, page, collector, close };
  } catch (e) {
    await close();
    throw e;
  }
}

module.exports = { openEditor, SITE };
