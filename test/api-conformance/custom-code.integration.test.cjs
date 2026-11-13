const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { fork, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { once } = require("node:events");
const lockfile = require("proper-lockfile");
const YAML = require("js-yaml");
const Ajv = require("ajv");
const addFormats = require("ajv-formats");
const { issueNonce } = require("../../src/lib/customCodeAuthorization.js");

const REPO = path.resolve(__dirname, "../..");
const password = "installation-owner-password";
const secondaryPassword = "second-account-password";
function hash(value) {
  const salt = crypto.randomBytes(16);
  return (
    "scrypt$" +
    salt.toString("hex") +
    "$" +
    crypto.scryptSync(value, salt, 32, { N: 16384, r: 8, p: 1 }).toString("hex")
  );
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test(
  "user-wide custom code: real HAX login, isolation, HTTP contract, storage and delivery",
  { timeout: 120000 },
  async (t) => {
    const temporary = await fs.mkdtemp(
      path.join(os.tmpdir(), "hax-global-code-"),
    );
    const root = path.join(temporary, "runtime", "users", "owner");
    const config = path.join(root, "_config");
    const baseStorage = path.join(config, "settings", "custom-code");
    const ownerId = crypto.createHash("sha256").update("owner").digest("hex");
    const secondId = crypto.createHash("sha256").update("second").digest("hex");
    const storage = path.join(baseStorage, "accounts", ownerId);
    const ownerAsset = "/system/custom-code/accounts/" + ownerId + "/global";
    const secondAsset = "/system/custom-code/accounts/" + secondId + "/global";
    await fs.ensureDir(config);
    await fs.ensureDir(path.join(root, "_sites"));
    await fs.ensureDir(path.join(temporary, "home"));
    for (const name of [
      "config.json",
      "my-custom-elements.js",
      "userData.json",
      "config.php",
      ".htaccess",
      ".user-files-htaccess",
    ]) {
      await fs.copy(
        path.join(REPO, "src/boilerplate/systemsetup", name),
        path.join(config, name),
      );
    }
    await fs.writeFile(path.join(config, ".isHAXcmsConfig"), "");
    await fs.writeJson(
      path.join(config, ".user"),
      { name: "owner", password: hash(password) },
      { mode: 0o600 },
    );
    await fs.writeJson(
      path.join(config, ".secondary-account"),
      { name: "second", password: hash(secondaryPassword) },
      { mode: 0o600 },
    );
    let child,
      base,
      output = "";
    const environment = {
      ...process.env,
      HOME: path.join(temporary, "home"),
      HAXCMS_ROOT: root + "/",
      PORT: "0",
      NODE_ENV: "test",
    };
    for (const name of [
      "HAXCMS_DISABLE_JWT_CHECKS",
      "HAXCMS_RUNTIME_USERNAME",
      "HAXCMS_RUNTIME_PASSWORD",
      "HAXCMS_GLOBAL_CODE_ADMINS",
      "HAXCMS_GLOBAL_CODE_CONFIG_DIRECTORY",
      "HAXCMS_CUSTOM_CODE_CONFIG_DIRECTORY",
      "HAXCMS_REAUTHENTICATION_SECRET",
    ])
      delete environment[name];
    async function start(extra = {}) {
      child = fork(
        path.join(REPO, "test/_helpers/custom-code-http-server.cjs"),
        [],
        {
          cwd: root,
          env: { ...environment, ...extra },
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        },
      );
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      const result = await Promise.race([
        once(child, "message").then(([message]) => message),
        once(child, "exit").then(([code]) => {
          throw new Error("HAX server exited " + code + "\n" + output);
        }),
      ]);
      base = "http://127.0.0.1:" + result.port;
    }
    async function stop() {
      if (child && child.exitCode === null) {
        const exited = once(child, "exit");
        child.send("stop");
        await exited;
      }
    }
    t.after(async () => {
      await stop();
      await fs.remove(temporary);
    });
    await start();
    async function request(url, { method = "GET", headers = {}, body } = {}) {
      const response = await fetch(base + url, {
        method,
        headers: {
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await response.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
      return { status: response.status, data, headers: response.headers };
    }
    async function login(username, pass) {
      const result = await request("/system/api/v1/session/login", {
        method: "POST",
        body: { username, password: pass },
      });
      assert.equal(result.status, 200, JSON.stringify(result.data));
      return {
        Authorization: "Bearer " + result.data.jwt,
        "X-HAXCMS-User-Token": result.data.userToken,
      };
    }
    const owner = await login("owner", password);
    const second = await login("second", secondaryPassword);
    const codePath = "/system/api/v1/configuration/custom-code";
    const reauthPath = "/system/api/v1/session/reauthenticate";
    const save = (headers, language, code) =>
      request(codePath, { method: "PATCH", headers, body: { language, code } });
    const reauth = (headers, pass) =>
      request(reauthPath, {
        method: "POST",
        headers,
        body: { password: pass },
      });
    const authorize = async (headers, pass) => {
      const result = await reauth(headers, pass);
      assert.equal(result.status, 200, JSON.stringify(result.data));
      assert.equal(result.data.data.expiresInSeconds, 60);
      return {
        ...headers,
        "X-HAXCMS-Reauthentication": result.data.data.nonce,
      };
    };
    let authorized;

    await t.test(
      "direct API bypass attempts fail before storage exists",
      async () => {
        for (const headers of [
          {},
          { Authorization: "Bearer invalid" },
          {
            Authorization:
              "Basic " + Buffer.from("owner:" + password).toString("base64"),
          },
        ]) {
          const result = await save(headers, "css", "body {}");
          assert.equal(result.status, 401);
          assert.equal(result.data.data.code, "SESSION_INVALID");
        }
        assert.equal(
          (
            await request(codePath, {
              headers: { Authorization: owner.Authorization },
            })
          ).data.data.code,
          "USER_TOKEN_INVALID",
        );
        assert.equal(
          (
            await request(codePath, {
              headers: {
                ...owner,
                "X-HAXCMS-User-Token": second["X-HAXCMS-User-Token"],
              },
            })
          ).status,
          403,
        );
        assert.equal(
          (await save(owner, "css", "body {}")).data.data.code,
          "REAUTH_REQUIRED",
        );
        assert.equal(await fs.pathExists(storage), false);
      },
    );
    await t.test(
      "wrong-account password, nonce issuance, reusable JS/CSS saves",
      async () => {
        const wrong = await reauth(owner, secondaryPassword);
        assert.equal(wrong.data.data.code, "PASSWORD_INVALID");
        authorized = await authorize(owner, password);
        const before = authorized["X-HAXCMS-Reauthentication"];
        assert.equal(
          (
            await save(
              authorized,
              "javascript",
              "\n globalThis.installationCode = true;\n",
            )
          ).status,
          200,
        );
        assert.equal(
          (await save(authorized, "css", "\nbody { color: blue; }\n")).status,
          200,
        );
        assert.equal(authorized["X-HAXCMS-Reauthentication"], before);
        const source = await request(codePath, { headers: owner });
        assert.equal(source.data.data.css, "\nbody { color: blue; }\n");
        assert.equal(source.headers.get("cache-control"), "no-store");
      },
    );
    await t.test(
      "tampered, malformed, future, expired and account-mismatched nonces cannot write",
      async () => {
        const before = await fs.readFile(
          path.join(storage, "code.json"),
          "utf8",
        );
        const key = await fs.readFile(
          path.join(storage, ".reauthentication-key"),
        );
        const account = { user: "owner", token: owner["X-HAXCMS-User-Token"] };
        const canonicalStorage = await fs.realpath(storage);
        const nonces = [
          "broken",
          authorized["X-HAXCMS-Reauthentication"] + "x",
          issueNonce(key, canonicalStorage, account, Date.now() + 60000),
          issueNonce(key, canonicalStorage, account, Date.now() - 60000),
        ];
        for (const nonce of nonces) {
          const result = await save(
            { ...owner, "X-HAXCMS-Reauthentication": nonce },
            "css",
            "body { color: red; }",
          );
          assert.equal(result.data.data.code, "REAUTH_REQUIRED");
          assert.equal(
            await fs.readFile(path.join(storage, "code.json"), "utf8"),
            before,
          );
        }
        assert.equal(
          (
            await save(
              {
                ...second,
                "X-HAXCMS-Reauthentication":
                  authorized["X-HAXCMS-Reauthentication"],
              },
              "css",
              "",
            )
          ).data.data.code,
          "REAUTH_REQUIRED",
        );
        assert.equal(
          await fs.readFile(path.join(storage, "code.json"), "utf8"),
          before,
        );
      },
    );
    await t.test(
      "queued save rechecks nonce expiry before all code/history writes",
      async () => {
        const key = await fs.readFile(
          path.join(storage, ".reauthentication-key"),
        );
        const issuedAt = Date.now() - 59000;
        const headers = {
          ...owner,
          "X-HAXCMS-Reauthentication": issueNonce(
            key,
            await fs.realpath(storage),
            { user: "owner", token: owner["X-HAXCMS-User-Token"] },
            issuedAt,
          ),
        };
        const before = await fs.readFile(
          path.join(storage, "code.json"),
          "utf8",
        );
        const release = await lockfile.lock(storage, {
          stale: 10000,
          update: 2000,
        });
        let result;
        try {
          let settled = false;
          const pending = save(headers, "css", "body { color: red; }").then(
            (result) => {
              settled = true;
              return result;
            },
          );
          await pause(100);
          assert.equal(
            settled,
            false,
            "Save must wait for the held interprocess lock",
          );
          while (Date.now() < issuedAt + 60100) await pause(25);
          await release();
          result = await pending;
        } catch (error) {
          await release().catch(() => {});
          throw error;
        }
        assert.equal(result.data.data.code, "REAUTH_REQUIRED");
        assert.equal(
          await fs.readFile(path.join(storage, "code.json"), "utf8"),
          before,
        );
      },
    );
    await t.test(
      "server rejects invalid code and allows empty source",
      async () => {
        const before = await fs.readFile(
          path.join(storage, "code.json"),
          "utf8",
        );
        for (const [language, code] of [
          ["javascript", "const = ;"],
          ["javascript", 'import("/secret")'],
          ["javascript", "export default 1"],
          ["css", "body { color: red;"],
        ]) {
          const result = await save(authorized, language, code);
          assert.equal(result.status, 422, JSON.stringify(result.data));
          assert.equal(result.data.data.code, "CODE_INVALID");
          assert.equal(
            await fs.readFile(path.join(storage, "code.json"), "utf8"),
            before,
          );
        }
        assert.equal((await save(authorized, "css", "")).status, 200);
        assert.equal(
          (await request(codePath, { headers: owner })).data.data.css,
          "",
        );
        assert.equal((await save(authorized, "../../outside", "")).status, 400);
      },
    );
    await t.test(
      "history is inert; restoring adds history; concurrent saves retain every revision",
      async () => {
        const inert = 'const html = "</script><img src=x onerror=alert(1)>";';
        assert.equal((await save(authorized, "javascript", inert)).status, 200);
        const list = await request(codePath + "/history?language=javascript", {
          headers: owner,
        });
        const first =
          list.data.data.revisions[list.data.data.revisions.length - 1];
        const detail = await request(
          codePath + "/history?language=javascript&id=" + first.id,
          { headers: owner },
        );
        assert.equal(
          (await save(authorized, "javascript", detail.data.data.revision.code))
            .status,
          200,
        );
        const saved = await Promise.all(
          Array.from({ length: 6 }, (_, index) =>
            save(
              authorized,
              index % 2 ? "css" : "javascript",
              index % 2
                ? `body { --revision: ${index}; }`
                : `globalThis.revision = ${index};`,
            ),
          ),
        );
        assert.ok(saved.every((result) => result.status === 200));
        const after = await request(codePath + "/history?language=javascript", {
          headers: owner,
        });
        assert.equal(
          after.data.data.revisions.length,
          list.data.data.revisions.length + 4,
        );
        assert.equal(
          after.data.data.revisions.filter((item) => item.isCurrent).length,
          1,
        );
        assert.equal(
          after.data.data.revisions.some((item) => item.id === first.id),
          true,
        );
        const inertRevision = list.data.data.revisions[0].id;
        assert.equal(
          (
            await request(
              codePath + "/history?language=javascript&id=" + inertRevision,
              { headers: owner },
            )
          ).data.data.revision.code,
          inert,
        );
      },
    );
    await t.test(
      "two HTTP server processes serialize saves against the same installation",
      async () => {
        const primaryChild = child;
        const primaryBase = base;
        const before = await fs.readJson(path.join(storage, "code.json"));
        try {
          await start();
          const secondaryBase = base;
          const responses = await Promise.all(
            Array.from({ length: 4 }, async (_, index) => {
              const response = await fetch(
                (index % 2 ? primaryBase : secondaryBase) + codePath,
                {
                  method: "PATCH",
                  headers: {
                    ...authorized,
                    "Content-Type": "application/json",
                  },
                  body: JSON.stringify({
                    language: "css",
                    code: `body { --worker-revision: ${index}; }`,
                  }),
                },
              );
              await response.text();
              return response.status;
            }),
          );
          assert.deepEqual(responses, [200, 200, 200, 200]);
          const after = await fs.readJson(path.join(storage, "code.json"));
          assert.equal(
            after.languages.css.revisions.length,
            before.languages.css.revisions.length + 4,
          );
        } finally {
          await stop();
          child = primaryChild;
          base = primaryBase;
        }
      },
    );
    await t.test(
      "OpenAPI describes actual success responses and discovers all four operations",
      async () => {
        const spec = YAML.load(
          (await request("/system/api/v1/openapi.yaml")).data,
        );
        const ids = Object.values(spec.paths).flatMap((entry) =>
          Object.values(entry).map((operation) => operation.operationId),
        );
        for (const id of [
          "reauthenticate",
          "getCustomCode",
          "saveCustomCode",
          "getCustomCodeHistory",
        ])
          assert.ok(ids.includes(id));
        const ajv = new Ajv({ strict: false });
        addFormats(ajv);
        const schema = {
          ...spec.paths[codePath].get.responses["200"].content[
            "application/json"
          ].schema,
          components: spec.components,
        };
        const validate = ajv.compile(schema);
        assert.ok(
          validate((await request(codePath, { headers: owner })).data),
          JSON.stringify(validate.errors),
        );
      },
    );
    await t.test(
      "global assets load for pre-existing and new sites; dashboard stays clean",
      async () => {
        async function create(name) {
          const result = await request("/system/api/v1/sites", {
            method: "POST",
            headers: owner,
            body: { site: { name }, theme: "clean-one" },
          });
          assert.equal(result.status, 200, JSON.stringify(result.data));
          return result;
        }
        await create("existing-global-site");
        await save(authorized, "css", "body { --installation: 42; }");
        await create("new-global-site");
        for (const name of ["existing-global-site", "new-global-site"]) {
          const page = await request("/_sites/" + name + "/");
          assert.equal(page.status, 200);
          assert.ok(page.data.includes(ownerAsset + ".css"));
          assert.ok(page.data.includes(ownerAsset + ".js"));
          assert.equal(
            (
              page.data.match(
                /src="[^"]*\/system\/custom-code\/accounts\/[a-f0-9]{64}\/global\.js"/g,
              ) || []
            ).length,
            1,
          );
          assert.equal(
            page.data.includes("./assets/haxcms-global-code/"),
            false,
          );
        }
        assert.equal(
          (await request("/")).data.includes("haxcms:global-code:start"),
          false,
        );
        const asset = await request(ownerAsset + ".css");
        assert.equal(asset.data, "body { --installation: 42; }");
        assert.ok(asset.headers.get("content-type").startsWith("text/css"));
        assert.equal(asset.headers.get("cache-control"), "no-cache");
        assert.equal(
          (await request("/_config/settings/custom-code/code.json")).status ===
            200,
          false,
        );
      },
    );
    await t.test(
      "cooldown survives new JWTs and restart; code/history/nonces persist",
      async () => {
        const before = await fs.readFile(
          path.join(storage, "code.json"),
          "utf8",
        );
        for (let index = 0; index < 3; index++) {
          const result = await reauth(owner, "incorrect");
          assert.equal(result.status, index === 2 ? 429 : 401);
          if (index === 2) {
            assert.equal(result.data.data.retryAfterSeconds, 60);
            assert.equal(result.headers.get("retry-after"), "60");
          }
        }
        const attemptsFilename = path.join(storage, "attempts.json");
        const attemptsBeforeRefresh = await fs.readFile(
          attemptsFilename,
          "utf8",
        );
        const originalDeadline = JSON.parse(attemptsBeforeRefresh)[ownerId]
          .blockedUntil;
        const recovered = (await request(codePath, { headers: owner })).data
          .data.reauthentication;
        assert.equal(recovered.retryUntil, originalDeadline);
        assert.ok(recovered.serverTime < recovered.retryUntil);
        assert.equal(
          (await request(codePath, { headers: second })).data.data
            .reauthentication.retryUntil,
          0,
        );
        assert.equal(
          await fs.readFile(attemptsFilename, "utf8"),
          attemptsBeforeRefresh,
        );
        const fresh = await login("owner", password);
        assert.equal((await reauth(fresh, password)).status, 429);
        assert.equal((await reauth(second, secondaryPassword)).status, 200);
        await stop();
        await start();
        assert.equal((await reauth(owner, password)).status, 429);
        assert.equal(
          (await request(codePath, { headers: owner })).data.data
            .reauthentication.retryUntil,
          originalDeadline,
        );
        assert.equal(
          await fs.readFile(attemptsFilename, "utf8"),
          attemptsBeforeRefresh,
        );
        assert.equal(
          await fs.readFile(path.join(storage, "code.json"), "utf8"),
          before,
        );
        assert.equal((await request(codePath, { headers: owner })).status, 200);
        assert.equal((await save(authorized, "css", "body {}")).status, 200);
        // Advance only persisted cooldown deadlines to cover recovery without a
        // minute-long sleep; the restarted HTTP server still uses its real clock.
        const attempts = await fs.readJson(path.join(storage, "attempts.json"));
        for (const entry of Object.values(attempts))
          entry.blockedUntil = Date.now() - 1;
        await fs.writeJson(path.join(storage, "attempts.json"), attempts);
        assert.equal(
          (await request(codePath, { headers: owner })).data.data
            .reauthentication.retryUntil,
          0,
        );
        assert.equal((await reauth(owner, password)).status, 200);
      },
    );
    await t.test(
      "corrupt storage and failed writes never replace current history",
      async () => {
        const filename = path.join(storage, "code.json");
        const before = await fs.readFile(filename, "utf8");
        await fs.writeFile(filename, "{broken");
        assert.equal(
          (await save(authorized, "css", "body { color: red; }")).status,
          500,
        );
        assert.equal(await fs.readFile(filename, "utf8"), "{broken");
        await fs.writeFile(filename, before);
        if (!process.getuid || process.getuid() !== 0) {
          await fs.chmod(storage, 0o500);
          try {
            assert.equal(
              (await save(authorized, "css", "body { color: red; }")).status,
              500,
            );
            assert.equal(await fs.readFile(filename, "utf8"), before);
          } finally {
            await fs.chmod(storage, 0o700);
          }
        }
      },
    );
    await t.test(
      "two real accounts cannot read or overwrite each other's code/history",
      async () => {
        const ownBefore = await fs.readFile(
          path.join(storage, "code.json"),
          "utf8",
        );
        const secondaryAuthorization = await authorize(
          second,
          secondaryPassword,
        );
        assert.equal(
          (await request(codePath, { headers: second })).data.data.css,
          "",
        );
        assert.equal(
          (
            await save(
              secondaryAuthorization,
              "css",
              "body { --second-owner: 73; }",
            )
          ).status,
          200,
        );
        assert.equal(
          (await request(codePath, { headers: second })).data.data.css,
          "body { --second-owner: 73; }",
        );
        assert.equal(
          await fs.readFile(path.join(storage, "code.json"), "utf8"),
          ownBefore,
        );
        const ownHistory = await request(codePath + "/history?language=css", {
          headers: owner,
        });
        const id = ownHistory.data.data.revisions[0].id;
        assert.equal(
          (
            await request(codePath + "/history?language=css&id=" + id, {
              headers: second,
            })
          ).status,
          404,
        );
        assert.equal(
          (
            await save(
              {
                ...second,
                "X-HAXCMS-Reauthentication":
                  authorized["X-HAXCMS-Reauthentication"],
              },
              "css",
              "",
            )
          ).status,
          403,
        );
        assert.equal(
          (await request(codePath + "?user=owner", { headers: second })).data
            .data.css,
          "body { --second-owner: 73; }",
        );
        const injected = await request(codePath, {
          method: "PATCH",
          headers: secondaryAuthorization,
          body: { language: "css", code: "", user: "owner" },
        });
        assert.equal(injected.status, 400);
        assert.equal(
          await fs.readFile(path.join(storage, "code.json"), "utf8"),
          ownBefore,
        );
        const created = await request("/system/api/v1/sites", {
          method: "POST",
          headers: second,
          body: {
            site: { name: "second-owned-site", owner: "owner" },
            theme: "clean-one",
          },
        });
        assert.equal(created.status, 200, JSON.stringify(created.data));
        const page = await request("/_sites/second-owned-site/");
        assert.ok(page.data.includes(secondAsset + ".css"));
        assert.equal(page.data.includes(ownerAsset), false);
        const ownerPageAsSecond = await request(
          "/_sites/existing-global-site/",
          { headers: second },
        );
        assert.ok(ownerPageAsSecond.data.includes(ownerAsset + ".css"));
        assert.equal(ownerPageAsSecond.data.includes(secondAsset), false);
        assert.equal(
          (await request(secondAsset + ".css")).data,
          "body { --second-owner: 73; }",
        );
        assert.equal(
          (await request("/system/custom-code/global.css")).status,
          410,
        );
        // Clone receives its creator's ownership, not the source site's owner.
        const cloned = await request(
          "/system/api/v1/sites/existing-global-site/clone",
          {
            method: "POST",
            headers: second,
            body: {},
          },
        );
        assert.equal(cloned.status, 200, JSON.stringify(cloned.data));
        const clonePage = await request(
          "/_sites/" + cloned.data.data.name + "/",
        );
        assert.ok(clonePage.data.includes(secondAsset + ".css"));
        assert.equal(clonePage.data.includes(ownerAsset), false);
      },
    );
    await t.test(
      "unassigned existing sites and legacy installation storage never receive another user's code",
      async () => {
        const source = path.join(root, "_sites", "existing-global-site");
        const target = path.join(root, "_sites", "unassigned-site");
        await fs.copy(source, target);
        const manifest = await fs.readJson(path.join(target, "site.json"));
        manifest.metadata.site.name = "unassigned-site";
        manifest.metadata.author = { name: "owner" };
        manifest.metadata.site.owner = "owner";
        await fs.writeJson(path.join(target, "site.json"), manifest);
        await fs.writeJson(path.join(baseStorage, "code.json"), {
          version: 1,
          languages: {
            javascript: {
              code: "globalThis.legacyInstallation = true;",
              revisions: [],
            },
            css: { code: "body { --legacy-installation: 1; }", revisions: [] },
          },
        });
        const page = await request("/_sites/unassigned-site/");
        assert.equal(page.data.includes("haxcms:global-code:start"), false);
        // A crafted create request naming an existing site cannot claim it.
        await request("/system/api/v1/sites", {
          method: "POST",
          headers: second,
          body: { site: { name: "unassigned-site" }, theme: "clean-one" },
        });
        assert.equal(
          (await request("/_sites/unassigned-site/")).data.includes(
            "haxcms:global-code:start",
          ),
          false,
        );
      },
    );
    await t.test(
      "operator assignment enables an existing site and legacy import refuses to overwrite account history",
      async () => {
        const command = path.join(REPO, "scripts/assign-custom-code-owner.cjs");
        const args = [command, "--site", "unassigned-site", "--user", "owner"];
        const before = await fs.readFile(
          path.join(storage, "code.json"),
          "utf8",
        );
        await promisify(execFile)(process.execPath, args, {
          cwd: root,
          env: environment,
        });
        assert.ok(
          (await request("/_sites/unassigned-site/")).data.includes(
            ownerAsset + ".css",
          ),
        );
        await assert.rejects(
          promisify(execFile)(process.execPath, [...args, "--import-legacy"], {
            cwd: root,
            env: environment,
          }),
          (error) => error.stderr.includes("already has saved code"),
        );
        assert.equal(
          await fs.readFile(path.join(storage, "code.json"), "utf8"),
          before,
        );
      },
    );
    await t.test(
      "development bypass and site aliases cannot grant another account access",
      async () => {
        await stop();
        await start({ HAXCMS_DISABLE_JWT_CHECKS: "1" });
        assert.equal(
          (await save({}, "css", "")).data.data.code,
          "SESSION_INVALID",
        );
        assert.equal(
          (await request(codePath, { headers: second })).status,
          200,
        );
        const alias = await request("/_sites/existing-global-site" + codePath, {
          headers: second,
        });
        assert.equal(alias.status, 403);
      },
    );
    await t.test(
      "HAXiam binds custom code to the tenant and never applies the visitor's code",
      async () => {
        await stop();
        const configuration = await fs.readJson(
          path.join(config, "config.json"),
        );
        configuration.iam = true;
        await fs.writeJson(path.join(config, "config.json"), configuration);
        await start();
        assert.equal((await request(codePath, { headers: owner })).status, 200);
        assert.equal(
          (await request(codePath, { headers: second })).data.data.code,
          "PERMISSION_DENIED",
        );
        const ownerPage = await request("/_sites/existing-global-site/");
        assert.ok(ownerPage.data.includes(ownerAsset + ".css"));
        await stop();
        const secondRoot = path.join(temporary, "runtime", "users", "second");
        await fs.ensureDir(path.join(secondRoot, "_sites"));
        await start({ HAXCMS_ROOT: secondRoot + "/" });
        assert.equal(
          (await request(codePath, { headers: second })).status,
          200,
        );
        assert.equal((await request(codePath, { headers: owner })).status, 403);
        const created = await request("/system/api/v1/sites", {
          method: "POST",
          headers: second,
          body: { site: { name: "second-tenant-site" }, theme: "clean-one" },
        });
        assert.equal(created.status, 200, JSON.stringify(created.data));
        const page = await request("/_sites/second-tenant-site/");
        assert.ok(page.data.includes(secondAsset + ".css"));
        assert.equal(page.data.includes(ownerAsset), false);
        // Shared site symlink must use the source tenant's code, even for an
        // anonymous visitor on the second tenant's server.
        await fs.symlink(
          path.join(root, "_sites", "existing-global-site"),
          path.join(secondRoot, "_sites", "shared-owner-site"),
        );
        const shared = await request("/_sites/shared-owner-site/");
        // The existing site router refuses escaping symlinks. Do not weaken
        // that policy to enable custom code; ownership resolution for shared
        // sites is also covered directly with real filesystem paths.
        assert.notEqual(shared.status, 200);
        assert.equal(shared.data.includes(secondAsset), false);
      },
    );
  },
);
