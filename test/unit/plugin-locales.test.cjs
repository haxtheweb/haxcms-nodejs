"use strict";

// What plugins say about themselves in the reader's language
// (lib/plugins/pluginLocales.js, haxcms-plugins spec/07). Mirrored in haxcms-php
// tests/Unit/PluginLocalesTest.php: the same fixture plugin, the same answers.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const FIXTURE = path.join(
  __dirname,
  "..",
  "fixtures",
  "plugin-locales",
  "locale-sample",
);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-plugin-locales-"));
fs.ensureDirSync(path.join(root, "_config"));
fs.ensureDirSync(path.join(root, "_sites"));
fs.copySync(FIXTURE, path.join(root, "_plugins", "locale-sample"));

const originalConfig = process.env.HAXCMS_PLUGINS;
delete process.env.HAXCMS_PLUGINS;
const locales = require("../../src/lib/plugins/pluginLocales.js");
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");

const user = pluginSystem.userRecord("locale-user");
const sample = async (lang) =>
  (await pluginSystem.registry(null, { root, user, lang })).find(
    (entry) => entry.id === "locale-sample",
  );

test.after(() => {
  if (originalConfig !== undefined) {
    process.env.HAXCMS_PLUGINS = originalConfig;
  }
  pluginSystem.reset();
  fs.removeSync(root);
});

test("PLC-01 the registry answers in the language asked for", async () => {
  const entry = await sample("fr");
  assert.equal(entry.title, "Exemple de langue");
  assert.equal(entry.description, "Dit quelques mots sur lui-même.");
  assert.equal(entry.enableOptions[0].title, "Emplacement");
  assert.deepEqual(entry.enableOptions[0].options, {
    top: "En haut",
    bottom: "Bottom",
  });
  assert.deepEqual(entry.admin.panel, { title: "Exemple", group: "Content" });
});

test("PLC-02 only text changes: ids, keys and shape are the English entry's", async () => {
  const english = await sample();
  const french = await sample("fr");
  assert.equal(english.title, "Locale sample");
  assert.equal(french.id, "locale-sample");
  assert.deepEqual(Object.keys(french), Object.keys(english));
  assert.equal("nothing" in french, false);
  assert.equal({}.polluted, undefined);
  // and answering in French leaves the plugin's own data in English
  assert.deepEqual(await sample(), english);
});

test("PLC-03 a regional code reads its language; YAML works; unknown and unsafe codes are English", async () => {
  assert.equal((await sample("fr-CA")).title, "Exemple de langue");
  assert.equal((await sample("fr_FR")).title, "Exemple de langue");
  assert.equal((await sample("de")).title, "Beispiel");
  for (const lang of [
    "en",
    "en-GB",
    "xx",
    "",
    "../../secret",
    "constructor",
    "fr/../de",
    ["fr"],
    "f".repeat(99),
  ]) {
    assert.equal((await sample(lang)).title, "Locale sample", String(lang));
  }
});

test("PLC-04 the settings form is translated by property, nested ones too; values never", async () => {
  const r = await pluginSystem.settings(null, "locale-sample", {
    root,
    user,
    lang: "fr",
  });
  assert.equal(r.status, 200);
  const [limit, reasons, level] = r.body.fields;
  assert.equal(limit.title, "Combien");
  assert.equal(limit.description, "The most to show");
  assert.equal(limit.inputMethod, "number");
  assert.equal(reasons.title, "Reasons");
  assert.equal(reasons.properties[0].title, "Id");
  assert.equal(reasons.properties[1].title, "Libellé");
  assert.deepEqual(level.options, { low: "Low", high: "Élevé" });
});

test("PLC-05 a broken or missing file leaves English", () => {
  const dir = path.join(root, "broken");
  fs.ensureDirSync(path.join(dir, "registries", "locales"));
  fs.writeFileSync(path.join(dir, "registries/locales/fr.json"), "{ nope");
  fs.writeFileSync(path.join(dir, "registries/locales/es.json"), '["a"]');
  for (const lang of ["fr", "es", "it"]) {
    assert.deepEqual(locales.wordsOf(dir, lang), {});
  }
});

test("PLC-06 contributions: dashboard entries by id, Merlin by program name, choices and providers by plugin", () => {
  const plugins = [
    {
      id: "locale-sample",
      dir: FIXTURE,
      manifest: { title: "Locale sample" },
    },
    { id: "other", dir: "/nowhere", manifest: { title: "Other" } },
  ];
  const data = {
    contributions: [
      {
        plugin: "locale-sample",
        id: "sample-tour",
        label: "Take a look",
        action: {
          kind: "tour",
          steps: [{ title: "First" }, { title: "Second" }],
        },
      },
      { plugin: "other", id: "sample-tour", label: "Take a look" },
    ],
    choices: {
      "import.platform": [
        { id: "locale-sample", title: "Locale sample", input: "url" },
      ],
    },
    contracts: {
      "insights.check": {
        provides: ["link.status"],
        providers: [
          { title: "Locale sample", provides: ["link.status"] },
          { title: "Other", provides: [] },
        ],
      },
    },
    merlin: [
      {
        plugin: "locale-sample",
        option: {
          title: "Do the sample",
          value: { machineName: "do-sample", placeholder: "Find one" },
        },
      },
    ],
    admin: [],
    webmcp: [],
  };
  const before = structuredClone(data);
  const french = locales.localizeContributions(data, plugins, "fr");
  assert.equal(french.contributions[0].label, "Jeter un œil");
  assert.deepEqual(french.contributions[0].action.steps, [
    { title: "First" },
    { title: "Deuxième" },
  ]);
  assert.equal(french.contributions[1].label, "Take a look");
  assert.equal(french.choices["import.platform"][0].title, "Exemple de langue");
  assert.deepEqual(
    french.contracts["insights.check"].providers.map((p) => p.title),
    ["Exemple de langue", "Other"],
  );
  assert.equal(french.merlin[0].option.title, "Faire l'exemple");
  assert.equal(french.merlin[0].option.value.placeholder, "En trouver un");
  assert.equal(french.merlin[0].option.value.machineName, "do-sample");
  assert.deepEqual(data, before);
  assert.equal(locales.localizeContributions(data, plugins, "en"), data);
});
