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
      await el._loadSites();
      const selector = el.shadowRoot.querySelector(".scope-picker");
      selector._select({ value: "site", label: "One site" });
    });
    await page.waitForFunction(() => {
      const el = document.querySelector("#real-custom-code-test");
      return el._target !== "user" && el.workspace._sourceLoaded;
    });
    await page.evaluate(async () => {
      const el = document.querySelector("#real-custom-code-test");
      el.workspace._setLanguage("css");
      el._replacementPrompt("css");
    });
    await page.waitForFunction(
      () =>
        document
          .querySelector("#real-custom-code-test")
          .shadowRoot.querySelector(".override-dialog").open,
    );
    await page.evaluate(() =>
      document
        .querySelector("#real-custom-code-test")
        ._finishReplacement("copy"),
    );
    await page.waitForFunction(
      (expected) =>
        document.querySelector("#real-custom-code-test").workspace._readDrafts()
          .css === expected,
      {},
      source,
    );
    await page.evaluate(() => {
      document
        .querySelector("#real-custom-code-test")
        ._replacementPrompt("css");
    });
    await page.waitForFunction(
      () =>
        document
          .querySelector("#real-custom-code-test")
          .shadowRoot.querySelector(".override-dialog").open,
    );
    await page.evaluate(() =>
      document
        .querySelector("#real-custom-code-test")
        ._finishReplacement("empty"),
    );
    await page.waitForFunction(() => {
      const editor = document
        .querySelector("#real-custom-code-test")
        .workspace.querySelector('code-editor[language="css"]');
      const frame = editor.shadowRoot
        .querySelector("#codeeditor")
        .shadowRoot.querySelector("iframe");
      const monaco = frame.contentWindow.monaco;
      return (
        editor.value === "" &&
        monaco &&
        monaco.editor.getEditors()[0] &&
        monaco.editor.getEditors()[0].getValue() === ""
      );
    });
    const replacement = "body { --site-replacement: 987; }";
    await page.evaluate(async (code) => {
      const el = document.querySelector("#real-custom-code-test");
      await el.workspace._replaceDraft("css", code);
      el.save("css");
    }, replacement);
    await page.waitForFunction(
      () =>
        document
          .querySelector("#real-custom-code-test")
          .shadowRoot.querySelector(".override-dialog").open,
    );
    await page.evaluate(() =>
      document
        .querySelector("#real-custom-code-test")
        ._finishReplacement("save"),
    );
    await page.waitForFunction(() => {
      const el = document.querySelector("#real-custom-code-test");
      return !el.saving && el.workspace.sourceData.overrides.css;
    });
    const siteInfo = await page.evaluate(async () => {
      const el = document.querySelector("#real-custom-code-test");
      const first = el.activeAPI.site;
      await el.workspace._replaceDraft(
        "javascript",
        "globalThis.unsavedSiteDraft = 1;",
      );
      const second = el._sites.find((entry) => entry.key !== first.key);
      await el._selectTarget(second.key);
      return { first, second };
    });
    await page.waitForFunction(
      () =>
        document.querySelector("#real-custom-code-test").workspace
          ._sourceLoaded,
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
    assert.equal(
      await page.evaluate(
        () =>
          document
            .querySelector("#real-custom-code-test")
            .workspace._readDrafts().javascript,
      ),
      "globalThis.unsavedSiteDraft = 1;",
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
    // Recreate the element in the same tab: site draft recovery must use the
    // same scoped key while the account workspace remains independent.
    await page.evaluate(async ({ first, second }) => {
      const previous = document.querySelector("#real-custom-code-test");
      const api = previous.api;
      previous.remove();
      const el = document.createElement("custom-code");
      el.id = "real-custom-code-test";
      el.api = api;
      document.body.append(el);
      await el.updateComplete;
      await el._loadSites();
      await el._selectTarget(first.key);
    }, siteInfo);
    await page.waitForFunction(
      () =>
        document.querySelector("#real-custom-code-test").workspace
          ._sourceLoaded,
    );
    assert.equal(
      await page.evaluate(
        () =>
          document
            .querySelector("#real-custom-code-test")
            .workspace._readDrafts().javascript,
      ),
      "globalThis.unsavedSiteDraft = 1;",
    );

    const dashboard = await browser.newPage();
    dashboard.on("pageerror", (error) => browserErrors.push(error.stack));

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
    await dashboard.waitForFunction(
      () =>
        document
          .querySelector("app-hax")
          .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
          .shadowRoot.querySelector("authentication-prompt")
          .shadowRoot.querySelector("dialog").open,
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
    await dashboard.evaluate(async () => {
      await document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector("custom-code")
        .discard();
      globalThis.SimpleModal.requestAvailability().close();
    });
    await dashboard.waitForFunction(
      () => !document.querySelector("app-hax").__systemSettingsDialog,
    );
    await dashboard.evaluate(() =>
      document
        .querySelector("app-hax")
        .openSystemSettings(false, { panel: "custom-code" }),
    );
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
    await dashboard.reload({ waitUntil: "domcontentloaded" });
    await dashboard.waitForFunction(
      () => document.querySelector("app-hax")._canApplyAdminRoutePath(),
      { timeout: 15000 },
    );
    await dashboard.evaluate(() => {
      const app = document.querySelector("app-hax");
      if (!app.__systemSettingsDialog)
        app.openSystemSettings(false, { panel: "custom-code" });
    });
    await dashboard.waitForFunction(() => {
      const dialog = document.querySelector("app-hax").__systemSettingsDialog;
      const code = dialog && dialog.shadowRoot.querySelector("custom-code");
      return code && code.workspace && code.workspace._sourceLoaded;
    });
    const restoredDrafts = await dashboard.evaluate(() => {
      const code = document
        .querySelector("app-hax")
        .__systemSettingsDialog.shadowRoot.querySelector("custom-code");
      const records = Object.keys(globalThis.sessionStorage)
        .filter((key) => key.startsWith("hax-custom-code-draft:v1:"))
        .map((key) => JSON.parse(globalThis.sessionStorage.getItem(key)));
      return {
        drafts: code.workspace._readDrafts(),
        dirty: code.dirty,
        notice: code.workspace._historyNotice,
        authorized: code.api.hasAuthorization(),
        fields: records.map((record) => Object.keys(record).sort()),
      };
    });
    assert.deepEqual(restoredDrafts.drafts, refreshDrafts);
    assert.equal(restoredDrafts.dirty, true);
    assert.equal(restoredDrafts.authorized, false);
    assert.match(restoredDrafts.notice, /Recovered unsaved JavaScript and CSS/);
    assert.ok(
      restoredDrafts.fields.every(
        (fields) =>
          JSON.stringify(fields) ===
          JSON.stringify(["base", "drafts", "version"]),
      ),
    );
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
      browserErrors.some((error) => /activeElement/.test(error)),
      false,
      "Monaco initialization must not throw the focus-tracker exception",
    );
  },
);
