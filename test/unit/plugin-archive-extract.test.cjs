"use strict";
// ctx.archive.extract and { file } archive sources on a real HAXcms site (spec/13; haxtheweb/haxcms-plugins#57).
// Invariant: a package is written under the site's files/<folder>, entry by entry under the per-entry guards; an
// entry that is absolute, climbs out, has a dot part, carries an extension a server may run or a character a site
// file may not is left out and nothing is written for it; extract needs files:write and a site-file source needs
// files:read. Parity: haxcms-php tests/Unit/SiteImportPluginTest.php and the spec's tests/check-zip.mjs.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-extract-"));
process.env.HAXCMS_ROOT = testRoot + "/";
const spec = path.join(__dirname, "..", "..", "src", "lib", "plugins", "spec");
process.env.HAXCMS_PLUGIN_DIRS = path.join(
  spec,
  "conformance",
  "fixtures",
  "fx-backend",
);

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
HAXCMS.configDirectory = path.join(testRoot, "_config");
fs.ensureDirSync(HAXCMS.configDirectory);
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");

/** A zip of [name, Buffer] entries, deflated, written the way any zip tool does. */
function zip(entries) {
  const locals = [];
  const central = [];
  let off = 0;
  for (const [name, data] of entries) {
    const comp = zlib.deflateRawSync(data);
    const n = Buffer.from(name, "utf8");
    const crc = zlib.crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(n.length, 26);
    locals.push(lh, n, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(off, 42);
    central.push(ch, n);
    off += 30 + n.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

let site;
before(async () => {
  site = await HAXCMS.loadSite("extract-demo", true);
  assert.ok(site && site.manifest, "site created");
});
after(() => fs.removeSync(testRoot));

test("archive.extract writes a package under a site folder and leaves out what a site file may not be", async () => {
  const photo = Buffer.alloc(300 * 1024);
  for (let i = 0; i < photo.length; i++) photo[i] = (i * 2654435761) >>> 24;
  const pkg = zip([
    ["imsmanifest.xml", Buffer.from("<manifest/>")],
    ["content/index.html", Buffer.from("<p>hi</p>")],
    ["content/img/photo.jpg", photo],
    ["../escape.html", Buffer.from("x")],
    ["content/.htaccess", Buffer.from("x")],
    ["content/run.php", Buffer.from("x")],
    ["content/My Image.png", Buffer.from("x")],
  ]);
  const files = path.join(site.siteDirectory, "files");
  fs.ensureDirSync(files);
  fs.writeFileSync(path.join(files, "pkg.zip"), pkg);

  const h = await pluginSystem.host(site, { user: null });
  const writer = {
    id: "fx-extract",
    manifest: { capabilities: ["files:write"] },
  };
  // a zip already in the site is the source, read in place
  const source = h.archiveSource(writer, { file: "files/pkg.zip" });
  assert.equal(source.path, path.join(site.siteDirectory, "files/pkg.zip"));
  const out = await h.extractToSite(writer, source, {
    to: "files/scorm/abc",
  });
  assert.deepEqual(Object.keys(out.files), [
    "files/scorm/abc/imsmanifest.xml",
    "files/scorm/abc/content/index.html",
    "files/scorm/abc/content/img/photo.jpg",
  ]);
  assert.ok(
    fs
      .readFileSync(path.join(files, "scorm/abc/content/img/photo.jpg"))
      .equals(photo),
    "streamed byte for byte",
  );
  assert.deepEqual(
    out.skipped.map((s) => s.entry),
    [
      "../escape.html",
      "content/.htaccess",
      "content/run.php",
      "content/My Image.png",
    ],
  );
  assert.ok(!fs.existsSync(path.join(files, "escape.html")));
  assert.ok(!fs.existsSync(path.join(files, "scorm/abc/content/run.php")));

  const reader = { id: "fx-reader", manifest: { capabilities: [] } };
  await assert.rejects(
    () => h.extractToSite(reader, source, { to: "files/scorm/x" }),
    /files:write/,
  );
  assert.throws(
    () => h.archiveSource(reader, { file: "files/pkg.zip" }),
    /files:read/,
  );
  await assert.rejects(
    () => h.extractToSite(writer, source, { to: "files/../x" }),
    /files\//,
  );
  assert.throws(
    () => h.archiveSource(writer, { file: "../outside.zip" }),
    /files\//,
  );
});
