const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { once } = require("node:events");
const chokidar = require("chokidar");
const { getDevWatchOptions } = require("../../src/lib/devWatchOptions.js");

test("macOS linked assets use polling; other development modes keep native watching", () => {
  assert.equal(
    getDevWatchOptions({ linkedAssets: true, platform: "darwin" }).usePolling,
    true,
  );
  assert.equal(
    getDevWatchOptions({ linkedAssets: false, platform: "darwin" }).usePolling,
    false,
  );
  assert.equal(
    getDevWatchOptions({ linkedAssets: true, platform: "linux" }).usePolling,
    false,
  );
});

test(
  "linked watcher reloads source and generated assets without traversing dependencies or symlinks",
  { timeout: 15000 },
  async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "haxcms-dev-watch-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const elements = path.join(root, "elements");
    const component = path.join(elements, "custom-code");
    const dependencies = path.join(component, "node_modules", "dependency");
    const generated = path.join(component, "lib", "dist");
    const external = path.join(root, "external");
    for (const directory of [dependencies, generated, external]) {
      await fs.mkdir(directory, { recursive: true });
    }
    const sourceFile = path.join(component, "custom-code.js");
    const generatedFile = path.join(generated, "validator.js");
    await fs.writeFile(sourceFile, "// original source\n");
    await fs.writeFile(generatedFile, "// original bundle\n");
    await fs.writeFile(path.join(dependencies, "index.js"), "// dependency\n");
    await fs.writeFile(path.join(external, "index.js"), "// external\n");
    await fs.symlink(external, path.join(component, "external-link"), "dir");
    const watcher = chokidar.watch(
      elements,
      getDevWatchOptions({ linkedAssets: true, platform: "darwin" }),
    );
    t.after(() => watcher.close());
    await once(watcher, "ready");
    const watched = Object.keys(watcher.getWatched());
    assert.ok(
      !watched.some((directory) => directory.includes("node_modules")),
      "dependencies are never traversed",
    );
    assert.ok(
      !watched.some((directory) => directory.includes("external-link")),
      "symlink targets are not traversed",
    );

    const changed = new Set();
    const changes = new Promise((resolve, reject) => {
      watcher.on("error", reject);
      watcher.on("change", (filename) => {
        changed.add(filename);
        if (changed.has(sourceFile) && changed.has(generatedFile)) resolve();
      });
    });
    await fs.writeFile(sourceFile, "// edited component source\n");
    await fs.writeFile(generatedFile, "// rebuilt validator asset\n");
    await changes;
    assert.deepEqual([...changed].sort(), [sourceFile, generatedFile].sort());
  },
);
