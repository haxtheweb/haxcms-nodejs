"use strict";

// Tutorial clip: edit a page and save it (an editor feature, so its steps
// are written by hand; element clips will come from each element's
// haxProperties). The sample content is the clip's Future Traveler era.

const {
  TEST_IDS,
  testId,
  waitFor,
  haxBodyEditModeActive,
  deepFindRecursive,
  clickEditorButtonById,
} = require("../../e2e/helpers");

module.exports = {
  id: "edit-a-page",
  title: "Edit a page and save it",
  kind: "feature",
  steps: [
    {
      caption: "Select Edit to start changing this page",
      async run({ page }) {
        await clickEditorButtonById(page, testId(TEST_IDS.editorEditSave));
        const on = await waitFor(() => haxBodyEditModeActive(page), 30000);
        if (!on || !on.editModeAttr) {
          throw new Error("edit mode never started");
        }
      },
    },
    {
      caption: "Type a heading and some text",
      hold: 2500,
      async run({ page, era }) {
        const body = await deepFindRecursive(page, "hax-body");
        if (!body) {
          throw new Error("no hax-body");
        }
        // a heading and an empty paragraph, then the paragraph typed in
        await body.evaluate(
          (b, heading) => {
            const h = document.createElement("h2");
            h.textContent = heading;
            b.importContent(h.outerHTML + "<p></p>");
          },
          era.label + " · " + era.when,
        );
        const target = await waitFor(async () => {
          const handle = await body.evaluateHandle((b) => {
            const ps = b.querySelectorAll("p");
            const last = ps[ps.length - 1];
            return last && !last.textContent.trim() ? last : null;
          });
          const el = handle.asElement();
          return el || false;
        }, 5000);
        const p = target || null;
        const text = era.phrase + ". " + era.innovation.now + ".";
        if (p) {
          await p.click();
          await page.keyboard.type(text, { delay: 35 });
        }
        const typed = await body.evaluate(
          (b, t) => (b.textContent || "").includes(t.slice(0, 20)),
          text,
        );
        if (!typed) {
          throw new Error("the text never reached the page");
        }
      },
    },
    {
      caption: "Select Save to keep your changes",
      async run({ page }) {
        // the save itself: a PATCH of this page's content
        const saving = page.waitForResponse(
          (r) =>
            r.request().method() === "PATCH" &&
            r.url().indexOf("/api/v1/content/") !== -1,
          { timeout: 30000 },
        );
        await clickEditorButtonById(page, testId(TEST_IDS.editorEditSave));
        const saved = await saving;
        if (saved.status() !== 200) {
          throw new Error("save failed: " + saved.status());
        }
      },
    },
    {
      caption: "Saved. The page shows your new text",
      hold: 2500,
      async run() {},
    },
  ],
};
