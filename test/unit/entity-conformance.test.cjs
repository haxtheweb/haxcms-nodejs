// Entity storage conformance (haxtheweb/issues#3447, #3055 Phase 4).
//
// test/conformance/ is this repo's copy of the cases in
// https://github.com/haxtheweb/json-outline-schema/tree/master/conformance/entities
// and schema/entity-registry.schema.json. haxcms-php runs the same cases
// (tests/conformance/, EntityConformanceTest.php); a case id names the same
// behavior in both backends.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const yaml = require("js-yaml");
const Ajv2020 = require("ajv/dist/2020");

const { resolveStorage } = require("../../src/lib/storageResolver.js");
const ConfigStorage = require("../../src/lib/ConfigStorage.js");
const JosIndexStorage = require("../../src/lib/JosIndexStorage.js");
const { ItemStorage } = require("../../src/lib/ReadOnlyStorage.js");
const { queryRecords } = require("../../src/lib/entityQuery.js");
const entityRecordsRequest = require("../../src/lib/entityRecordsRequest.js");
const EntityRegistry = require("../../src/lib/EntityRegistry.js");
const {
  regionsForPage,
  regionOrphans,
  movePageRegions,
} = require("../../src/lib/regions.js");
// Express's own query parser, the one that parses a request's address
const parseAddressQuery =
  require("express/lib/utils").compileQueryParser("extended");
const EntityDefinition = require("../../src/lib/EntityDefinition.js");
const {
  transaction,
  systemTransaction,
  lockPathFor,
  systemLockPathFor,
} = require("../../src/lib/siteWriteLock.js");
const LOCK_MODULE = path.join(
  __dirname,
  "..",
  "..",
  "src",
  "lib",
  "siteWriteLock.js",
);

const CASES = path.join(__dirname, "..", "conformance");
const readCases = (name) =>
  JSON.parse(
    fs.readFileSync(path.join(CASES, "entities", `${name}.json`), "utf8"),
  );
const SITE_UUID = "3c2f6a1e-8b7d-4e55-9f0a-5d1b2c3e4f60";

// a fresh {system} and {site} for one case
function makeRoots({ systemInsideSite = false, siteUuid = SITE_UUID } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hax-entity-conf-"));
  const siteDirectory = path.join(base, "sites", "demo");
  fs.mkdirSync(siteDirectory, { recursive: true });
  const system = systemInsideSite
    ? path.join(siteDirectory, "_private")
    : path.join(base, "_config");
  fs.mkdirSync(system, { recursive: true });
  const site = { siteDirectory, manifest: { id: siteUuid } };
  const otherSite = {
    siteDirectory: path.join(base, "sites", "demo-copy"),
    manifest: { id: siteUuid },
  };
  const fill = (template) =>
    template
      .split("{system}")
      .join(system)
      .split("{site}")
      .join(siteDirectory)
      .split("{siteUuid}")
      .join(siteUuid);
  return {
    base,
    system,
    siteDirectory,
    site,
    otherSite,
    fill,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

// list every file under the site folder, relative
function siteFiles(dir, prefix = "") {
  let out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix + entry.name;
    if (entry.isDirectory())
      out = out.concat(siteFiles(path.join(dir, entry.name), `${rel}/`));
    else out.push(rel);
  }
  return out;
}

// a separate process that takes the lock the way a second haxcms-nodejs
// would, and holds it until it is killed
function holdLockElsewhere(roots, which) {
  const lockPath =
    which === "system"
      ? systemLockPathFor({ systemDirectory: roots.system })
      : lockPathFor(roots.site, { systemDirectory: roots.system });
  const script = `
    const lock = require(${JSON.stringify(LOCK_MODULE)});
    const options = { systemDirectory: ${JSON.stringify(roots.system)} };
    const forever = () => new Promise(() => setInterval(() => {}, 1000));
    if (${JSON.stringify(which === "system")}) lock.systemTransaction(forever, options);
    else lock.transaction(${JSON.stringify(roots.site)}, forever, options);
  `;
  const child = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const wait = () => {
      if (fs.existsSync(lockPath)) return resolve(child);
      if (Date.now() > deadline)
        return reject(new Error("child never took the lock"));
      setTimeout(wait, 20);
    };
    wait();
  });
}

// a lock file nobody holds any more
function leaveLock(lockPath, step) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const owners = {
    // a pid that cannot be running
    gone: "2147483646 0123456789abcdef",
    "earlier-self": `${process.pid} 0123456789abcdef`,
    running: `${process.ppid} 0123456789abcdef`,
  };
  fs.writeFileSync(lockPath, owners[step.owner]);
  if (step.ageSeconds) {
    const then = new Date(Date.now() - step.ageSeconds * 1000);
    fs.utimesSync(lockPath, then, then);
  }
}

const merge = (step) => (current) =>
  Object.assign({}, current === null ? {} : current, step.merge);

describe("conformance: entities.yaml follows the registry schema", () => {
  test("src/lib/entities.yaml", () => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    const validate = ajv.compile(
      JSON.parse(
        fs.readFileSync(
          path.join(CASES, "entity-registry.schema.json"),
          "utf8",
        ),
      ),
    );
    const registry = yaml.load(
      fs.readFileSync(
        path.join(__dirname, "..", "..", "src", "lib", "entities.yaml"),
        "utf8",
      ),
    );
    assert.ok(validate(registry), JSON.stringify(validate.errors));
    // two config entities never share a scope and location
    const places = new Set();
    for (const entity of Object.values(registry.entities)) {
      const storage = entity.storage;
      if (storage.type !== "config" || storage.source) continue;
      const place = `${storage.scope}:${storage.location}`;
      assert.ok(!places.has(place), `two config entities share ${place}`);
      places.add(place);
    }
  });
});

describe("conformance: storage resolver", () => {
  for (const c of readCases("resolver").cases) {
    test(`${c.id} ${c.title}`, () => {
      const roots = makeRoots({
        systemInsideSite: !!c.systemInsideSite,
        siteUuid: Object.prototype.hasOwnProperty.call(c, "siteUuid")
          ? c.siteUuid
          : SITE_UUID,
      });
      try {
        const context = {
          systemDirectory: roots.system,
          site: c.withSite ? roots.site : null,
        };
        if (c.expect.error) {
          assert.throws(
            () => resolveStorage(c.scope, context),
            (e) => e.code === c.expect.error,
          );
        } else {
          const resolved = resolveStorage(c.scope, context);
          assert.equal(resolved.directory, roots.fill(c.expect.directory));
          assert.equal(resolved.public, c.expect.public);
        }
      } finally {
        roots.cleanup();
      }
    });
  }
});

for (const caseFile of ["config", "document"])
  describe(`conformance: config entities (${caseFile}.json)`, () => {
    const doc = readCases(caseFile);
    for (const c of doc.cases) {
      test(`${c.id} ${c.title}`, async (t) => {
        if ((c.secret || c.modes) && process.platform === "win32") {
          t.skip("file modes are not kept on Windows");
          return;
        }
        if (c.links && process.platform === "win32") {
          t.skip("making a link needs a privilege on Windows");
          return;
        }
        const roots = makeRoots();
        const entry = JSON.parse(
          JSON.stringify(c.pattern ? doc.patternDefinition : doc.definition),
        );
        if (c.scope) {
          entry.scope = c.scope;
          entry.storage.scope = c.scope;
        }
        if (c.secret) entry.storage.secret = true;
        const storageFor = (site) =>
          new ConfigStorage(new EntityDefinition(entry), {
            systemDirectory: roots.system,
            site,
          });
        const storages = {
          site: storageFor(roots.site),
          // a second site folder that carries the same id
          otherSite: storageFor(roots.otherSite),
        };
        for (const upgrade of c.upgrades || []) {
          ConfigStorage.registerUpgrade(entry.type, upgrade.from, (document) =>
            Object.assign({}, document, upgrade.set),
          );
        }
        try {
          for (const step of c.steps) {
            const expect = step.expect || {};
            const scoped = step.scope ? { scope: step.scope } : {};
            const storage = storages[step.as || "site"];
            const run = async () => {
              switch (step.op) {
                case "save":
                  return storage.write(
                    step.key,
                    step.fill
                      ? Object.assign({}, step.value, {
                          [step.fill.field]: "x".repeat(step.fill.length),
                        })
                      : step.value,
                    scoped,
                  );
                case "load":
                  return storage.read(step.key, scoped);
                case "delete":
                  return storage.remove(step.key, scoped);
                case "update":
                  return storage.update(step.key, merge(step), scoped);
                case "resave":
                  return storage.write(
                    step.key,
                    storage.read(step.key, scoped),
                    scoped,
                  );
                case "list":
                  return storage
                    .list(scoped)
                    .map((entity) => entity.get(storage.primaryKey));
                default:
                  return undefined;
              }
            };
            if (expect.error) {
              await assert.rejects(
                async () => run(),
                (e) => e.code === expect.error,
              );
              continue;
            }
            if (step.op === "readFile") {
              assert.equal(
                fs.readFileSync(roots.fill(step.path), "utf8"),
                expect.bytes,
              );
            } else if (step.op === "writeFile") {
              fs.mkdirSync(path.dirname(roots.fill(step.path)), {
                recursive: true,
              });
              fs.writeFileSync(roots.fill(step.path), step.bytes);
            } else if (step.op === "symlink") {
              fs.mkdirSync(path.dirname(roots.fill(step.path)), {
                recursive: true,
              });
              fs.symlinkSync(roots.fill(step.target), roots.fill(step.path));
            } else if (step.op === "renameSite") {
              fs.renameSync(roots.siteDirectory, roots.otherSite.siteDirectory);
            } else if (step.op === "fileExists") {
              assert.equal(fs.existsSync(roots.fill(step.path)), expect.exists);
            } else if (step.op === "listDir") {
              assert.deepEqual(
                fs.readdirSync(roots.fill(step.path)).sort(),
                expect.names,
              );
            } else if (step.op === "fileMode") {
              assert.equal(
                (fs.statSync(roots.fill(step.path)).mode & 0o777)
                  .toString(8)
                  .padStart(4, "0"),
                expect.mode,
              );
            } else if (step.op === "siteFolderHasNo") {
              assert.ok(
                !siteFiles(roots.siteDirectory).some((f) =>
                  f.endsWith(step.path),
                ),
                `${step.path} is under the site folder`,
              );
            } else {
              const result = await run();
              if (Object.prototype.hasOwnProperty.call(expect, "value"))
                assert.deepEqual(result, expect.value);
              if (expect.keys) assert.deepEqual(result, expect.keys);
            }
          }
        } finally {
          ConfigStorage.clearUpgrades(entry.type);
          roots.cleanup();
        }
      });
    }
  });

describe("conformance: site write lock", () => {
  const doc = readCases("lock");
  const configDoc = readCases("config");
  for (const c of doc.cases) {
    test(`${c.id} ${c.title}`, async () => {
      const roots = makeRoots();
      const options = {
        systemDirectory: roots.system,
        timeoutMs: c.timeoutMs || 2000,
      };
      const children = [];
      try {
        assert.equal(
          lockPathFor(roots.site, options),
          roots.fill(doc.lockFile),
        );
        assert.equal(
          systemLockPathFor(options),
          roots.fill(doc.systemLockFile),
        );
        for (const step of c.steps) {
          const expect = step.expect || {};
          let run;
          if (step.op === "holdLockElsewhere") {
            children.push(await holdLockElsewhere(roots, step.lock));
            continue;
          } else if (step.op === "leaveLock") {
            leaveLock(lockPathFor(roots.site, options), step);
            continue;
          } else if (step.op === "transaction") {
            run = () => transaction(roots.site, () => true, options);
          } else if (step.op === "nestedTransaction") {
            run = () =>
              transaction(
                roots.site,
                () => transaction(roots.site, () => true, options),
                options,
              );
          } else if (step.op === "transactionThrows") {
            run = () =>
              transaction(
                roots.site,
                () => {
                  const e = new Error("work failed");
                  e.code = "work-failed";
                  throw e;
                },
                options,
              );
          } else if (step.op === "configSave" || step.op === "configUpdate") {
            const entry = JSON.parse(JSON.stringify(configDoc.definition));
            entry.scope = step.scope;
            entry.storage.scope = step.scope;
            const storage = new ConfigStorage(new EntityDefinition(entry), {
              systemDirectory: roots.system,
              site: roots.site,
              lockTimeoutMs: step.timeoutMs,
            });
            run =
              step.op === "configUpdate"
                ? () => storage.update(step.key, merge(step))
                : () => storage.write(step.key, step.value);
          } else if (step.op === "siteFolderHasNo") {
            assert.ok(
              !siteFiles(roots.siteDirectory).some((f) =>
                f.endsWith(step.path),
              ),
            );
            continue;
          }
          if (expect.error) {
            await assert.rejects(run, (e) => e.code === expect.error);
          } else {
            assert.equal(await run(), expect.ran);
          }
        }
      } finally {
        for (const child of children) child.kill();
        roots.cleanup();
      }
    });
  }

  test("the lock file is gone after the work", async () => {
    const roots = makeRoots();
    try {
      const options = { systemDirectory: roots.system, timeoutMs: 2000 };
      assert.equal(await transaction(roots.site, () => true, options), true);
      assert.equal(fs.existsSync(lockPathFor(roots.site, options)), false);
      assert.equal(await systemTransaction(() => true, options), true);
      assert.equal(fs.existsSync(systemLockPathFor(options)), false);
    } finally {
      roots.cleanup();
    }
  });

  // several processes that all find the same lock left behind: only one
  // takes it over, the rest wait for that one
  test("writers that find a lock left behind are never inside it together", async () => {
    for (let round = 0; round < 6; round++) {
      const roots = makeRoots();
      try {
        const options = { systemDirectory: roots.system };
        const log = path.join(roots.base, "log");
        leaveLock(lockPathFor(roots.site, options), { owner: "gone" });
        const startAt = Date.now() + 400;
        const script = `
          const fs = require("fs");
          const lock = require(${JSON.stringify(LOCK_MODULE)});
          while (Date.now() < ${startAt}) {}
          lock.transaction(${JSON.stringify(roots.site)}, async () => {
            fs.appendFileSync(${JSON.stringify(log)}, "in\\n");
            await new Promise((r) => setTimeout(r, 15));
            fs.appendFileSync(${JSON.stringify(log)}, "out\\n");
          }, { systemDirectory: ${JSON.stringify(roots.system)} });
        `;
        const codes = await Promise.all(
          [1, 2, 3, 4, 5, 6].map(
            () =>
              new Promise((resolve) =>
                spawn(process.execPath, ["-e", script], {
                  stdio: "ignore",
                }).on("exit", resolve),
              ),
          ),
        );
        assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
        const lines = fs.readFileSync(log, "utf8").trim().split("\n");
        assert.equal(lines.length, 12);
        lines.forEach((line, i) =>
          assert.equal(line, i % 2 === 0 ? "in" : "out", lines.join(" ")),
        );
      } finally {
        roots.cleanup();
      }
    }
  });

  test("a process ends as soon as its write is done", async () => {
    const roots = makeRoots();
    try {
      const script = `
        const lock = require(${JSON.stringify(LOCK_MODULE)});
        lock.transaction(${JSON.stringify(roots.site)}, () => true, {
          systemDirectory: ${JSON.stringify(roots.system)},
        });
      `;
      const started = Date.now();
      const code = await new Promise((resolve) =>
        spawn(process.execPath, ["-e", script], { stdio: "ignore" }).on(
          "exit",
          resolve,
        ),
      );
      assert.equal(code, 0);
      assert.ok(Date.now() - started < 5000, "the process kept running");
    } finally {
      roots.cleanup();
    }
  });

  test("writers in one process run one at a time", async () => {
    const roots = makeRoots();
    try {
      const options = { systemDirectory: roots.system };
      let inside = 0;
      let most = 0;
      const work = async () => {
        inside++;
        most = Math.max(most, inside);
        await new Promise((r) => setTimeout(r, 10));
        inside--;
      };
      await Promise.all(
        [1, 2, 3, 4].map(() => transaction(roots.site, work, options)),
      );
      assert.equal(most, 1);
    } finally {
      roots.cleanup();
    }
  });
});

describe("public means safe to publish, not served raw", () => {
  test("the managed site .htaccess answers 404 for any _config path", () => {
    const htaccess = fs.readFileSync(
      path.join(
        __dirname,
        "..",
        "..",
        "src",
        "boilerplate",
        "site",
        ".htaccess",
      ),
      "utf8",
    );
    assert.ok(htaccess.includes('RewriteRule "(^|/)_config(/|$)" - [R=404,L]'));
  });
});

describe("conformance: JOS index entities (jos-index.json)", () => {
  const doc = readCases("jos-index");
  for (const c of doc.cases) {
    test(`${c.id} ${c.title}`, async (t) => {
      if (c.links && process.platform === "win32") {
        t.skip("making a link needs a privilege on Windows");
        return;
      }
      const roots = makeRoots();
      const storage = new JosIndexStorage(
        new EntityDefinition(JSON.parse(JSON.stringify(doc.definition))),
        { systemDirectory: roots.system, site: roots.site },
      );
      const indexFile = (scope) =>
        roots.fill(
          scope === "user"
            ? "{system}/user/entities/conformance-indexs.json"
            : "{site}/_config/entities/conformance-indexs.json",
        );
      try {
        for (const step of c.steps) {
          const expect = step.expect || {};
          const scoped = step.scope ? { scope: step.scope } : {};
          const run = async () => {
            switch (step.op) {
              case "save": {
                const record = Object.assign({}, step.record);
                if (step.fillContent) {
                  record.content = "x".repeat(step.fillContent);
                }
                return storage.put(
                  record,
                  step.create
                    ? Object.assign({ create: true }, scoped)
                    : scoped,
                );
              }
              case "load":
                return storage.get(step.key, scoped);
              case "delete":
                return storage.remove(step.key, scoped);
              case "list":
                return storage.query({ limit: 500 }, scoped).items;
              case "listRecords":
                return storage.query({}, scoped).items;
              default:
                return undefined;
            }
          };
          if (expect.error || expect.errorAny) {
            await assert.rejects(
              async () => run(),
              (e) => !!expect.errorAny || e.code === expect.error,
            );
            continue;
          }
          if (step.op === "armFailure") {
            // the next index write fails, after the HTML is written
            storage.writeIndex = () => {
              throw Object.assign(new Error("injected"), { code: "EIO" });
            };
          } else if (step.op === "readFile") {
            assert.equal(
              fs.readFileSync(roots.fill(step.path), "utf8"),
              expect.bytes,
            );
          } else if (step.op === "writeFile") {
            fs.mkdirSync(path.dirname(roots.fill(step.path)), {
              recursive: true,
            });
            fs.writeFileSync(roots.fill(step.path), step.bytes);
          } else if (step.op === "removeFile") {
            fs.unlinkSync(roots.fill(step.path));
          } else if (step.op === "symlink") {
            fs.mkdirSync(path.dirname(roots.fill(step.path)), {
              recursive: true,
            });
            fs.symlinkSync(roots.fill(step.target), roots.fill(step.path));
          } else if (step.op === "fileExists") {
            assert.equal(fs.existsSync(roots.fill(step.path)), expect.exists);
          } else if (step.op === "listDir") {
            assert.deepEqual(
              fs.readdirSync(roots.fill(step.path)).sort(),
              expect.names,
            );
          } else if (step.op === "siteFolderHasNo") {
            assert.ok(
              !siteFiles(roots.siteDirectory).some((f) =>
                f.endsWith(step.path),
              ),
              `${step.path} is under the site folder`,
            );
          } else if (step.op === "indexIds") {
            const parsed = JSON.parse(
              fs.readFileSync(indexFile(step.scope), "utf8"),
            );
            assert.deepEqual(
              parsed.items.map((item) => item.id),
              expect.keys,
            );
          } else {
            const result = await run();
            if (Object.prototype.hasOwnProperty.call(expect, "value"))
              assert.deepEqual(result, expect.value);
            if (expect.record) assert.deepEqual(result, expect.record);
            if (expect.keys)
              assert.deepEqual(
                result.map((r) => r.id),
                expect.keys,
              );
            if (expect.count !== undefined)
              assert.equal(result.length, expect.count);
            if (expect.records) assert.deepEqual(result, expect.records);
            if (expect.idPattern)
              assert.match(result.id, new RegExp(expect.idPattern));
            for (const field of ["title", "content"]) {
              if (Object.prototype.hasOwnProperty.call(expect, field))
                assert.equal(result[field], expect[field]);
            }
            for (const text of expect.contentHas || [])
              assert.ok(result.content.includes(text), `content has ${text}`);
            for (const text of expect.contentHasNo || [])
              assert.ok(
                !result.content.includes(text),
                `content has no ${text}`,
              );
          }
        }
      } finally {
        roots.cleanup();
      }
    });
  }
});

// the definition for one step: definitionChanges merged in, storage one
// level down
function changedDefinition(base, changes) {
  const out = JSON.parse(JSON.stringify(base));
  for (const [name, value] of Object.entries(changes || {})) {
    if (name === "storage") Object.assign(out.storage, value);
    else out[name] = value;
  }
  return out;
}

// the subset of actual that expected names, compared deeply
function assertHas(actual, expected, label) {
  for (const [name, value] of Object.entries(expected)) {
    assert.deepEqual(actual[name], value, `${label}.${name}`);
  }
}

describe("conformance: entity routes (routes.json)", () => {
  const doc = readCases("routes");
  for (const c of doc.cases) {
    test(`${c.id} ${c.title}`, async () => {
      const roots = makeRoots();
      let holder = null;
      try {
        if (c.holdLock) holder = await holdLockElsewhere(roots, c.holdLock);
        for (const step of c.steps) {
          const expect = step.expect || {};
          if (step.op === "fileExists") {
            assert.equal(fs.existsSync(roots.fill(step.path)), expect.exists);
            continue;
          }
          if (step.op === "readFile") {
            const bytes = fs.readFileSync(roots.fill(step.path), "utf8");
            for (const text of expect.hasNo || [])
              assert.ok(!bytes.includes(text), `file has no ${text}`);
            continue;
          }
          const definition = new EntityDefinition(
            changedDefinition(doc.definition, step.definitionChanges),
          );
          let body = step.body;
          if (step.fillContent) {
            body = Object.assign({}, body, {
              content: "x".repeat(step.fillContent),
            });
          }
          // the address query, parsed as Express parses a request's
          const query = step.query ? parseAddressQuery(step.query) : {};
          const result = await entityRecordsRequest(
            definition,
            {
              method: step.method,
              key: step.key === undefined ? null : step.key,
              query,
              body,
              caller: step.caller,
            },
            Object.assign(
              {
                site: roots.site,
                systemDirectory: roots.system,
                lockTimeoutMs: c.holdLock ? 300 : undefined,
              },
              c.context || {},
            ),
          );
          const label = `${step.method} ${step.key || ""}`;
          assert.equal(
            result.status,
            expect.status,
            `${label}: ${JSON.stringify(result.data)}`,
          );
          if (expect.data) assert.deepEqual(result.data, expect.data, label);
          if (expect.dataHas) assertHas(result.data, expect.dataHas, label);
          if (expect.reason) assert.equal(result.data.reason, expect.reason);
          if (expect.idPattern)
            assert.match(result.data.id, new RegExp(expect.idPattern));
          if (expect.retryAfter)
            assert.equal(result.retryAfter, expect.retryAfter);
          for (const text of expect.contentHas || [])
            assert.ok(
              result.data.content.includes(text),
              `content has ${text}`,
            );
          for (const text of expect.contentHasNo || [])
            assert.ok(
              !result.data.content.includes(text),
              `content has no ${text}`,
            );
        }
      } finally {
        if (holder) holder.kill();
        roots.cleanup();
      }
    });
  }
});

describe("conformance: regions on a page (regions.json)", () => {
  const doc = readCases("regions");
  const ids = (byName) =>
    Object.fromEntries(
      Object.entries(byName).map(([name, records]) => [
        name,
        records.map((r) => r.id),
      ]),
    );
  for (const c of doc.cases) {
    test(`${c.id} ${c.title}`, async () => {
      if (c.kind === "resolve") {
        assert.deepEqual(
          ids(regionsForPage(doc.records, doc.items, c.page)),
          c.expect,
        );
        return;
      }
      if (c.kind === "orphans") {
        assert.deepEqual(regionOrphans(doc.records, doc.items), c.expect);
        return;
      }
      const roots = makeRoots();
      try {
        const manifest = {
          metadata: { theme: {} },
          items: JSON.parse(JSON.stringify(doc.migrateItems)),
        };
        if (c.themeRegions !== null) {
          manifest.metadata.theme.regions = JSON.parse(
            JSON.stringify(c.themeRegions),
          );
        }
        const siteJson = path.join(roots.siteDirectory, "site.json");
        const before = `${JSON.stringify(manifest, null, 2)}\n`;
        fs.writeFileSync(siteJson, before);
        for (const [id, html] of Object.entries(doc.migratePages)) {
          const item = manifest.items.find((i) => i.id === id);
          const file = path.join(roots.siteDirectory, item.location);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, html);
        }
        const storage = new JosIndexStorage(
          new EntityRegistry(roots.site).getDefinition("region"),
          { site: roots.site, systemDirectory: roots.system },
        );
        if (c.failIndexWrite) {
          storage.writeIndex = () => {
            throw Object.assign(new Error("injected"), { code: "EIO" });
          };
        }
        const site = {
          manifest,
          readPage: (item) =>
            fs.readFileSync(
              path.join(roots.siteDirectory, item.location),
              "utf8",
            ),
          saveManifest: () =>
            fs.writeFileSync(
              siteJson,
              `${JSON.stringify(manifest, null, 2)}\n`,
            ),
        };
        const regionsDir = path.join(roots.siteDirectory, "_config");
        if (c.expect.error) {
          await assert.rejects(() => movePageRegions(site, storage));
          assert.equal(fs.readFileSync(siteJson, "utf8"), before);
          return;
        }
        await movePageRegions(site, storage);
        if (c.expect.untouched) {
          assert.equal(fs.readFileSync(siteJson, "utf8"), before);
          assert.equal(fs.existsSync(regionsDir), false);
          return;
        }
        const stored = storage
          .readIndex("site")
          .map((record) => storage.get(record.id, { scope: "site" }));
        assert.deepEqual(stored, c.expect.records);
        const saved = JSON.parse(fs.readFileSync(siteJson, "utf8"));
        for (const [id, metadata] of Object.entries(c.expect.itemMetadata)) {
          assert.deepEqual(
            saved.items.find((i) => i.id === id).metadata,
            metadata,
            id,
          );
        }
        assert.deepEqual(saved.metadata.theme.regions, c.expect.themeRegions);
      } finally {
        roots.cleanup();
      }
    });
  }
});

describe("conformance: the shared query (query.json)", () => {
  const doc = readCases("query");
  const recordsFor = (c) =>
    c.records === "many"
      ? Array.from({ length: doc.manyRecords.count }, (_, i) => ({
          id: `${doc.manyRecords.idPrefix}${String(i).padStart(2, "0")}`,
          title: `Many ${i}`,
          order: 0,
          metadata: {},
        }))
      : JSON.parse(JSON.stringify(doc.records));
  const check = (c, answer) => {
    if (c.expect.ids)
      assert.deepEqual(
        answer.items.map((r) => r.id),
        c.expect.ids,
      );
    if (c.expect.total !== undefined)
      assert.equal(answer.total, c.expect.total);
    if (c.expect.count !== undefined)
      assert.equal(answer.items.length, c.expect.count);
    if (c.expect.first) assert.deepEqual(answer.items[0], c.expect.first);
  };
  // the same cases through the query function, a jos.index list and the
  // item list, so the three answer alike
  const definitionFor = (storageType) =>
    new EntityDefinition({
      type: "conformance-query",
      scope: "site",
      description: "query cases",
      primaryKey: doc.fields.primaryKey,
      storage:
        storageType === "jos.index"
          ? {
              type: "jos.index",
              enabled: true,
              scope: "site",
              location: "q/{key}.html",
            }
          : { type: "jos.items", enabled: true, scope: "site" },
      supportedOperations: ["load", "list"],
      filterableFields: doc.fields.filterableFields,
      sortableFields: doc.fields.sortableFields,
      selectableFields: doc.fields.selectableFields,
      auth: "internal",
      enabled: true,
    });
  for (const via of ["function", "jos.index", "item"]) {
    for (const c of doc.cases) {
      test(`${c.id} (${via}) ${c.title}`, async () => {
        const records = recordsFor(c);
        const roots = makeRoots();
        try {
          let answer;
          const ask = async () => {
            if (via === "function")
              return queryRecords(records, c.query, doc.fields);
            if (via === "item") {
              const storage = new ItemStorage(definitionFor("jos.items"), {
                site: { manifest: { items: records } },
              });
              return storage.query(c.query);
            }
            const storage = new JosIndexStorage(definitionFor("jos.index"), {
              systemDirectory: roots.system,
              site: roots.site,
            });
            for (const record of records) {
              await storage.put(
                {
                  id: record.id,
                  title: record.title,
                  order: record.order,
                  metadata: record.metadata,
                },
                {},
              );
            }
            return storage.query(c.query);
          };
          if (c.expect.error) {
            await assert.rejects(
              async () => ask(),
              (e) => e.code === c.expect.error,
            );
            return;
          }
          answer = await ask();
          check(c, answer);
        } finally {
          roots.cleanup();
        }
      });
    }
  }
});

describe("conformance: theme settings (theme-settings.json)", () => {
  const doc = readCases("theme-settings");
  const themeSettingsForm = require("../../src/lib/themeSettingsForm.js");
  const fields = themeSettingsForm.keptFields(doc.form);
  // {"$repeat": s, "times": n} is s repeated n times
  const expand = (value) => {
    if (Array.isArray(value)) {
      return value.map(expand);
    }
    if (value && typeof value === "object") {
      if (typeof value.$repeat === "string") {
        return value.$repeat.repeat(value.times);
      }
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, expand(v)]),
      );
    }
    return value;
  };
  for (const c of doc.cases) {
    test(`${c.id} ${c.title}`, async () => {
      if (c.kind === "form") {
        assert.deepEqual(
          fields.map((f) => f.property),
          c.expect.properties,
        );
        return;
      }
      if (c.kind === "schema") {
        assert.deepEqual(
          themeSettingsForm.valueSchema(fields),
          c.expect.valueSchema,
        );
        return;
      }
      if (c.kind === "location") {
        const where = themeSettingsForm.formLocation(c.registry, c.site);
        assert.deepEqual(where, c.expect.none ? null : c.expect);
        return;
      }
      const roots = makeRoots();
      try {
        const storage = themeSettingsForm.storageFor(roots.site, {
          systemDirectory: roots.system,
        });
        const file = path.join(
          roots.siteDirectory,
          "_config",
          "themes",
          "geo-theme.json",
        );
        const before =
          c.saved === null ? null : `${JSON.stringify(c.saved, null, 2)}\n`;
        if (before !== null) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, before);
        }
        const form = { element: "geo-theme", fields, defaults: doc.defaults };
        if (c.kind === "view") {
          const view = await themeSettingsForm.readView(storage, form);
          assert.deepEqual(view.values, c.expect.values);
          assert.equal(view.saved, c.expect.saved);
          return;
        }
        let refused = null;
        try {
          await themeSettingsForm.save(storage, form, expand(c.submitted));
        } catch (e) {
          if (!e || e.name !== "ConfigStorageError") {
            throw e;
          }
          refused = e.code;
        }
        if (typeof c.expect.file === "string") {
          assert.equal(refused, null);
          assert.equal(fs.readFileSync(file, "utf8"), c.expect.file);
          return;
        }
        assert.equal(refused, c.expect.refused);
        if (refused) {
          assert.equal(
            fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null,
            before,
          );
        }
      } finally {
        roots.cleanup();
      }
    });
  }
});

describe("conformance: Kits carry site config (kits.json)", () => {
  const doc = readCases("kits");
  const {
    collectKitConfig,
    applyKitConfig,
  } = require("../../src/lib/kitConfig.js");
  const EntityRegistryForKits = require("../../src/lib/EntityRegistry.js");
  const JosIndexStorageForKits = require("../../src/lib/JosIndexStorage.js");
  const themeSettingsFormForKits = require("../../src/lib/themeSettingsForm.js");
  const jos = (roots, type) =>
    new JosIndexStorageForKits(
      new EntityRegistryForKits(roots.site).getDefinition(type),
      { site: roots.site, systemDirectory: roots.system },
    );
  for (const c of doc.cases) {
    test(`${c.id} ${c.title}`, async () => {
      const roots = makeRoots();
      try {
        const context = { systemDirectory: roots.system };
        if (c.kind === "collect") {
          roots.site.manifest.metadata = { theme: { element: c.site.theme } };
          for (const r of c.site.regions) {
            await jos(roots, "region").put(r, { scope: "site" });
          }
          for (const r of c.site.templates) {
            await jos(roots, "template").put(r, { scope: "site" });
          }
          for (const r of c.site.userTemplates) {
            await jos(roots, "template").put(r, { scope: "user" });
          }
          for (const [element, saved] of Object.entries(c.site.themeSettings)) {
            const file = path.join(
              roots.siteDirectory,
              "_config",
              "themes",
              `${element}.json`,
            );
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, `${JSON.stringify(saved, null, 2)}\n`);
          }
          assert.deepEqual(
            collectKitConfig(roots.site, context),
            c.expect.config,
          );
          return;
        }
        // apply: the new site's theme is its own, with the case's form
        const theme = {
          element: c.site.theme,
          path: "./custom/build/custom.es6.js",
        };
        if (c.site.form) {
          theme.settings = "custom/theme-settings.json";
          fs.mkdirSync(path.join(roots.siteDirectory, "custom"), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(roots.siteDirectory, "custom", "theme-settings.json"),
            JSON.stringify(c.site.form),
          );
          fs.writeFileSync(
            path.join(roots.siteDirectory, "custom", "settings.defaults.json"),
            JSON.stringify(c.site.defaults),
          );
        }
        roots.site.manifest.metadata = { theme };
        roots.site.manifest.items = c.site.pages.map((id) => ({ id }));
        const warnings = await applyKitConfig(roots.site, c.config, {
          systemDirectory: roots.system,
          haxcms: { getThemes: () => ({}) },
        });
        assert.deepEqual(warnings, c.expect.warnings);
        assert.deepEqual(
          jos(roots, "region")
            .readIndex("site")
            .map((i) => i.id),
          c.expect.regions,
        );
        assert.deepEqual(
          jos(roots, "template")
            .readIndex("site")
            .map((i) => i.id),
          c.expect.templates,
        );
        for (const [id, text] of Object.entries(
          c.expect.contentExcludes || {},
        )) {
          const record =
            jos(roots, "template").get(id, { scope: "site" }) ||
            jos(roots, "region").get(id, { scope: "site" });
          assert.ok(record.content.indexOf(text) === -1, id);
        }
        const saved = themeSettingsFormForKits
          .storageFor(roots.site, context)
          .read(c.site.theme);
        assert.deepEqual(saved ? saved.values : null, c.expect.themeSettings);
      } finally {
        roots.cleanup();
      }
    });
  }
});
