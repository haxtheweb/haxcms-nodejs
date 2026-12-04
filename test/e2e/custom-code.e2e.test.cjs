const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("fs-extra");
const crypto = require("node:crypto");
const {
  setupE2ERuntime,
  teardownE2ERuntime,
  E2E_USER_PASSWORD,
  E2E_USER_NAME,
} = require("./helpers/harness.cjs");
const { launchBrowser } = require("./helpers/browser.cjs");
const chokidar = require("chokidar");
const { loginViaUIStepwise } = require("./helpers/flows.cjs");

async function waitForScopeDialog(page, dashboard) {
  return page.waitForFunction(
    (dashboard) => {
      const code = dashboard
        ? document
            .querySelector("app-hax")
            .__systemSettingsDialog?.shadowRoot.querySelector("custom-code")
        : document.querySelector("#real-custom-code-test");
      const dialog = code?.shadowRoot?.querySelector(".target-dialog");
      return dialog?.open && dialog;
    },
    {},
    dashboard,
  );
}

async function chooseCodeScope(page, { dashboard = false, siteKey } = {}) {
  const dialog = await waitForScopeDialog(page, dashboard);
  assert.ok(dialog.asElement());
  assert.equal(
    await dialog.evaluate(
      (el) => el.querySelector(".target-continue").disabled,
    ),
    true,
  );
  await page.waitForFunction(
    (el) => {
      const root = el.getRootNode();
      return (
        el.open &&
        !root.host.workspace &&
        root.querySelector('code-workspace[inert][data-target="user"]')
          ?._sourceLoaded
      );
    },
    {},
    dialog,
  );
  const scope = await dialog.evaluateHandle((el) =>
    el.querySelector(".scope-picker").shadowRoot.querySelector("input"),
  );
  await scope.asElement().click();
  await page.keyboard.press("Home");
  if (siteKey) await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  if (siteKey) {
    await page.waitForFunction(
      (el, key) =>
        el
          .querySelector(".site-picker")
          ?.options.some((site) => site.value === key),
      {},
      dialog,
      siteKey,
    );
    assert.equal(
      await dialog.evaluate((el) => el.querySelector(".site-picker").value),
      "",
    );
    await dialog.evaluate((el, key) => {
      const picker = el.querySelector(".site-picker");
      picker._select(picker.options.find((site) => site.value === key));
    }, siteKey);
  }
  await page.waitForFunction(
    (el) => !el.querySelector(".target-continue").disabled,
    {},
    dialog,
  );
  const next = await dialog.evaluateHandle((el) =>
    el.querySelector(".target-continue"),
  );
  await next.asElement().click();
}

test(
  "linked custom-code UI confirms the real HAX password and persists an account-wide save",
  { timeout: 120000 },
  async (t) => {
    const previous = {
      NODE_ENV: process.env.NODE_ENV,
      HAXCMS_WEBCOMPONENTS_ROOT: process.env.HAXCMS_WEBCOMPONENTS_ROOT,
    };
    const frontend = path.resolve(__dirname, "../../../webcomponents");
    if (
      !(await fs.pathExists(
        path.join(frontend, "elements/custom-code/custom-code.js"),
      ))
    ) {
      t.skip("Requires the linked webcomponents custom-code package");
      return;
    }
    process.env.NODE_ENV = "development";
    process.env.HAXCMS_WEBCOMPONENTS_ROOT = frontend;
    let runtime, browser;
    const watchers = new Set();
    const add = chokidar.FSWatcher.prototype.add;
    // Keep the real linked-assets watcher and its options intact, but retain
    // its handle so this development-mode test can close it during teardown.
    t.mock.method(chokidar.FSWatcher.prototype, "add", function (...args) {
      watchers.add(this);
      return add.apply(this, args);
    });
    t.after(async () => {
      if (browser) await browser.close();
      await Promise.all(Array.from(watchers, (watcher) => watcher.close()));
      await teardownE2ERuntime(runtime);
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    runtime = await setupE2ERuntime();
    browser = await launchBrowser();
    const page = await browser.newPage();
    // Linked module/editor startup competes with the full suite's browsers.
    // Keep bounded condition waits, allowing cold starts under that load.
    page.setDefaultTimeout(60000);
    const browserErrors = [];
    page.on("pageerror", (error) => browserErrors.push(error.stack));

    t.after(() => {
      if (browserErrors.length) t.diagnostic(browserErrors.join("\n"));
    });
    await page.goto(runtime.baseUrl, { waitUntil: "domcontentloaded" });
    await page.evaluate(
      async ({ jwt, userToken }) => {
        await import(
          "/build/es6/node_modules/@haxtheweb/custom-code/custom-code.js"
        );
        const { CustomCodeAPI } = await import(
          "/build/es6/node_modules/@haxtheweb/custom-code/lib/custom-code-api.js"
        );
        // Discover exactly the same operation IDs the settings shell uses.
        const spec = await (await fetch("/system/api/v1/openapi.json")).json();
        const endpoints = {};
        for (const [url, operations] of Object.entries(spec.paths)) {
          for (const operation of Object.values(operations))
            endpoints[operation.operationId] = url;
        }
        const element = document.createElement("custom-code");
        element.id = "real-custom-code-test";
        element.api = new CustomCodeAPI({
          endpoint: (operation) => endpoints[operation],
          credentials: () => ({ jwt, userToken }),
        });
        document.body.replaceChildren(element);
      },
      { jwt: runtime.jwt, userToken: runtime.userToken },
    );
    await chooseCodeScope(page);
    await page.waitForFunction(() => {
      const element = document.querySelector("#real-custom-code-test");
      return element && element.workspace && element.workspace._sourceLoaded;
    });
    const source = "\nbody { --hax-account-test: 123; }\n";
    await page.evaluate(async () => {
      const element = document.querySelector("#real-custom-code-test");
      element.workspace._setLanguage("css");
      await element.updateComplete;
    });
    await page.waitForFunction(
      () =>
        document
          .querySelector("#real-custom-code-test")
          .workspace.querySelector('code-editor[language="css"]').ready,
      { timeout: 15000 },
    );
    const iframeHandle = await page.evaluateHandle(() =>
      document
        .querySelector("#real-custom-code-test")
        .workspace.querySelector('code-editor[language="css"]')
        .shadowRoot.querySelector("#codeeditor")
        .shadowRoot.querySelector("iframe"),
    );
    const editorFrame = await iframeHandle.asElement().contentFrame();
    await editorFrame.waitForSelector(".monaco-editor textarea");
    await editorFrame.click(".monaco-editor .view-lines");
    await page.keyboard.type(source);
    await page.waitForFunction(
      (expected) =>
        document.querySelector("#real-custom-code-test").workspace._readDrafts()
          .css === expected,
      {},
      source,
    );
    await page.evaluate(() =>
      document
        .querySelector("#real-custom-code-test")
        .shadowRoot.querySelector(".save-button")
        .click(),
    );
    await page.waitForFunction(() => {
      const prompt = document
        .querySelector("#real-custom-code-test")
        .shadowRoot.querySelector("authentication-prompt");
      return (
        prompt.shadowRoot.querySelector("dialog") &&
        prompt.shadowRoot.querySelector("dialog").open
      );
    });
    await page.evaluate((password) => {
      const prompt = document
        .querySelector("#real-custom-code-test")
        .shadowRoot.querySelector("authentication-prompt");
      const input = prompt.shadowRoot.querySelector("#password");
      input.value = password;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, E2E_USER_PASSWORD);
    await page.waitForFunction(
      () =>
        !document
          .querySelector("#real-custom-code-test")
          .shadowRoot.querySelector("authentication-prompt")
          .shadowRoot.querySelector(".continue-button").disabled,
    );
    await page.evaluate(() =>
      document
        .querySelector("#real-custom-code-test")
        .shadowRoot.querySelector("authentication-prompt")
        .shadowRoot.querySelector(".continue-button")
        .click(),
    );
    await page.waitForFunction(() => {
      const element = document.querySelector("#real-custom-code-test");
      return !element.saving && element.message.includes("CSS saved");
    });
    const stored = await fs.readJson(
      path.join(
        runtime.runtimeConfigRoot,
        "settings/custom-code/accounts",
        crypto.createHash("sha256").update(E2E_USER_NAME).digest("hex"),
        "code.json",
      ),
    );
    assert.equal(stored.languages.css.code, source);
    assert.equal(stored.languages.css.revisions.length, 2);
    const asset = await fetch(
      runtime.baseUrl +
        "/system/custom-code/accounts/" +
        crypto.createHash("sha256").update(E2E_USER_NAME).digest("hex") +
        "/global.css",
    );
    assert.equal(await asset.text(), source);
    // Exercise the actual scope selector, replacement warning and copy option
    // with real HAX sites, credentials, source/history endpoints and page delivery.
    const headers = {
      Authorization: `Bearer ${runtime.jwt}`,
      "X-HAXCMS-User-Token": runtime.userToken,
      "Content-Type": "application/json",
    };
    for (const name of ["scope-one", "scope-two"]) {
      const response = await fetch(runtime.baseUrl + "/system/api/v1/sites", {
        method: "POST",
        headers,
        body: JSON.stringify({ site: { name }, theme: "clean-one" }),
      });
      assert.equal(response.status, 200, await response.text());
    }
    await page.evaluate(async () => {
      const el = document.querySelector("#real-custom-code-test");
      el.shadowRoot.querySelector(".scope-picker")._select({ value: "site" });
    });
    await page.waitForFunction(() => {
      const el = document.querySelector("#real-custom-code-test");
      const picker = el.shadowRoot.querySelector(".target-dialog .site-picker");
      return picker && !picker.disabled && picker.options.length === 2;
    });
    assert.equal(
      await page.evaluate(
        () => !!document.querySelector("haxcms-admin-confirm"),
      ),
      false,
    );
    await page.evaluate(async () => {
      const el = document.querySelector("#real-custom-code-test");
      const dialog = el.shadowRoot.querySelector(".target-dialog");
      const picker = dialog.querySelector(".site-picker");
      const site = el._sites.find((site) => site.name === "scope-one");
      picker._select(
        picker.options.find((option) => option.value === site.key),
      );
      await el.updateComplete;
      dialog.querySelector(".target-continue").click();
    });
    await page.waitForFunction(() => {
      const el = document.querySelector("#real-custom-code-test");
      return el._target !== "user" && el.workspace?._sourceLoaded;
    });
    await page.waitForFunction(() =>
      document
        .querySelector("#real-custom-code-test")
        .workspace.shadowRoot.querySelector(".saved-preview-frame"),
    );
    const savedFrame = await page.waitForFrame((frame) =>
      new URL(frame.url(), runtime.baseUrl).pathname.endsWith(
        "/system/custom-code/preview/scope-one",
      ),
    );
    const savedHome = await page.waitForFrame(
      (frame) =>
        frame.parentFrame() === savedFrame &&
        new URL(frame.url(), runtime.baseUrl).pathname.endsWith(
          "/_sites/scope-one/",
        ),
    );
    assert.notEqual(
      new URL(savedHome.url()).origin,
      new URL(runtime.baseUrl).origin,
    );
    const siteManifest = await fetch(
      runtime.baseUrl + "/_sites/scope-one/site.json",
    ).then((response) => response.json());
    const homepageParagraph = `${siteManifest.metadata.theme.element}.haxcms-theme-element p`;
    await savedHome.waitForSelector(homepageParagraph);
    assert.equal(
      await savedHome.evaluate(() => globalThis.name),
      "haxcms-preview-frame",
    );
    assert.equal(
      await savedHome.evaluate(() => {
        try {
          return !!parent.document;
        } catch {
          return false;
        }
      }),
      false,
    );
    await page.evaluate(() =>
      document
        .querySelector("#real-custom-code-test")
        .workspace._setLanguage("css"),
    );
    const copyAccount = await page.waitForFunction(() => {
      const button = document
        .querySelector("#real-custom-code-test")
        .workspace.querySelector(".scope-options button");
      return button && !button.disabled && button;
    });
    await copyAccount.asElement().click();
    const copyPrompt = await page.waitForFunction(() => {
      const prompt = document.querySelector("haxcms-admin-confirm");
      return prompt?.shadowRoot.querySelector("dialog").open && prompt;
    });
    assert.equal(
      await copyPrompt.evaluate(
        (prompt) => prompt.shadowRoot.querySelector("#title").textContent,
      ),
      "Replace the CSS draft?",
    );
    const copyWarningWidth = await copyPrompt.evaluate((prompt) => {
      const dialog = prompt.shadowRoot.querySelector("dialog.leave");
      return dialog?.getBoundingClientRect().width;
    });
    assert.ok(copyWarningWidth > 0);
    const confirmCopy = await copyPrompt.evaluateHandle((prompt) =>
      prompt.shadowRoot.querySelector(".ok"),
    );
    await confirmCopy.asElement().click();
    await page.waitForFunction(
      (expected) =>
        document.querySelector("#real-custom-code-test").workspace._readDrafts()
          .css === expected,
      {},
      source,
    );
    const replacement = "body { --site-replacement: 987; }";
    await page.evaluate(async (code) => {
      const el = document.querySelector("#real-custom-code-test");
      await el.workspace._replaceDraft("css", code);
    }, replacement);
    await savedHome.waitForFunction(() => {
      const style = getComputedStyle(document.body);
      return (
        style.getPropertyValue("--site-replacement").trim() === "987" &&
        !style.getPropertyValue("--hax-account-test").trim()
      );
    });
    const liveHome = await fetch(runtime.baseUrl + "/_sites/scope-one/");
    const liveMarkup = await liveHome.text();
    assert.ok(liveMarkup.includes("/global.css"));
    assert.ok(!liveMarkup.includes("haxcms-draft-css-ready"));
    assert.ok(!liveMarkup.includes("--site-replacement"));
    const siteCSS = await page.waitForFunction(() => {
      const editor = document
        .querySelector("#real-custom-code-test")
        .workspace.querySelector('code-editor[language="css"]');
      return editor.ready && editor;
    });
    const siteEditorIframe = await siteCSS.evaluateHandle((editor) =>
      editor.shadowRoot
        .querySelector("#codeeditor")
        .shadowRoot.querySelector("iframe"),
    );
    const siteEditor = await siteEditorIframe.asElement().contentFrame();
    await siteEditor.click(".monaco-editor .view-lines");
    const selectAll = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.down(selectAll);
    await page.keyboard.press("a");
    await page.keyboard.up(selectAll);
    await page.keyboard.type(
      `${homepageParagraph} { --site-replacement: 654; }`,
    );
    // CSS updates reuse the loaded theme and homepage frame.
    await savedHome.waitForFunction(
      (selector) =>
        getComputedStyle(document.querySelector(selector))
          .getPropertyValue("--site-replacement")
          .trim() === "654",
      {},
      homepageParagraph,
    );
    assert.equal(
      await siteCSS.evaluate((editor) => {
        const hint = editor.shadowRoot.querySelector("#tabhint");
        return getComputedStyle(hint).position;
      }),
      "absolute",
    );
    await page.evaluate(() =>
      document
        .querySelector("#real-custom-code-test")
        .workspace.discardDraft("css"),
    );
    await savedHome.waitForFunction(() => {
      const style = getComputedStyle(document.body);
      return (
        !style.getPropertyValue("--site-replacement").trim() &&
        style.getPropertyValue("--hax-account-test").trim() === "123"
      );
    });
    await page.evaluate(async (code) => {
      const el = document.querySelector("#real-custom-code-test");
      await el.workspace._replaceDraft("css", code);
      el.save("css");
    }, replacement);
    const saveWarning = await page.waitForFunction(() => {
      const dialog = document
        .querySelector("haxcms-admin-confirm")
        ?.shadowRoot.querySelector("dialog");
      return dialog?.open && dialog;
    });
    assert.equal(
      await saveWarning.evaluate(
        (dialog) => dialog.getBoundingClientRect().width,
      ),
      copyWarningWidth,
    );
    assert.deepEqual(
      await saveWarning.evaluate((dialog) => [
        dialog.querySelector("h3").textContent.trim(),
        dialog.querySelector("#message").textContent.trim(),
        ...Array.from(dialog.querySelectorAll("button"), (button) =>
          button.textContent.trim(),
        ),
      ]),
      [
        "Save changes to JS/CSS?",
        "Saving replaces the account-wide code for this site.",
        "Cancel",
        "Save",
      ],
    );
    const saveReplacement = await saveWarning.evaluateHandle((dialog) =>
      dialog.querySelector(".ok"),
    );
    await saveReplacement.asElement().click();
    await page.waitForFunction(() => {
      const el = document.querySelector("#real-custom-code-test");
      return !el.saving && el.workspace.sourceData.overrides.css;
    });
    const refreshedHome = await page.waitForFrame(
      (frame) =>
        frame !== savedHome &&
        frame.parentFrame()?.url() === savedFrame.url() &&
        new URL(frame.url(), runtime.baseUrl).pathname.endsWith(
          "/_sites/scope-one/",
        ),
    );
    await refreshedHome.waitForFunction(
      () =>
        getComputedStyle(document.body)
          .getPropertyValue("--site-replacement")
          .trim() === "987",
    );
    const siteInfo = await page.evaluate(async () => {
      const el = document.querySelector("#real-custom-code-test");
      const first = el.activeAPI.site;
      await el.workspace._replaceDraft(
        "javascript",
        "globalThis.unsavedSiteDraft = 1;",
      );
      const second = el._sites.find((entry) => entry.key !== first.key);
      el.shadowRoot
        .querySelector(".site-picker")
        ._select({ value: second.key });
      return { first, second };
    });
    const leave = await page.waitForFunction(() => {
      const prompt = document.querySelector("haxcms-admin-confirm");
      return prompt?.shadowRoot.querySelector("dialog").open && prompt;
    });
    await leave.evaluate((prompt) =>
      prompt.shadowRoot.querySelector(".discard-leave").click(),
    );
    await page.waitForFunction(
      (key) => document.querySelector("#real-custom-code-test")._target === key,
      {},
      siteInfo.second.key,
    );
    await page.waitForFunction(
      () =>
        document.querySelector("#real-custom-code-test").workspace
          ?._sourceLoaded,
    );
    assert.deepEqual(
      await page.evaluate(() =>
        document
          .querySelector("#real-custom-code-test")
          .workspace._readDrafts(),
      ),
      { javascript: "", css: "" },
    );
    await page.evaluate(
      async (key) =>
        document.querySelector("#real-custom-code-test")._selectTarget(key),
      siteInfo.first.key,
    );
    await page.waitForFunction(
      () =>
        document.querySelector("#real-custom-code-test").workspace
          ?._sourceLoaded,
    );
    assert.equal(
      await page.evaluate(
        () =>
          document
            .querySelector("#real-custom-code-test")
            .workspace._readDrafts().javascript,
      ),
      "",
    );
    await page.evaluate(() =>
      document.querySelector("#real-custom-code-test").activeAPI.save({
        language: "javascript",
        code: "globalThis.__haxSiteReplacement = 987;",
      }),
    );
    const liveSite = await browser.newPage();
    await liveSite.goto(
      runtime.baseUrl + "/_sites/" + siteInfo.first.name + "/",
      { waitUntil: "domcontentloaded" },
    );
    await liveSite.waitForSelector(homepageParagraph);
    assert.deepEqual(
      await liveSite.evaluate(() => [
        ...new Set(
          performance
            .getEntriesByType("resource")
            .filter((entry) =>
              entry.name.endsWith("/lib/core/haxcms-site-store.js"),
            )
            .map((entry) => new URL(entry.name).pathname),
        ),
      ]),
      [
        "/build/es6/node_modules/@haxtheweb/haxcms-elements/lib/core/haxcms-site-store.js",
      ],
    );
    await liveSite.waitForFunction(
      () => globalThis.__haxSiteReplacement === 987,
    );
    assert.equal(
      await liveSite.evaluate(() =>
        getComputedStyle(document.body)
          .getPropertyValue("--site-replacement")
          .trim(),
      ),
      "987",
    );
    assert.equal(
      await liveSite.evaluate(() =>
        getComputedStyle(document.body)
          .getPropertyValue("--hax-account-test")
          .trim(),
      ),
      "",
    );
    await liveSite.close();
    const siteAsset = `/system/custom-code/sites/${siteInfo.first.name}/${siteInfo.first.id}/current.css`;
    const sitePage = await fetch(
      runtime.baseUrl + "/_sites/" + siteInfo.first.name + "/",
    );
    assert.ok((await sitePage.text()).includes(siteAsset));
    assert.equal(
      await (await fetch(runtime.baseUrl + siteAsset)).text(),
      replacement,
    );
    assert.equal(
      await (
        await fetch(
          runtime.baseUrl +
            `/system/custom-code/accounts/${crypto.createHash("sha256").update(E2E_USER_NAME).digest("hex")}/global.css`,
        )
      ).text(),
      source,
    );
    // Recreating the panel discards unsaved site drafts; only saved source loads.
    await page.evaluate(() => {
      const previous = document.querySelector("#real-custom-code-test");
      const api = previous.api;
      previous.remove();
      const el = document.createElement("custom-code");
      el.id = "real-custom-code-test";
      el.api = api;
      document.body.append(el);
    });
    await chooseCodeScope(page, { siteKey: siteInfo.first.key });
    await page.waitForFunction(
      () =>
        document.querySelector("#real-custom-code-test").workspace
          ?._sourceLoaded,
    );
    assert.equal(
      await page.evaluate(
        () =>
          document
            .querySelector("#real-custom-code-test")
            .workspace._readDrafts().javascript,
      ),
      "globalThis.__haxSiteReplacement = 987;",
    );
    assert.deepEqual(
      await page.evaluate(() =>
        Array.from(
          document
            .querySelector("#real-custom-code-test")
            .workspace.querySelectorAll(".scope-options button"),
          (button) => button.textContent.trim(),
        ),
      ),
      ["Copy account code"],
    );

    const dashboard = await browser.newPage();
    dashboard.on("pageerror", (error) => browserErrors.push(error.stack));

    async function waitForModalPopup(selector, hostSelector) {
      const popup = await dashboard.waitForFunction(
        (selector, hostSelector) => {
          const code = document
            .querySelector("app-hax")
            .__systemSettingsDialog?.shadowRoot.querySelector(
              "custom-code",
            )?.shadowRoot;
          const root = hostSelector
            ? document.querySelector(hostSelector)?.shadowRoot
            : code;
          const dialog = root?.querySelector(selector);
          return dialog?.open && dialog;
        },
        {},
        selector,
        hostSelector,
      );
      assert.equal(
        await popup.evaluate((dialog) => dialog.matches(":modal")),
        true,
      );
      return popup;
    }

    await loginViaUIStepwise(dashboard, runtime.baseUrl);
    await dashboard.waitForFunction(() =>
      document.querySelector("app-hax")._canApplyAdminRoutePath(),
    );
    await dashboard.evaluate(() =>
      document
        .querySelector("app-hax")
        .openSystemSettings(false, { panel: "status" }),
    );
    await dashboard.waitForFunction(() => {
      const dialog = document.querySelector("app-hax").__systemSettingsDialog;
      return (
        dialog &&
        dialog.shadowRoot.querySelector('button.rail-item[title="JS/CSS"]')
      );
    });
    const panelButton = await dashboard.evaluateHandle(() =>
      document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector(
          'button.rail-item[title="JS/CSS"]',
        ),
    );
    await panelButton.asElement().click();
    const initialScope = await waitForModalPopup(".target-dialog");
    const scopeClose = await initialScope.evaluateHandle((dialog) =>
      dialog.querySelector(".hax-ui-dialog-close"),
    );
    const originalColor = await scopeClose.evaluate(
      (button) => getComputedStyle(button).color,
    );
    await scopeClose.asElement().hover();
    await dashboard.waitForFunction(
      (button, originalColor) => {
        const style = getComputedStyle(button);
        return (
          style.color !== originalColor &&
          style.backgroundColor === "rgba(0, 0, 0, 0)"
        );
      },
      {},
      scopeClose,
      originalColor,
    );

    const footer = await dashboard.waitForFunction(() => {
      const settings = document.querySelector("app-hax").__systemSettingsDialog;
      const buttons = settings?.shadowRoot.querySelectorAll(".ftr button");
      return (
        buttons?.length === 3 &&
        Array.from(buttons).every((button) => button.disabled)
      );
    });
    assert.equal(await footer.jsonValue(), true);
    await dashboard.waitForFunction(
      (dialog) =>
        dialog.getRootNode().activeElement?.matches(".hax-ui-dialog-titlebar"),
      {},
      initialScope,
    );
    assert.equal(
      await initialScope.evaluate((dialog) =>
        dialog
          .querySelector(".scope-picker")
          .shadowRoot.querySelector("input")
          .getAttribute("aria-expanded"),
      ),
      "false",
    );
    await dashboard.waitForFunction(
      (dialog) => {
        const background = dialog
          .getRootNode()
          .querySelector("code-workspace[inert]");
        return (
          background?.shadowRoot
            .querySelector("iframe")
            ?.getBoundingClientRect().width > 0
        );
      },
      {},
      initialScope,
    );
    await dashboard.keyboard.press("Tab");
    await dashboard.keyboard.press("Tab");
    assert.equal(
      await initialScope.evaluate((dialog) =>
        dialog
          .querySelector(".scope-picker")
          .shadowRoot.activeElement?.matches('input[aria-expanded="true"]'),
      ),
      true,
    );
    await dashboard.keyboard.press("Escape");
    await dashboard.waitForFunction(
      (dialog) =>
        dialog.open &&
        dialog
          .querySelector(".scope-picker")
          .shadowRoot.querySelector('input[aria-expanded="false"]'),
      {},
      initialScope,
    );
    await dashboard.keyboard.press("Escape");
    await dashboard.waitForFunction(
      (button) => {
        const settings = button.getRootNode();
        return (
          settings.host.activePanel === "status" &&
          settings.activeElement === button &&
          !settings.querySelector("custom-code")
        );
      },
      {},
      panelButton,
    );
    await panelButton.asElement().click();
    async function openPanelReplacement(dirty = false) {
      await chooseCodeScope(dashboard, {
        dashboard: true,
        siteKey: siteInfo.second.key,
      });
      const copyButton = await dashboard.waitForFunction(() => {
        const code = document
          .querySelector("app-hax")
          .__systemSettingsDialog?.shadowRoot.querySelector("custom-code");
        const action = code?.workspace?.querySelector(".scope-options button");
        return action && !action.disabled && action;
      });
      if (dirty) {
        await copyButton.evaluate((action) =>
          action
            .closest("code-workspace")
            ._replaceDraft("javascript", "const pendingReplacement = true;"),
        );
        await dashboard.evaluate(() => {
          const root = document
            .querySelector("app-hax")
            .__systemSettingsDialog.shadowRoot.querySelector(
              "custom-code",
            ).shadowRoot;
          root.querySelector(".scope-picker")._select({ value: "user" });
        });
      } else {
        await copyButton.asElement().click();
      }
      const confirm = await waitForModalPopup("dialog", "haxcms-admin-confirm");
      if (dirty) {
        const content = await confirm.evaluate((dialog) => [
          dialog.querySelector("h3").textContent.trim(),
          ...Array.from(dialog.querySelectorAll("button"), (button) =>
            button.textContent.trim(),
          ),
        ]);
        assert.deepEqual(content, [
          "Save changes to JS/CSS?",
          "Stay",
          "Discard and continue",
          "Save and continue",
        ]);
      }
      const cancel = await confirm.evaluateHandle((dialog) =>
        dialog.querySelector(".cancel"),
      );
      await cancel.asElement().click();
      const action = dirty
        ? await dashboard.waitForFunction(() => {
            const button = document
              .querySelector("app-hax")
              .__systemSettingsDialog?.shadowRoot.querySelector(".save-button");
            return button && !button.disabled && button;
          })
        : copyButton;
      await dashboard.waitForFunction((button) => !button.disabled, {}, action);
      await action.asElement().click();
      await waitForModalPopup("dialog", "haxcms-admin-confirm");
    }
    await openPanelReplacement();
    const statusButton = await dashboard.evaluateHandle(() =>
      document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector(
          'button.rail-item[title="Status"]',
        ),
    );
    await statusButton.asElement().click();
    assert.equal(
      await dashboard.evaluate(
        () =>
          document.querySelector("app-hax").__systemSettingsDialog.activePanel,
      ),
      "custom-code",
    );
    await dashboard.keyboard.press("Escape");
    await dashboard.waitForFunction(
      () => !document.querySelector("haxcms-admin-confirm"),
    );
    await statusButton.asElement().click();
    await dashboard.waitForFunction(
      () =>
        document.querySelector("app-hax").__systemSettingsDialog
          ?.activePanel === "status",
    );
    await panelButton.asElement().click();
    await openPanelReplacement(true);
    const replacementDialog = await waitForModalPopup(
      "dialog",
      "haxcms-admin-confirm",
    );
    const cancelReplacement = await replacementDialog.evaluateHandle((dialog) =>
      dialog.querySelector(".cancel"),
    );
    await cancelReplacement.asElement().click();
    const settingsClose = await dashboard.waitForFunction(() => {
      const button = globalThis.SimpleModal.requestAvailability()
        .shadowRoot.querySelector("#close")
        ?.shadowRoot?.querySelector("button");
      if (!button) return false;
      const { x, y, width, height } = button.getBoundingClientRect();
      const hit = button
        .getRootNode()
        .elementFromPoint(x + width / 2, y + height / 2);
      return button.contains(hit) && button;
    });
    await settingsClose.asElement().click();
    await dashboard.waitForFunction(() => {
      const settings =
        document.querySelector("app-hax").__systemSettingsDialog?.shadowRoot;
      const code = settings?.querySelector("custom-code");
      return (
        settings?.querySelector(".leave") &&
        !document.querySelector("haxcms-admin-confirm") &&
        code.workspace._readDrafts().javascript ===
          "const pendingReplacement = true;"
      );
    });
    const discardSettingsDraft = await dashboard.evaluateHandle(() =>
      document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector(".discard-leave"),
    );
    await discardSettingsDraft.asElement().click();
    await dashboard.waitForFunction(
      () => !document.querySelector("app-hax").__systemSettingsDialog,
    );
    await dashboard.evaluate(() =>
      document
        .querySelector("app-hax")
        .openSystemSettings(false, { panel: "custom-code" }),
    );
    await chooseCodeScope(dashboard, { dashboard: true });
    await dashboard.waitForFunction(() => {
      const dialog = document.querySelector("app-hax").__systemSettingsDialog;
      const code =
        dialog &&
        dialog.shadowRoot &&
        dialog.shadowRoot.querySelector("custom-code");
      return code && code.workspace && code.workspace._sourceLoaded;
    });
    await dashboard.waitForFunction(
      () =>
        document
          .querySelector("app-hax")
          .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
          .workspace.querySelector('code-editor[language="javascript"]').ready,
      { timeout: 15000 },
    );
    let javascriptSpacing;
    async function typeInModal(language, code) {
      await dashboard.evaluate(async (language) => {
        document
          .querySelector("app-hax")
          .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
          .workspace._setLanguage(language);
        // Inspect the first paint after the parent reveals this tab, rather
        // than reading a child frame midway through the parent's Lit update.
        await new Promise(globalThis.requestAnimationFrame);
      }, language);
      await dashboard.waitForFunction(
        (language) =>
          document
            .querySelector("app-hax")
            .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
            .workspace.querySelector(`code-editor[language="${language}"]`)
            .ready,
        {},
        language,
      );
      const handle = await dashboard.evaluateHandle(
        (language) =>
          document
            .querySelector("app-hax")
            .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
            .workspace.querySelector(`code-editor[language="${language}"]`)
            .shadowRoot.querySelector("#codeeditor")
            .shadowRoot.querySelector("iframe"),
        language,
      );
      const frame = await handle.asElement().contentFrame();
      await frame.waitForSelector(".monaco-editor .view-lines", {
        visible: true,
      });
      assert.equal(
        await frame.$eval(".line-numbers", (line) => line.textContent.trim()),
        "1",
      );
      const fit = await dashboard.evaluate((language) => {
        const workspace = document
          .querySelector("app-hax")
          .__systemSettingsDialog.shadowRoot.querySelector(
            "custom-code",
          ).workspace;
        const editor = workspace.querySelector(
          `code-editor[language="${language}"]`,
        );
        const iframe = editor.shadowRoot
          .querySelector("#codeeditor")
          .shadowRoot.querySelector("iframe");
        return {
          panel: workspace.shadowRoot
            .querySelector(".editor-section")
            .getBoundingClientRect()
            .toJSON(),
          preview: workspace.shadowRoot
            .querySelector(".preview-section")
            .getBoundingClientRect()
            .toJSON(),
          editor: editor.getBoundingClientRect().toJSON(),
          iframe: iframe.getBoundingClientRect().toJSON(),
        };
      }, language);
      assert.ok(
        Math.abs(fit.editor.bottom - fit.panel.bottom) <= 2,
        `${language} editor fills its panel`,
      );
      assert.ok(
        Math.abs(fit.iframe.bottom - fit.editor.bottom) <= 3,
        `${language} Monaco iframe fills the editor`,
      );
      if (Math.abs(fit.panel.top - fit.preview.top) <= 1)
        assert.ok(
          Math.abs(fit.panel.bottom - fit.preview.bottom) <= 1,
          "Editor and preview panels align",
        );
      const spacing = await frame.evaluate(() => {
        const editor = globalThis.monaco.editor.getEditors()[0];
        const layout = editor.getLayoutInfo();
        const font = editor.getOption(
          globalThis.monaco.editor.EditorOption.fontInfo,
        );
        return {
          contentLeft: layout.contentLeft,
          width: layout.width,
          trusted: font.isTrusted,
        };
      });
      assert.equal(
        spacing.trusted,
        true,
        "Visible editors must use measured font metrics immediately",
      );
      assert.ok(
        spacing.width > 5,
        "Visible editors must not retain the hidden 5px layout",
      );
      if (language === "javascript") javascriptSpacing = spacing.contentLeft;
      else
        assert.equal(
          spacing.contentLeft,
          javascriptSpacing,
          "CSS must open with the original JavaScript spacing",
        );
      await frame.click(".monaco-editor .view-lines");
      const modifier = process.platform === "darwin" ? "Meta" : "Control";
      await dashboard.keyboard.down(modifier);
      await dashboard.keyboard.press("KeyA");
      await dashboard.keyboard.up(modifier);
      await dashboard.keyboard.type(code);
      await dashboard.waitForFunction(
        ({ language, code }) =>
          document
            .querySelector("app-hax")
            .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
            .workspace._readDrafts()[language] === code,
        {},
        { language, code },
      );
    }
    const javascriptDraft = "const modalInput = true;";
    const cssDraft = "body { --modal-input: 321; }";
    await typeInModal("javascript", javascriptDraft);
    await typeInModal("css", cssDraft);
    await dashboard.evaluate(() =>
      document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
        .workspace._setLanguage("javascript"),
    );
    assert.deepEqual(
      await dashboard.evaluate(() =>
        document
          .querySelector("app-hax")
          .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
          .workspace._readDrafts(),
      ),
      { javascript: javascriptDraft, css: cssDraft },
    );
    await dashboard.waitForFunction(
      () =>
        !document
          .querySelector("app-hax")
          .__systemSettingsDialog.shadowRoot.querySelector(".save-button")
          .disabled,
    );
    const saveButton = await dashboard.evaluateHandle(() =>
      document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector(".save-button"),
    );
    await saveButton.asElement().click();
    await dashboard.waitForFunction(() =>
      document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
        .shadowRoot.querySelector("authentication-prompt")
        .shadowRoot.querySelector("dialog")
        .matches(":modal"),
    );
    const cancelButton = await dashboard.evaluateHandle(() =>
      document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
        .shadowRoot.querySelector("authentication-prompt")
        .shadowRoot.querySelector(".close-button"),
    );
    await cancelButton.asElement().click();
    await dashboard.waitForFunction(
      () =>
        !document
          .querySelector("app-hax")
          .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
          .saving,
    );
    assert.deepEqual(
      await dashboard.evaluate(() =>
        document
          .querySelector("app-hax")
          .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
          .workspace._readDrafts(),
      ),
      { javascript: javascriptDraft, css: cssDraft },
    );
    await typeInModal("javascript", "const afterCancellation = true;");
    await dashboard.evaluate(() =>
      globalThis.SimpleModal.requestAvailability().close(),
    );
    await dashboard.waitForFunction(() =>
      document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector(".leave"),
    );
    const stay = await dashboard.evaluateHandle(() =>
      document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector("#leave-stay"),
    );
    await stay.asElement().click();
    await dashboard.waitForFunction(() => {
      const settings = document.querySelector("app-hax").__systemSettingsDialog;
      const buttons = settings?.shadowRoot.querySelectorAll(".ftr button");
      return (
        buttons?.length === 3 &&
        Array.from(buttons).every((button) => !button.disabled)
      );
    });
    assert.equal(
      await dashboard.evaluate(
        () =>
          document
            .querySelector("app-hax")
            .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
            .workspace._readDrafts().javascript,
      ),
      "const afterCancellation = true;",
    );
    await dashboard.evaluate(() =>
      globalThis.SimpleModal.requestAvailability().close(),
    );
    await dashboard.evaluate(() =>
      document.querySelector("app-hax").__systemSettingsDialog._leaveDiscard(),
    );
    await dashboard.waitForFunction(
      () => !document.querySelector("app-hax").__systemSettingsDialog,
    );
    await dashboard.evaluate(() =>
      document
        .querySelector("app-hax")
        .openSystemSettings(false, { panel: "custom-code" }),
    );
    await chooseCodeScope(dashboard, { dashboard: true });
    await dashboard.waitForFunction(() => {
      const dialog = document.querySelector("app-hax").__systemSettingsDialog;
      const code = dialog && dialog.shadowRoot.querySelector("custom-code");
      return code && code.workspace && code.workspace._sourceLoaded;
    });
    await typeInModal("javascript", "const reopenedInput = true;");
    const refreshDrafts = {
      javascript: "const reopenedInput = true;",
      css: "p { color: magenta; }",
    };
    await typeInModal("css", refreshDrafts.css);
    await dashboard.evaluate(() =>
      document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
        .workspace._setLanguage("javascript"),
    );
    async function openSavePrompt() {
      await dashboard.waitForFunction(
        () =>
          !document
            .querySelector("app-hax")
            .__systemSettingsDialog.shadowRoot.querySelector(".save-button")
            .disabled,
      );
      const button = await dashboard.evaluateHandle(() =>
        document
          .querySelector("app-hax")
          .__systemSettingsDialog.shadowRoot.querySelector(".save-button"),
      );
      await button.asElement().click();
      await dashboard.waitForFunction(
        () =>
          document
            .querySelector("app-hax")
            .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
            .shadowRoot.querySelector("authentication-prompt")
            .shadowRoot.querySelector("dialog").open,
      );
    }
    await openSavePrompt();
    for (let attempt = 0; attempt < 3; attempt++) {
      const input = await dashboard.evaluateHandle(() =>
        document
          .querySelector("app-hax")
          .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
          .shadowRoot.querySelector("authentication-prompt")
          .shadowRoot.querySelector("#password"),
      );
      await input.asElement().type("incorrect-password");
      const button = await dashboard.evaluateHandle(() =>
        document
          .querySelector("app-hax")
          .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
          .shadowRoot.querySelector("authentication-prompt")
          .shadowRoot.querySelector(".continue-button"),
      );
      await button.asElement().click();
      await dashboard.waitForFunction(() => {
        const prompt = document
          .querySelector("app-hax")
          .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
          .shadowRoot.querySelector("authentication-prompt");
        return !prompt.authenticating && !!prompt.errorMessage;
      });
    }
    const beforeReload = await dashboard.evaluate(
      () =>
        document
          .querySelector("app-hax")
          .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
          .shadowRoot.querySelector("authentication-prompt").cooldownSeconds,
    );
    assert.ok(beforeReload > 0 && beforeReload <= 60);
    const attemptsFilename = path.join(
      runtime.runtimeConfigRoot,
      "settings/custom-code/accounts",
      crypto.createHash("sha256").update(E2E_USER_NAME).digest("hex"),
      "attempts.json",
    );
    const attemptsBeforeReload = await fs.readFile(attemptsFilename, "utf8");
    const originalDeadline = Object.values(JSON.parse(attemptsBeforeReload))[0]
      .blockedUntil;
    const codeFilename = path.join(path.dirname(attemptsFilename), "code.json");
    const codeBeforeReload = await fs.readFile(codeFilename, "utf8");
    const savedBeforeReload = await dashboard.evaluate(() => {
      const code = document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector("custom-code");
      return { ...code.workspace._savedDrafts };
    });
    let warnedBeforeReload = false;
    dashboard.once("dialog", async (dialog) => {
      warnedBeforeReload = dialog.type() === "beforeunload";
      await dialog.accept();
    });
    await dashboard.reload({ waitUntil: "domcontentloaded" });
    assert.equal(
      warnedBeforeReload,
      true,
      "Refreshing dirty code asks before discarding it",
    );
    await dashboard.waitForFunction(
      () => document.querySelector("app-hax")._canApplyAdminRoutePath(),
      { timeout: 15000 },
    );
    // The URL restores Settings after reload. Opening it here as well would
    // race the route and could replace the chooser while the test clicks it.
    await chooseCodeScope(dashboard, { dashboard: true });
    await dashboard.waitForFunction(() => {
      const dialog = document.querySelector("app-hax").__systemSettingsDialog;
      const code = dialog && dialog.shadowRoot.querySelector("custom-code");
      return code && code.workspace && code.workspace._sourceLoaded;
    });
    const restoredDrafts = await dashboard.evaluate(() => {
      const code = document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector("custom-code");
      return {
        drafts: code.workspace._readDrafts(),
        dirty: code.dirty,
        notice: code.workspace._historyNotice,
        authorized: code.api.hasAuthorization(),
        storedDrafts: [
          globalThis.localStorage,
          globalThis.sessionStorage,
        ].flatMap((storage) =>
          Object.keys(storage).filter((key) =>
            key.startsWith("hax-custom-code-draft:v1:"),
          ),
        ),
      };
    });
    assert.deepEqual(restoredDrafts.drafts, savedBeforeReload);
    assert.equal(restoredDrafts.dirty, false);
    assert.equal(restoredDrafts.authorized, false);
    assert.doesNotMatch(restoredDrafts.notice, /Recovered unsaved/);
    assert.deepEqual(restoredDrafts.storedDrafts, []);
    assert.equal(await fs.readFile(codeFilename, "utf8"), codeBeforeReload);
    await typeInModal("javascript", "const afterRefresh = true;");
    await openSavePrompt();
    const recovered = await dashboard.evaluate(() => {
      const code = document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector("custom-code");
      const prompt = code.shadowRoot.querySelector("authentication-prompt");
      return {
        count: prompt.cooldownSeconds,
        retryUntil: code.api.retryUntil,
        authorized: code.api.hasAuthorization(),
        disabled: prompt.shadowRoot.querySelector(".continue-button").disabled,
        label: prompt.shadowRoot
          .querySelector(".continue-button")
          .textContent.trim(),
      };
    });
    assert.ok(recovered.count > 0 && recovered.count <= beforeReload);
    assert.ok(Math.abs(recovered.retryUntil - originalDeadline) < 2000);
    assert.equal(recovered.authorized, false);
    assert.equal(recovered.disabled, true);
    assert.match(recovered.label, /Try again in \d+s/);
    assert.equal(
      await fs.readFile(attemptsFilename, "utf8"),
      attemptsBeforeReload,
    );
    assert.equal(
      browserErrors.some((error) =>
        /activeElement|language registry/.test(error),
      ),
      false,
      "Monaco and the scope selectors must initialize without browser exceptions",
    );
  },
);
