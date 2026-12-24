"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hax-git-history-"));
process.env.HAXCMS_ROOT = root;
for (const who of ["AUTHOR", "COMMITTER"]) {
  process.env[`GIT_${who}_NAME`] = "test";
  process.env[`GIT_${who}_EMAIL`] = "test@example.com";
}
const { HAXCMS, HAXCMSSite } = require("../../src/lib/HAXCMS.js");
const gitHistory = require("../../src/lib/gitHistory.js");
const { buildStatusRows } = require("../../src/lib/systemStatus.js");

HAXCMS.configDirectory = path.join(root, "_config");
const sites = path.join(root, "_sites");
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function makeSite(name) {
  const directory = path.join(sites, name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "site.json"), "{}");
  execFileSync("git", ["init", "-q"], { cwd: directory });
  const site = new HAXCMSSite();
  site.directory = sites;
  site.siteDirectory = directory;
  site.manifest = {
    id: `id-${name}`,
    metadata: { site: { name, git: {} } },
  };
  return site;
}
const commits = (site) =>
  Number(
    execFileSync("git", ["rev-list", "--count", "HEAD"], {
      cwd: site.siteDirectory,
    }).toString(),
  );
const change = (site, text) =>
  fs.writeFileSync(path.join(site.siteDirectory, "page.html"), text);
const failures = () => gitHistory.listFailures(HAXCMS.configDirectory, sites);
const lockOf = (site) => path.join(site.siteDirectory, ".git", "index.lock");
async function quietly(fn) {
  const original = console.error;
  const said = [];
  console.error = (line) => said.push(String(line));
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return said.join("\n");
}

test("a save with nothing to commit is not a history failure", async () => {
  const site = makeSite("same");
  await site.gitCommit("first");
  assert.equal(commits(site), 1);
  const said = await quietly(() => site.gitCommit("again"));
  assert.equal(said, "");
  assert.equal(commits(site), 1);
  assert.deepEqual(failures(), []);
});

test("a stale index.lock is removed and the change is recorded", async () => {
  const site = makeSite("stale");
  await site.gitCommit("first");
  change(site, "two");
  fs.writeFileSync(lockOf(site), "");
  const old = new Date(Date.now() - gitHistory.STALE_LOCK_MS - 1000);
  fs.utimesSync(lockOf(site), old, old);
  await site.gitCommit("second");
  assert.equal(commits(site), 2);
  assert.equal(fs.existsSync(lockOf(site)), false);
});

test("a fresh lock is left alone; the failure is logged, listed and cleared", async () => {
  const site = makeSite("busy");
  await site.gitCommit("first");
  change(site, "two");
  fs.writeFileSync(lockOf(site), "");
  const said = await quietly(async () => {
    assert.equal(await site.gitCommit("second"), true);
  });
  assert.equal(fs.existsSync(lockOf(site)), true);
  assert.match(said, /history of site busy not recorded/);
  assert.equal(said.includes(root), false, "no absolute path in the log");
  assert.deepEqual(
    failures().map((f) => f.site),
    ["busy"],
  );
  const since = failures()[0].since;
  await quietly(() => site.gitCommit("still blocked"));
  assert.equal(failures()[0].since, since, "keeps when it started");

  fs.unlinkSync(lockOf(site));
  await site.gitCommit("third");
  assert.equal(commits(site), 2);
  assert.deepEqual(failures(), []);
});

test("Status names the sites, at most five, and drops ones that are gone", () => {
  const row = (historyFailures) =>
    buildStatusRows({ gitVersion: "git version 2", historyFailures }).find(
      (r) => r.key === "git-installed",
    );
  assert.equal(row([]).tone, "ok");
  const many = ["a", "b", "c", "d", "e", "f", "g"].map((site) => ({
    site,
    since: "2026-12-23T10:00:00.000Z",
  }));
  assert.equal(row(many).tone, "warning");
  assert.match(row(many).description, /a \(since 2026-12-23\)/);
  assert.match(row(many).description, /and 2 more/);

  const records = path.join(HAXCMS.configDirectory, "tmp", "git-history");
  fs.mkdirSync(records, { recursive: true });
  fs.writeFileSync(
    path.join(records, "gone.json"),
    JSON.stringify({ site: "gone", since: "" }),
  );
  fs.writeFileSync(
    path.join(records, "up.json"),
    JSON.stringify({ site: "../_sites/same", since: "" }),
  );
  fs.writeFileSync(path.join(records, "bad.json"), "{");
  assert.deepEqual(failures(), []);
});
