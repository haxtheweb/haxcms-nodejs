const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("node:os");
const path = require("node:path");
const store = require("../../src/lib/customCodeStore.js");

test("private code/history commit is atomic and a queued authorization rejection leaves exact bytes unchanged", async (t) => {
  const configDirectory = await fs.mkdtemp(
    path.join(os.tmpdir(), "hax-code-store-"),
  );
  t.after(() => fs.remove(configDirectory));
  const haxcms = { configDirectory, isIAMEnabled: () => false };
  await store.save(haxcms, "owner", "css", "\nbody {}\n", async () => {});
  const root = await store.directory(haxcms, "owner");
  const filename = path.join(root, "code.json");
  const before = await fs.readFile(filename, "utf8");
  await assert.rejects(
    store.save(haxcms, "owner", "css", "", async () => {
      throw store.failure("REAUTH_REQUIRED", "Expired", 403);
    }),
    { code: "REAUTH_REQUIRED" },
  );
  assert.equal(await fs.readFile(filename, "utf8"), before);
  assert.equal((await fs.stat(filename)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(root)).mode & 0o777, 0o700);
  assert.deepEqual(
    (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
    [],
  );
});

test("storage rejects a symlink outside the installation before creating code files", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hax-code-path-"));
  t.after(() => fs.remove(root));
  const configDirectory = path.join(root, "config");
  const outside = path.join(root, "outside");
  await fs.ensureDir(configDirectory);
  await fs.ensureDir(outside);
  await fs.symlink(outside, path.join(configDirectory, "settings"));
  await assert.rejects(
    store.save(
      { configDirectory, isIAMEnabled: () => false },
      "owner",
      "css",
      "",
      async () => {},
    ),
  );
  assert.deepEqual(await fs.readdir(outside), []);
});
