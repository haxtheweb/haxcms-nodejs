// Lineage conformance (haxtheweb/issues#2743).
//
// test/conformance/entities/lineage.json is this repo's copy of
// https://github.com/haxtheweb/json-outline-schema/blob/master/conformance/entities/lineage.json.
// haxcms-php runs the same cases (tests/Unit/LineageConformanceTest.php).
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const yaml = require("js-yaml");

const lineage = require("../../src/lib/lineage.js");
const { HAXCMS } = require("../../src/lib/HAXCMS.js");

const doc = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "..", "conformance", "entities", "lineage.json"),
    "utf8",
  ),
);

function sorted(value) {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sorted(value[key]);
    }
    return out;
  }
  return value;
}

describe("conformance: lineage", () => {
  for (const c of doc.cases) {
    test(`${c.id} ${c.title}`, async () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "hax-lineage-conf-"));
      const siteDirectory = path.join(base, "sites", "demo");
      fs.mkdirSync(siteDirectory, { recursive: true });
      // a system folder of its own: the site write lock records which site
      // folder holds a site id there (see lineage-routes.test.cjs)
      const savedConfigDirectory = HAXCMS.configDirectory;
      HAXCMS.configDirectory = path.join(base, "_config");
      fs.mkdirSync(HAXCMS.configDirectory, { recursive: true });
      const site = {
        siteDirectory,
        // a fresh id: siteData is keyed by the site id in the shared HAXcms config,
        // so a fixed id claimed by another test file running at once is refused
        manifest: { id: require("crypto").randomUUID(), items: [] },
      };
      const expand = (p) => p.split("{site}").join(siteDirectory);
      try {
        for (const [index, step] of c.steps.entries()) {
          const where = `${c.id} step ${index + 1} (${step.op})`;
          const expect = step.expect || {};
          let answer = {};
          let error = null;
          try {
            switch (step.op) {
              case "definitionMatches": {
                const registry = yaml.load(
                  fs.readFileSync(
                    path.join(
                      __dirname,
                      "..",
                      "..",
                      "src",
                      "lib",
                      "entities.yaml",
                    ),
                    "utf8",
                  ),
                );
                answer = {
                  matches:
                    JSON.stringify(sorted(registry.entities.lineage)) ===
                    JSON.stringify(sorted(doc.definition)),
                };
                break;
              }
              case "save":
                await lineage.save(site, step.value.entries);
                break;
              case "load":
                answer = { value: lineage.load(site) };
                break;
              case "read":
                answer = { entries: lineage.entriesOf(site) };
                break;
              case "fileExists":
                answer = { exists: fs.existsSync(expand(step.path)) };
                break;
              case "remixAllowed":
                answer = { allowed: lineage.remixAllowed(step.entries) };
                break;
              case "shareAlike":
                answer = { shareAlike: lineage.shareAlike(step.entries) };
                break;
              case "notice":
                answer = { html: lineage.notice(step.entries) };
                break;
              case "stampNotice":
                answer = {
                  markup: lineage.stampNotice(step.markup, step.entries),
                };
                break;
              default:
                throw new Error(`unknown op ${step.op}`);
            }
          } catch (e) {
            if (!e || !e.code) {
              throw e;
            }
            error = e.code;
          }
          if (expect.error) {
            assert.equal(error, expect.error, where);
            continue;
          }
          assert.equal(error, null, `${where}: unexpected ${error}`);
          for (const key of Object.keys(expect)) {
            assert.deepEqual(answer[key], expect[key], `${where}: ${key}`);
          }
        }
      } finally {
        HAXCMS.configDirectory = savedConfigDirectory;
        fs.rmSync(base, { recursive: true, force: true });
      }
    });
  }
});
