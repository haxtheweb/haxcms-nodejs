"use strict";

// lib/blockSettings.js: which blocks the editor offers across the install
// (haxtheweb/issues#2818). Parity: haxcms-php tests/Unit/BlockSettingsTest.php.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const blockSettings = require("../../src/lib/blockSettings.js");

function haxcms(t, autoloader) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "block-settings-"));
  t.after(() => fs.removeSync(dir));
  return {
    configDirectory: dir,
    config: autoloader === undefined ? {} : { appStore: { autoloader } },
  };
}

function file(h) {
  return path.join(h.configDirectory, "settings", "enabledBlocks.json");
}

describe("blockSettings", () => {
  test("available blocks are config.json's, then the shipped ones it leaves out", (t) => {
    const h = haxcms(t, { "my-widget": "./custom/my-widget.js" });
    const available = blockSettings.availableBlocks(h);
    const tags = Object.keys(available);
    assert.equal(tags[0], "my-widget");
    assert.equal(available["my-widget"], "./custom/my-widget.js");
    assert.equal(
      available["video-player"],
      "@haxtheweb/video-player/video-player.js",
    );
  });

  test("config.json keeps its own import for a shipped tag", (t) => {
    const h = haxcms(t, { "video-player": "./custom/my-video.js" });
    assert.equal(
      blockSettings.availableBlocks(h)["video-player"],
      "./custom/my-video.js",
    );
  });

  test("with nothing saved the editor gets config.json's autoloader as it is", (t) => {
    const list = { "grid-plate": "@haxtheweb/grid-plate/grid-plate.js" };
    const h = haxcms(t, list);
    assert.equal(blockSettings.readEnabledBlocks(h), null);
    assert.equal(blockSettings.editorAutoloader(h), list);
    assert.deepEqual(blockSettings.effectiveEnabledBlocks(h), ["grid-plate"]);
  });

  test("a saved choice is written as a config document and filters the editor", async (t) => {
    const h = haxcms(t, {
      "grid-plate": "@haxtheweb/grid-plate/grid-plate.js",
    });
    const saved = await blockSettings.saveEnabledBlocks(h, [
      "video-player",
      "Grid-Plate",
      "grid-plate",
    ]);
    assert.deepEqual(saved, ["grid-plate", "video-player"]);
    assert.deepEqual(fs.readJsonSync(file(h)), {
      enabled: ["grid-plate", "video-player"],
    });
    assert.deepEqual(blockSettings.editorAutoloader(h), {
      "grid-plate": "@haxtheweb/grid-plate/grid-plate.js",
      "video-player": "@haxtheweb/video-player/video-player.js",
    });
  });

  test("an autoloader of bare tags stays a list", async (t) => {
    const h = haxcms(t, ["grid-plate", "my-widget"]);
    await blockSettings.saveEnabledBlocks(h, ["my-widget"]);
    assert.deepEqual(blockSettings.editorAutoloader(h), ["my-widget"]);
  });

  test("refusals write nothing", async (t) => {
    const h = haxcms(t, ["grid-plate"]);
    const cases = [
      [["no-such-block"], "unknown-block"],
      [[], "no-blocks"],
      [["../etc/passwd"], "invalid-blocks"],
      [[42], "invalid-blocks"],
      ["grid-plate", "invalid-blocks"],
    ];
    for (const [list, code] of cases) {
      await assert.rejects(
        blockSettings.saveEnabledBlocks(h, list),
        (e) => e.code === code && e.status === 400,
        JSON.stringify(list),
      );
    }
    assert.equal(fs.existsSync(file(h)), false);
  });

  test("null removes the choice", async (t) => {
    const h = haxcms(t, ["grid-plate"]);
    await blockSettings.saveEnabledBlocks(h, ["grid-plate"]);
    assert.equal(await blockSettings.saveEnabledBlocks(h, null), null);
    assert.equal(fs.existsSync(file(h)), false);
    assert.deepEqual(blockSettings.editorAutoloader(h), ["grid-plate"]);
  });

  test("an older bare-array file is read; an empty or broken one counts as none", (t) => {
    const h = haxcms(t, ["grid-plate", "my-widget"]);
    fs.outputFileSync(file(h), JSON.stringify(["My-Widget"]));
    assert.deepEqual(blockSettings.readEnabledBlocks(h), ["my-widget"]);
    fs.outputFileSync(file(h), JSON.stringify({ enabled: [] }));
    assert.equal(blockSettings.readEnabledBlocks(h), null);
    fs.outputFileSync(file(h), "{not json");
    assert.equal(blockSettings.readEnabledBlocks(h), null);
  });
});
