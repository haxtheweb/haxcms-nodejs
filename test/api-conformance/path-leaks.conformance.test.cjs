"use strict";

// No API answer names where HAXcms is installed (haxtheweb/issues#3570).
//
// Every operation in both OpenAPI specs is called with a valid session, the
// writes with bodies made to fail in different places (helpers/path-leaks.cjs),
// and every answer, headers included, is searched for the server's folders.
//
// haxcms-php: the same requests go there when these are set
//   HAXCMS_PHP_BASE_URL   a throwaway install: the check writes and deletes
//   HAXCMS_PHP_USERNAME / HAXCMS_PHP_PASSWORD
//   HAXCMS_PHP_ROOT       its folder on the server (more than one: a comma)
//   HAXCMS_PATH_LEAKS_PHP_ONLY=1   leave haxcms-nodejs out

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const https = require("node:https");
const axios = require("axios");
const { loadSpec, headersFor } = require("./helpers/method-matrix.cjs");
const { findLeaks, probesFor } = require("./helpers/path-leaks.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SPECS = ["system", "site"].map((name) =>
  loadSpec(path.join(REPO_ROOT, `src/openapi/${name}-spec.yaml`)),
);
const PHP_BASE_URL = (process.env.HAXCMS_PHP_BASE_URL || "").replace(
  /\/+$/,
  "",
);
const VERBOSE = process.env.HAXCMS_PATH_LEAKS_VERBOSE === "1";
const SITE_NAME = "pathleaks";
// DDEV serves PHP over a self-signed certificate
const agent = new https.Agent({ rejectUnauthorized: false });

async function call(baseUrl, probe, session) {
  const headers = headersFor("valid", session);
  let data;
  if (probe.file) {
    data = new FormData();
    data.append("file-upload", new Blob([probe.file.body]), probe.file.name);
    data.append("site[name]", SITE_NAME);
  } else if (probe.json !== undefined) {
    data = JSON.stringify(probe.json);
    headers["Content-Type"] = "application/json";
  }
  try {
    const res = await axios({
      method: probe.method,
      url: baseUrl + probe.url,
      headers,
      data,
      maxRedirects: 0,
      timeout: 30000,
      responseType: "arraybuffer",
      validateStatus: () => true,
      httpsAgent: agent,
    });
    return {
      status: res.status,
      headers: res.headers,
      text: Buffer.from(res.data || "").toString("latin1"),
    };
  } catch (e) {
    return { status: 0, headers: {}, text: "", failed: e.code || String(e) };
  }
}

async function login(baseUrl, credentials) {
  const res = await axios.post(
    baseUrl + "/system/api/v1/session/login",
    { ...credentials, site: { name: SITE_NAME } },
    { httpsAgent: agent },
  );
  return res.data;
}

/** Every leak found on one backend, and how many requests were answered. */
async function sweep(baseUrl, credentials, roots) {
  let session = await login(baseUrl, credentials);
  const makeSite = () =>
    axios.post(
      baseUrl + "/system/api/v1/sites",
      {
        site: { name: SITE_NAME, theme: "clean-two" },
        build: { type: "website", structure: "course" },
      },
      {
        headers: headersFor("valid", session),
        validateStatus: () => true,
        httpsAgent: agent,
      },
    );
  await makeSite();
  session = await login(baseUrl, credentials);
  const params = {
    siteName: SITE_NAME,
    idOrSlug: "nope",
    format: "json",
    code: "en",
    themeName: "clean-two",
    webcomponentName: "accent-card",
    regionName: "header",
  };
  const manifest = await axios.get(`${baseUrl}/_sites/${SITE_NAME}/site.json`, {
    validateStatus: () => true,
    httpsAgent: agent,
  });
  const items = (manifest.data && manifest.data.items) || [];
  if (items.length) {
    params.idOrSlug = items[0].slug;
  }
  const probes = SPECS.flatMap((spec, i) =>
    probesFor(spec, {
      prefix: i === 0 ? "" : `/_sites/${SITE_NAME}`,
      params,
      siteName: SITE_NAME,
    }),
  ).sort((a, b) => Number(a.last) - Number(b.last));
  const leaks = [];
  const statuses = {};
  const notReached = [];
  let answered = 0;
  for (const probe of probes) {
    const answer = await call(baseUrl, probe, session);
    statuses[answer.status] = (statuses[answer.status] || 0) + 1;
    answered += answer.status ? 1 : 0;
    if (VERBOSE) {
      process.stdout.write(
        `# ${probe.id} -> ${answer.status || answer.failed} ${answer.text.slice(0, 160).replace(/\s+/g, " ")}\n`,
      );
    }
    if (probe.id.endsWith("(a body that works)") && answer.status !== 200) {
      notReached.push(`${probe.id} -> ${answer.status} ${answer.text}`);
    }
    findLeaks(answer, roots).forEach((leak) =>
      leaks.push(`${probe.id} -> ${answer.status} ${leak}`),
    );
  }
  return { leaks, notReached, answered, asked: probes.length, statuses };
}

test("a server path is found however it is written", () => {
  const root = "/srv/www/haxcms";
  [
    { text: `{"path":"${root}/_sites/a"}` },
    { text: '{"path":"\\/srv\\/www\\/haxcms\\/_sites"}' },
    { text: `/open?f=${encodeURIComponent(root + "/a")}` },
    { text: "", headers: { "x-file": root } },
  ].forEach((answer) => assert.equal(findLeaks(answer, [root]).length, 1));
  assert.deepEqual(findLeaks({ text: "/sites/a/site.json" }, [root]), []);
});

test(
  "haxcms-nodejs: no answer names the server's folders",
  { skip: process.env.HAXCMS_PATH_LEAKS_PHP_ONLY === "1" },
  async (t) => {
    // here, so checking haxcms-php alone needs only axios and yaml installed
    const {
      setupE2ERuntime,
      teardownE2ERuntime,
    } = require("../e2e/helpers/harness.cjs");
    const runtime = await setupE2ERuntime();
    try {
      const roots = [
        ...new Set(
          [REPO_ROOT, runtime.tempDirectory, os.homedir()].flatMap((dir) => [
            dir,
            fs.realpathSync(dir),
          ]),
        ),
      ].filter((dir) => dir.length > 1);
      const result = await sweep(runtime.baseUrl, runtime.credentials, roots);
      t.diagnostic(
        `${result.answered} of ${result.asked} answered ${JSON.stringify(result.statuses)}`,
      );
      assert.ok(result.answered > 0.98 * result.asked, "requests are answered");
      assert.deepEqual(result.notReached, [], "the working bodies still work");
      assert.deepEqual(result.leaks, []);
    } finally {
      await teardownE2ERuntime(runtime);
    }
  },
);

test(
  "haxcms-php: no answer names the server's folders",
  {
    skip:
      PHP_BASE_URL && process.env.HAXCMS_PHP_ROOT
        ? false
        : "set HAXCMS_PHP_BASE_URL and HAXCMS_PHP_ROOT to check haxcms-php",
  },
  async (t) => {
    const result = await sweep(
      PHP_BASE_URL,
      {
        username: process.env.HAXCMS_PHP_USERNAME,
        password: process.env.HAXCMS_PHP_PASSWORD,
      },
      process.env.HAXCMS_PHP_ROOT.split(","),
    );
    t.diagnostic(
      `${result.answered} of ${result.asked} answered ${JSON.stringify(result.statuses)}`,
    );
    assert.ok(result.answered > 0.98 * result.asked, "requests are answered");
    assert.deepEqual(result.notReached, [], "the working bodies still work");
    assert.deepEqual(result.leaks, []);
  },
);
