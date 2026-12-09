// Job conformance (haxtheweb/issues#3460).
//
// test/conformance/entities/jobs.json is this repo's copy of
// https://github.com/haxtheweb/json-outline-schema/blob/master/conformance/entities/jobs.json.
// haxcms-php runs the same cases (tests/Unit/JobsConformanceTest.php); a case
// id names the same behavior in both backends. A kind in the file is a script
// of step reports, run here by a runner that reads the script.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const yaml = require("js-yaml");

const jobsModule = require("../../src/lib/jobs.js");

const doc = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "..", "conformance", "entities", "jobs.json"),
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

// every key in expected has the same value in actual
function assertSubset(actual, expected, where) {
  for (const key of Object.keys(expected)) {
    assert.deepEqual(
      actual ? actual[key] : undefined,
      expected[key],
      `${where}: ${key}`,
    );
  }
}

describe("conformance: jobs", () => {
  test("limits match the cases", () => {
    assert.deepEqual({ ...jobsModule.LIMITS }, doc.limits);
  });

  for (const c of doc.cases) {
    test(`${c.id} ${c.title}`, async () => {
      const system = fs.mkdtempSync(path.join(os.tmpdir(), "hax-jobs-conf-"));
      let clock = Date.parse(doc.start);
      const jobs = jobsModule.createJobs({
        systemDirectory: system,
        now: () => clock,
        log: () => {},
      });
      for (const [name, kind] of Object.entries(doc.kinds)) {
        jobsModule.registerKind(name, {
          steps: kind.steps,
          timeLimitSeconds: kind.timeLimitSeconds,
          run: async (input, ctx) => {
            for (const line of kind.script) {
              if (line.step) {
                await ctx.step(line.step, line.progress || null);
              } else if (line.elapse) {
                clock += line.elapse * 1000;
              } else if (line.fail) {
                throw new jobsModule.JobError(line.fail);
              } else if (line.crash) {
                throw new Error(line.crash);
              } else if (line.result) {
                return line.result;
              }
            }
            return {};
          },
        });
      }
      const ids = {};
      const aliasOf = (id) =>
        Object.keys(ids).find((alias) => ids[alias] === id) || id;
      const expand = (p) => p.split("{system}").join(system);
      try {
        for (const [index, step] of c.steps.entries()) {
          const where = `${c.id} step ${index + 1} (${step.op})`;
          const expect = step.expect || {};
          let answer;
          let error = null;
          try {
            switch (step.op) {
              case "definitionMatches": {
                const yamlDoc = yaml.load(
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
                    JSON.stringify(sorted(yamlDoc.entities.job)) ===
                    JSON.stringify(sorted(doc.definition)),
                };
                break;
              }
              case "start":
                answer = await jobs.start(
                  step.kind,
                  step.input || {},
                  step.owner,
                );
                if (step.as) {
                  ids[step.as] = answer.job.id;
                }
                break;
              case "run":
                answer = await jobs.run(ids[step.job]);
                break;
              case "step":
                try {
                  await jobs.step(
                    ids[step.job],
                    step.step,
                    step.progress || null,
                  );
                } catch (e) {
                  if (e && e.code) {
                    throw e;
                  }
                }
                answer = {};
                break;
              case "get":
                answer = await jobs.get(ids[step.job], step.owner);
                break;
              case "getId":
                answer = await jobs.get(step.id, step.owner);
                break;
              case "list":
                answer = await jobs.list(step.owner);
                break;
              case "cancel":
                answer = await jobs.cancel(ids[step.job], step.owner);
                break;
              case "clock":
                clock += step.advanceSeconds * 1000;
                answer = {};
                break;
              case "readRecord":
                answer = { record: jobs.readRecord(ids[step.job]) };
                break;
              case "listDir": {
                let names = [];
                try {
                  names = fs
                    .readdirSync(expand(step.path))
                    .filter((name) => !name.startsWith("."))
                    .sort();
                } catch {
                  names = [];
                }
                answer = { names };
                break;
              }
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
          if (expect.idPattern) {
            assert.match(answer.job.id, new RegExp(expect.idPattern), where);
          }
          if (expect.job) {
            assertSubset(answer.job, expect.job, where);
          }
          if (expect.record) {
            assertSubset(answer.record, expect.record, where);
          }
          if (expect.keys) {
            assert.deepEqual(
              Object.keys(answer.job).sort(),
              expect.keys,
              where,
            );
          }
          if (expect.next) {
            assert.deepEqual(answer.next.map(aliasOf), expect.next, where);
          }
          if (expect.jobs) {
            assert.deepEqual(
              answer.jobs.map((job) => aliasOf(job.id)),
              expect.jobs,
              where,
            );
          }
          if (expect.names) {
            assert.deepEqual(answer.names, expect.names, where);
          }
          if (Object.prototype.hasOwnProperty.call(expect, "matches")) {
            assert.equal(answer.matches, expect.matches, where);
          }
        }
      } finally {
        for (const name of Object.keys(doc.kinds)) {
          jobsModule.unregisterKind(name);
        }
        fs.rmSync(system, { recursive: true, force: true });
      }
    });
  }
});
