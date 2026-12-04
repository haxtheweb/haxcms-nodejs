const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const path = require("node:path");
const os = require("node:os");
const {
  assignSiteOwner,
  siteOwner,
} = require("../../src/lib/customCodeOwnership.js");
const delivery = require("../../src/lib/customCodeDelivery.js");
const store = require("../../src/lib/customCodeStore.js");

test("private ownership ignores author metadata, cannot be reclaimed, and does not follow copied manifests", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hax-code-owner-"));
  t.after(() => fs.remove(root));
  const haxcms = {
    HAXCMS_ROOT: root,
    sitesDirectory: "_sites",
    configDirectory: root,
    basePath: "/",
    isIAMEnabled: () => false,
    validateUser: (user) => ["one", "two"].includes(user),
  };
  const site = {
    siteDirectory: path.join(root, "_sites", "one"),
    manifest: { id: "site-one", metadata: { author: { name: "two" } } },
  };
  await fs.ensureDir(site.siteDirectory);
  assert.equal(await siteOwner(haxcms, site), null);
  await assignSiteOwner(haxcms, site, "one");
  assert.equal(await siteOwner(haxcms, site), "one");
  await assert.rejects(assignSiteOwner(haxcms, site, "two"), {
    code: "PERMISSION_DENIED",
  });
  const copied = { ...site, siteDirectory: path.join(root, "_sites", "copy") };
  await fs.ensureDir(copied.siteDirectory);
  assert.equal(await siteOwner(haxcms, copied), null);
  await store.save(
    haxcms,
    "one",
    "css",
    "body { color: red; }",
    async () => {},
  );
  await store.save(
    haxcms,
    "two",
    "css",
    "body { color: blue; }",
    async () => {},
  );
  const live = await delivery.markup(haxcms, site);
  assert.ok(live.includes(store.accountId("one")));
  assert.equal(live.includes(store.accountId("two")), false);
  const snapshot = await delivery.markup(haxcms, site, site.siteDirectory);
  const name = snapshot.match(/haxcms-global-code\/([a-f0-9]+\.css)/)[1];
  assert.equal(
    await fs.readFile(
      path.join(site.siteDirectory, "assets/haxcms-global-code", name),
      "utf8",
    ),
    "body { color: red; }",
  );
  site.manifest.id = "replacement-site";
  assert.equal(await siteOwner(haxcms, site), null);
  // Single-site installations use the root site.json rather than _sites/.
  const single = { siteDirectory: root, manifest: { id: "single-site" } };
  await fs.writeJson(path.join(root, "site.json"), single.manifest);
  assert.equal(await siteOwner(haxcms, single), null);
  await assignSiteOwner(haxcms, single, "one");
  assert.equal(await siteOwner(haxcms, single), "one");
});

test("canonical HAXiam owner survives sharing, but escaping symlinks never inherit tenant code", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hax-code-iam-owner-"));
  t.after(() => fs.remove(root));
  const haxcms = {
    HAXCMS_ROOT: path.join(root, "users", "two"),
    sitesDirectory: "_sites",
    configDirectory: root,
    basePath: "/",
    isIAMEnabled: () => true,
    validateUser: (user) => ["one", "two"].includes(user),
  };
  const original = path.join(root, "users", "one", "_sites", "original");
  const shared = path.join(haxcms.HAXCMS_ROOT, "_sites", "shared");
  await fs.ensureDir(original);
  await fs.ensureDir(path.dirname(shared));
  await fs.symlink(original, shared);
  const site = { siteDirectory: shared, manifest: { id: "shared-site" } };
  assert.equal(await siteOwner(haxcms, site), "one");
  await assert.rejects(assignSiteOwner(haxcms, site, "two"), {
    code: "PERMISSION_DENIED",
  });
  await store.save(
    haxcms,
    "one",
    "javascript",
    "globalThis.owner = 'one';",
    async () => {},
  );
  assert.ok(
    (await delivery.markup(haxcms, site)).includes(store.accountId("one")),
  );
  const outside = path.join(root, "outside");
  await fs.ensureDir(outside);
  await fs.symlink(outside, path.join(haxcms.HAXCMS_ROOT, "_sites", "escape"));
  assert.equal(
    await siteOwner(haxcms, {
      siteDirectory: path.join(haxcms.HAXCMS_ROOT, "_sites", "escape"),
      manifest: { id: "escape" },
    }),
    null,
  );
});
