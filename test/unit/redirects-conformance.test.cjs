// Redirects conformance (haxtheweb/issues#3580).
//
// test/conformance/entities/redirects.json is this repo's copy of
// https://github.com/haxtheweb/json-outline-schema/blob/master/conformance/entities/redirects.json.
// haxcms-php runs the same cases (tests/Unit/RedirectsConformanceTest.php).
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const yaml = require("js-yaml");

const redirects = require("../../src/lib/siteRedirects.js");
const { HAXCMS } = require("../../src/lib/HAXCMS.js");

const doc = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "..", "conformance", "entities", "redirects.json"),
    "utf8",
  ),
);

const pages = (value) => new Map(Object.entries(value));

// a list with this many redirects set by hand and this many automatic ones
function filledList(step) {
  const pad = "a".repeat(step.length || 0);
  const list = [];
  for (let i = 1; i <= step.manual; i++) {
    list.push({ from: `by-hand-${i}`, item: "item-0", source: "manual" });
  }
  for (let i = 1; i <= step.automatic; i++) {
    list.push({ from: `old-${i}${pad}`, item: `item-${i}`, source: "auto" });
  }
  return list;
}

// that list, then this many pages that move
async function recordAtCap(site, step) {
  const list = filledList(step);
  const before = {};
  const after = {};
  for (let i = 1; i <= step.moved; i++) {
    before[`page-${i}`] = { slug: `moved-${i}` };
    after[`page-${i}`] = { slug: `now-${i}` };
  }
  const out = redirects.recordMoves(list, pages(before), pages(after));
  const automatic = out.filter((r) => r.source === "auto");
  const answer = {
    count: out.length,
    manual: out.length - automatic.length,
    firstAutomatic: automatic.length ? automatic[0].from : null,
    last: out[out.length - 1].from,
  };
  if (step.save) {
    await redirects.save(site, out);
    answer.saved = redirects.redirectsOf(site).length === out.length;
  }
  return answer;
}

describe("conformance: redirects", () => {
  for (const c of doc.cases) {
    test(`${c.id} ${c.title}`, async () => {
      const base = fs.mkdtempSync(
        path.join(os.tmpdir(), "hax-redirects-conf-"),
      );
      const siteDirectory = path.join(base, "sites", "demo");
      fs.mkdirSync(siteDirectory, { recursive: true });
      const savedConfigDirectory = HAXCMS.configDirectory;
      HAXCMS.configDirectory = path.join(base, "_config");
      fs.mkdirSync(HAXCMS.configDirectory, { recursive: true });
      const site = {
        siteDirectory,
        manifest: { id: crypto.randomUUID(), items: [] },
      };
      const expand = (p) => p.split("{site}").join(siteDirectory);
      try {
        for (const [index, step] of c.steps.entries()) {
          const where = `${c.id} step ${index + 1} (${step.op} ${JSON.stringify(step.note || step.path || "")})`;
          const expect = step.expect || {};
          let answer = {};
          let error = null;
          try {
            switch (step.op) {
              case "definitionMatches": {
                const registry = yaml.load(
                  fs.readFileSync(
                    path.join(__dirname, "../../src/lib/entities.yaml"),
                    "utf8",
                  ),
                );
                assert.deepEqual(registry.entities.redirects, doc.definition);
                answer = { matches: true };
                break;
              }
              case "save":
                await redirects.save(site, step.redirects);
                break;
              case "read":
                answer = { redirects: redirects.redirectsOf(site) };
                break;
              case "fileExists":
                answer = { exists: fs.existsSync(expand(step.path)) };
                break;
              case "writeFile":
                fs.mkdirSync(path.dirname(expand(step.path)), {
                  recursive: true,
                });
                fs.writeFileSync(expand(step.path), step.text);
                break;
              case "normalize":
                answer = { path: redirects.normalizePath(step.path) };
                break;
              case "fromRequest":
                answer = { path: redirects.pathFromRequest(step.path) };
                break;
              case "resolve":
                answer = {
                  target: redirects.resolve(
                    step.items,
                    step.redirects,
                    step.path,
                  ),
                };
                break;
              case "record":
                answer = {
                  redirects: redirects.recordMoves(
                    step.redirects,
                    pages(step.before),
                    pages(step.after),
                  ),
                };
                break;
              case "recordAtCap":
                answer = await recordAtCap(site, step);
                break;
              case "add":
                answer = {
                  redirects: redirects.add(
                    step.redirects,
                    step.items,
                    step.entry,
                    step.domain,
                  ),
                };
                break;
              case "addAtCap": {
                const list = redirects.add(
                  filledList(step),
                  [{ id: "item-0", slug: "here" }],
                  { from: "one-more", item: "item-0" },
                );
                answer = {
                  count: list.length,
                  automatic: list.filter((r) => r.source === "auto").length,
                  last: list[list.length - 1].from,
                };
                break;
              }
              case "remove":
                answer = {
                  redirects: redirects.remove(step.redirects, step.from),
                };
                break;
              case "clearAutomatic":
                answer = {
                  redirects: redirects.clearAutomatic(step.redirects),
                };
                break;
              case "recording":
                answer = {
                  recording: redirects.isRecording({
                    manifest: {
                      metadata: { site: { settings: step.settings } },
                    },
                  }),
                };
                break;
              default:
                throw new Error(`unknown op ${step.op}`);
            }
          } catch (e) {
            if (!e || !e.code || e.code === "ERR_ASSERTION") {
              throw e;
            }
            error = e.code;
          }
          assert.equal(error, expect.error || null, where);
          for (const key of Object.keys(expect)) {
            if (key !== "error") {
              assert.deepEqual(answer[key], expect[key], `${where}: ${key}`);
            }
          }
        }
      } finally {
        HAXCMS.configDirectory = savedConfigDirectory;
        fs.rmSync(base, { recursive: true, force: true });
      }
    });
  }
});
