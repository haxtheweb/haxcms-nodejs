"use strict";

// createNode: a list or an object where a page's text belongs is refused
// with a 400 and nothing is written. It used to make a page named
// "[object Object]" here and a 500 in haxcms-php, which carries the same
// cases in OperationsCreateNodeContentTest.php.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const { HAXCMS, HAXCMSSite } = require("../../src/lib/HAXCMS.js");
const createNode = require("../../src/siteRoutes/v1/routes/createNode.js");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function stubRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      return this;
    },
    send(obj) {
      this.body = obj;
      return this;
    },
  };
}

async function emptySite(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-fields-"));
  const siteDir = path.join(root, "sites", "mysite");
  const manifest = fs.readJsonSync(
    path.join(REPO_ROOT, "src", "boilerplate", "site", "site.json"),
  );
  manifest.metadata = { site: { name: "mysite" }, theme: {} };
  manifest.items = [];
  fs.outputJsonSync(path.join(siteDir, "site.json"), manifest);
  const site = new HAXCMSSite();
  await site.load(path.join(root, "sites"), "/", "mysite");
  site.gitCommit = async () => true;
  site.updateAlternateFormats = async () => true;
  t.mock.method(HAXCMS, "validateRequestToken", () => true);
  t.mock.method(HAXCMS, "getActiveUserName", () => "tester");
  t.mock.method(HAXCMS, "loadSite", async () => site);
  t.after(() => fs.removeSync(root));
  return () => fs.readFileSync(path.join(siteDir, "site.json"), "utf8");
}

async function create(body) {
  const res = stubRes();
  await createNode(
    {
      headers: { "x-haxcms-site-token": "token" },
      haxcmsSiteApiAuth: { authenticated: true, userName: "tester" },
      body: Object.assign({ site: { name: "mysite" } }, body),
    },
    res,
  );
  return res;
}

[
  ["title", { node: { title: { a: 1 } } }],
  ["id", { node: { title: "A", id: ["x"] } }],
  ["contents", { node: { title: "A", contents: ["x"] } }],
  ["parent", { items: [{ title: "A", parent: ["x"] }] }],
  ["slug", { items: [{ title: "A" }, { title: "B", slug: ["x"] }] }],
].forEach(([field, body]) => {
  test("a page whose " + field + " is not text is refused", async (t) => {
    const saved = await emptySite(t);
    const before = saved();
    const res = await create(body);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.data.message, "Invalid " + field + " value");
    assert.equal(saved(), before, "nothing was written");
  });
});

test("a number, or a field left out, is still fine", async (t) => {
  await emptySite(t);
  const res = await create({
    node: { title: 2027, id: null, contents: null },
    parent: null,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(String(res.body.data.title), "2027");
});
