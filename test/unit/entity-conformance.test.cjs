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
const EntityDefinition = require("../../src/lib/EntityDefinition.js");
const { transaction, lockPathFor } = require("../../src/lib/siteWriteLock.js");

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

// a separate process that holds the lock file (it creates the file with its
// own pid, the way a second haxcms-nodejs would)
function holdLockElsewhere(lockPath) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const child = spawn(
    process.execPath,
    [
      "-e",
      `require('fs').writeFileSync(${JSON.stringify(lockPath)}, String(process.pid), { flag: 'wx' }); setInterval(() => {}, 1000)`,
    ],
    { stdio: "ignore" },
  );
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

describe("conformance: config entities", () => {
  const doc = readCases("config");
  for (const c of doc.cases) {
    test(`${c.id} ${c.title}`, async (t) => {
      if (c.secret && process.platform === "win32") {
        t.skip("file modes are not kept on Windows");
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
      const storage = new ConfigStorage(new EntityDefinition(entry), {
        systemDirectory: roots.system,
        site: roots.site,
      });
      try {
        for (const step of c.steps) {
          const expect = step.expect || {};
          const scoped = step.scope ? { scope: step.scope } : {};
          const run = async () => {
            switch (step.op) {
              case "save":
                return storage.write(step.key, step.value, scoped);
              case "load":
                return storage.read(step.key, scoped);
              case "delete":
                return storage.remove(step.key, scoped);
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
        for (const step of c.steps) {
          const expect = step.expect || {};
          let run;
          if (step.op === "holdLockElsewhere") {
            children.push(
              await holdLockElsewhere(lockPathFor(roots.site, options)),
            );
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
          } else if (step.op === "configSave") {
            const entry = JSON.parse(JSON.stringify(configDoc.definition));
            entry.scope = step.scope;
            entry.storage.scope = step.scope;
            const storage = new ConfigStorage(new EntityDefinition(entry), {
              systemDirectory: roots.system,
              site: roots.site,
              lockTimeoutMs: step.timeoutMs,
            });
            run = () => storage.write(step.key, step.value);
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

  test("a lock left by a process that died is taken over", async () => {
    const roots = makeRoots();
    try {
      const options = { systemDirectory: roots.system, timeoutMs: 2000 };
      const lockPath = lockPathFor(roots.site, options);
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      // a pid that cannot be running
      fs.writeFileSync(lockPath, "2147483646");
      assert.equal(await transaction(roots.site, () => true, options), true);
      assert.equal(fs.existsSync(lockPath), false);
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
