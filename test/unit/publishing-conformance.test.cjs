// Publishing settings conformance (haxtheweb/issues#3483).
//
// test/conformance/entities/publishing.json is this repo's copy of
// https://github.com/haxtheweb/json-outline-schema/blob/master/conformance/entities/publishing.json.
// haxcms-php runs the same cases (tests/Unit/PublishingConformanceTest.php).
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const yaml = require("js-yaml");

const publishing = require("../../src/lib/publishing.js");
const { HAXCMS } = require("../../src/lib/HAXCMS.js");

const doc = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "..", "conformance", "entities", "publishing.json"),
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

describe("conformance: publishing", () => {
  for (const c of doc.cases) {
    test(`${c.id} ${c.title}`, async () => {
      const base = fs.mkdtempSync(
        path.join(os.tmpdir(), "hax-publishing-conf-"),
      );
      const siteDirectory = path.join(base, "sites", "demo");
      fs.mkdirSync(siteDirectory, { recursive: true });
      // a system folder of its own: the site write lock records which site
      // folder holds a site id there
      const savedConfigDirectory = HAXCMS.configDirectory;
      const system = path.join(base, "_config");
      HAXCMS.configDirectory = system;
      fs.mkdirSync(system, { recursive: true });
      const uuid = crypto.randomUUID();
      const site = { siteDirectory, manifest: { id: uuid, items: [] } };
      const expand = (p) =>
        p
          .split("{site}")
          .join(siteDirectory)
          .split("{system}")
          .join(system)
          .split("{siteUuid}")
          .join(uuid);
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
                    JSON.stringify(sorted(registry.entities.publishing)) ===
                    JSON.stringify(sorted(doc.definition)),
                };
                break;
              }
              case "save":
                await publishing.save(site, step.value);
                break;
              case "setLocked":
                await publishing.setLocked(site, step.locked);
                break;
              case "applyInstallLocks": {
                const file = path.join(
                  system,
                  "settings",
                  "lockedWaypoints.json",
                );
                fs.rmSync(file, { force: true });
                if (step.setting) {
                  fs.mkdirSync(path.dirname(file), { recursive: true });
                  fs.writeFileSync(file, JSON.stringify(step.setting));
                }
                answer = {
                  warnings: await publishing.applyInstallLocks(site, HAXCMS),
                };
                break;
              }
              case "load":
                answer = { value: publishing.load(site) };
                break;
              case "settings":
                answer = { value: publishing.settingsFor(site) };
                break;
              case "fileExists":
                answer = { exists: fs.existsSync(expand(step.path)) };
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
