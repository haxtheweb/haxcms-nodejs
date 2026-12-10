"use strict";

// listThemes (/x/api/v1/themes) carries what each theme is for, so the
// theme browser in site settings can search and filter it the way the
// workbench does. themeBrowsingFields reads them off the themes.json entry
// theme discovery keeps; haxcms-php HAXCMSThemeSettingsService::themeBrowsingFields answers
// the same (ThemeBrowsingFieldsTest.php).

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { themeBrowsingFields } = require("../../src/siteRoutes/v1/themes.js");

test("a themes.json entry gives every browsing field", () => {
  assert.deepEqual(
    themeBrowsingFields({
      element: "papermod-theme",
      priority: 3,
      category: ["Blog", " Website ", "", 4],
      layout: "Single column",
      designSystem: null,
      inspiredBy: "Hugo",
      inspiredByTheme: "PaperMod",
      acceptsDesignSystems: true,
    }),
    {
      priority: 3,
      terrible: false,
      legacy: false,
      category: ["Blog", "Website"],
      layout: "Single column",
      designSystem: null,
      inspiredBy: "Hugo",
      inspiredByTheme: "PaperMod",
      acceptsDesignSystems: true,
    },
  );
});

test("a theme that sets none of them gets the same keys, empty", () => {
  assert.deepEqual(themeBrowsingFields({ element: "custom-theme" }), {
    priority: 0,
    terrible: false,
    legacy: false,
    category: [],
    layout: null,
    designSystem: null,
    inspiredBy: null,
    inspiredByTheme: null,
    acceptsDesignSystems: false,
  });
});

test("flags only count when they are true", () => {
  const fields = themeBrowsingFields({
    terrible: "yes",
    deprecated: true,
    acceptsDesignSystems: "true",
    priority: "not a number",
    layout: "   ",
  });
  assert.equal(fields.terrible, false);
  assert.equal(fields.legacy, true);
  assert.equal(fields.acceptsDesignSystems, false);
  assert.equal(fields.priority, 0);
  assert.equal(fields.layout, null);
});
