"use strict";

// DRAFT plugin platform (contingent on https://github.com/haxtheweb/haxcms-plugins/pull/15).
//
// Runs the spec's backend fixtures against a REAL site in a temp HAXCMS_ROOT (no catalog plugin is needed):
//   - saveNode fires page.before.save: fx-backend stores its declared metadata.plugins field in site.json,
//     and a vetoing plugin (fx-vetoer) stops the write with 409
//   - updateAlternateFormats fires rebuild.after: fx-backend writes its managed file into the site folder
//   - deleteNode fires page.before.delete (veto) and page.after.delete
//   - plugin operations are mounted under x/api/v1/plugins/<id>/: fx-backend's notes keep personal data at the
//     spec's siteData path, and security comes from the operation's declaration
//   - /.well-known/<reserved name>: fx-well-known answers once its required issuer is set
//
// Constraints honored: CommonJS (.cjs), require(), node:test + node:assert/strict, no optional chaining.

const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-platform-"));
process.env.HAXCMS_ROOT = testRoot + "/";
// the plugin spec this backend carries (src/lib/plugins/spec, haxtheweb/issues#3450)
const spec = path.join(__dirname, "..", "..", "src", "lib", "plugins", "spec");
process.env.HAXCMS_PLUGIN_DIRS = [
  path.join(spec, "conformance", "fixtures", "fx-backend"),
  path.join(spec, "conformance", "fixtures", "fx-vetoer"),
  path.join(spec, "conformance", "reference", "example"),
  path.join(spec, "conformance", "fixtures", "fx-well-known"),
].join(path.delimiter);

const { HAXCMS } = require("../../src/lib/HAXCMS.js");
// plugin records, secrets and the deployment config live in HAXcms's system config folder
HAXCMS.configDirectory = path.join(testRoot, "_config");
fs.ensureDirSync(HAXCMS.configDirectory);
const configDir = HAXCMS.configDirectory;
const saveNode = require("../../src/siteRoutes/v1/routes/saveNode.js");
const deleteNode = require("../../src/siteRoutes/v1/routes/deleteNode.js");
const pluginSystem = require("../../src/lib/plugins/pluginSystem.js");
const { mountPluginRoutes } = require("../../src/lib/plugins/pluginRoutes.js");

test.after(() => {
  fs.removeSync(testRoot);
});

function stubRes() {
  return {
    statusCode: null,
    body: null,
    sent: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      return this;
    },
    send(obj) {
      this.sent = obj;
      return this;
    },
    set(k, v) {
      this.headers[k] = v;
      return this;
    },
  };
}

function siteReq(site, body) {
  return {
    headers: { "x-haxcms-site-token": "token" },
    query: {},
    params: {},
    body: Object.assign(
      { site: { name: site.manifest.metadata.site.name } },
      body,
    ),
    haxcmsSiteApiAuth: {
      authenticated: true,
      securityLevel: "authenticated-site",
      userName: "admin",
      siteName: site.manifest.metadata.site.name,
    },
  };
}

let site;
before(async () => {
  site = await HAXCMS.loadSite("plugin-demo", true);
  assert.ok(site && site.manifest, "site created");
});

function freshSite() {
  return HAXCMS.loadSite("plugin-demo");
}

describe("plugin discovery", () => {
  // the tier names are the spec's (spec/03); an unknown tier name sorted as NaN and broke tier precedence
  test("HAXCMS_PLUGIN_DIRS plugins load in the system-contrib tier", async () => {
    pluginSystem.reset();
    const h = await pluginSystem.host(await freshSite(), { user: null });
    assert.equal(h.get("fx-vetoer").tier, "system-contrib");
    const { dirs } = pluginSystem.pluginDirsFor(null, testRoot);
    for (const d of dirs)
      assert.ok(
        [
          "haxiam-core",
          "haxiam-contrib",
          "system-optional",
          "system-core",
          "system-contrib",
          "site",
        ].includes(d.tier),
        `${d.path}: ${d.tier}`,
      );
  });
});

describe("core save points fire plugin hooks", () => {
  test("page.before.save: fx-backend adds its declared field; it lands in site.json", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    const s = await freshSite();
    const page = s.manifest.items[0];
    const words = new Array(410).fill("word").join(" ");
    const res = stubRes();
    await saveNode(
      siteReq(s, {
        node: {
          id: page.id,
          body: `<page-break title="Reading" published></page-break><p>${words}</p>`,
        },
      }),
      res,
    );
    assert.equal(res.statusCode, null, JSON.stringify(res.body));
    assert.equal(res.sent.status, 200);
    const stored = JSON.parse(
      fs.readFileSync(path.join(s.siteDirectory, "site.json"), "utf8"),
    );
    const item = stored.items.find((i) => i.id === page.id);
    assert.deepEqual(item.metadata.plugins["fx-backend"], { words: 410 });
  });

  test("page.before.save: a veto stops the write with 409 and the file is unchanged", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    const s = await freshSite();
    const page = s.manifest.items[0];
    const before = fs.readFileSync(
      path.join(s.siteDirectory, page.location),
      "utf8",
    );
    const res = stubRes();
    await saveNode(
      siteReq(s, {
        node: {
          id: page.id,
          body: '<page-break title="Forbidden thing"></page-break><p>nope</p>',
        },
      }),
      res,
    );
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.data.message, "fx-vetoer: forbidden");
    assert.equal(
      fs.readFileSync(path.join(s.siteDirectory, page.location), "utf8"),
      before,
    );
  });

  test("rebuild.after: fx-backend writes its managed file into the site folder after core rewrites its files", async () => {
    const s = await freshSite();
    await s.updateAlternateFormats();
    const list = fs.readFileSync(
      path.join(s.siteDirectory, "fx-backend.txt"),
      "utf8",
    );
    // the titles of the listed pages, one per line
    assert.match(list, /^Reading$/m);
  });

  test("page.before.delete: a veto keeps the page; page.after.delete runs after a delete", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    const s = await freshSite();
    // a page the vetoer refuses to delete; added straight to site.json because the vetoer also refuses to save it
    const first = s.manifest.items[0];
    const item = JSON.parse(JSON.stringify(first));
    item.id = "item-forbidden";
    item.title = "Forbidden page";
    item.slug = "forbidden-page";
    item.location = "pages/forbidden-page/index.html";
    fs.outputFileSync(path.join(s.siteDirectory, item.location), "<p>x</p>");
    item.order = 99;
    s.manifest.items.push(item);
    await s.manifest.save(false);
    const s2 = await freshSite();
    const res = stubRes();
    await deleteNode(siteReq(s2, { node: { id: "item-forbidden" } }), res);
    assert.equal(res.statusCode, 409);
    const s3 = await freshSite();
    assert.ok(s3.loadNode("item-forbidden"), "still there");
  });

  test("page.after.delete: an allowed delete removes the page and the after hook sees it", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    const s = await freshSite();
    const item = JSON.parse(JSON.stringify(s.manifest.items[0]));
    item.id = "item-ok-delete";
    item.title = "Plain page";
    item.slug = "plain-page";
    item.location = "pages/plain-page/index.html";
    fs.outputFileSync(path.join(s.siteDirectory, item.location), "<p>x</p>");
    item.order = 100;
    s.manifest.items.push(item);
    await s.manifest.save(false);
    const res = stubRes();
    await deleteNode(
      siteReq(await freshSite(), { node: { id: "item-ok-delete" } }),
      res,
    );
    assert.equal(res.statusCode, null, JSON.stringify(res.body));
    const s3 = await freshSite();
    assert.ok(!s3.loadNode("item-ok-delete"), "gone");
  });
});

describe("plugin operations are mounted under x/api/v1/plugins/<id>/", () => {
  function mount() {
    const routes = [];
    const app = {
      all: (p, h) => routes.push({ p, h }),
      get: (p, h) => routes.push({ p, h, get: true }),
      post: (p, h) => routes.push({ p, h, post: true }),
    };
    let authState = {
      userName: "admin",
      jwt: true,
      userToken: false,
      siteToken: true,
    };
    mountPluginRoutes(app, {
      basePath: "/",
      sitesDirectory: "_sites",
      resolveSite: async () => freshSite(),
      resolveAuth: () => authState,
    });
    const siteRoute = routes.find((r) => r.p === "/x/api/v1/plugins/:plugin/*");
    const get = async (p, auth) => {
      authState = auth || {
        userName: "admin",
        jwt: true,
        userToken: false,
        siteToken: true,
      };
      const res = stubRes();
      let nextCalled = false;
      const route =
        routes.find(
          (r) => r.p === "/x/api/v1/plugins/contributions" && p === r.p,
        ) ||
        routes.find(
          (r) => r.p === "/.well-known/:name" && p.startsWith("/.well-known/"),
        );
      await route.h(
        {
          method: "GET",
          params: { name: p.split("/").pop() },
          query: {},
          body: {},
          headers: {},
        },
        res,
        () => {
          nextCalled = true;
        },
      );
      res.nextCalled = nextCalled;
      return res;
    };
    return {
      get,
      call: async (method, plugin, rest, body, auth) => {
        authState = auth || {
          userName: "admin",
          jwt: true,
          userToken: false,
          siteToken: true,
        };
        const res = stubRes();
        await siteRoute.h(
          {
            method,
            params: { plugin, 0: rest },
            query: {},
            body: body || {},
            headers: {},
          },
          res,
        );
        return res;
      },
    };
  }

  test("notes: create and list through the route; personal data at the siteData path", async () => {
    const r = mount();
    const s = await freshSite();
    const pageId = s.manifest.items[0].id;
    const created = await r.call(
      "POST",
      "fx-backend",
      `pages/${pageId}/notes`,
      { body: "Nice page" },
    );
    assert.equal(created.statusCode, 200, JSON.stringify(created.body));
    assert.equal(created.body.body, "Nice page");
    const listed = await r.call("GET", "fx-backend", `pages/${pageId}/notes`);
    assert.equal(listed.body.length, 1);
    const file = path.join(
      testRoot,
      "_config",
      "siteData",
      s.manifest.id,
      "fx-backend",
      "notes.json",
    );
    assert.ok(fs.existsSync(file), file);
    assert.equal(
      JSON.parse(fs.readFileSync(file, "utf8"))[0].authorId,
      "admin",
    );
  });

  test("security comes from the operation: a visitor cannot post; an unknown path is 404", async () => {
    const r = mount();
    const s = await freshSite();
    const pageId = s.manifest.items[0].id;
    const visitor = await r.call(
      "POST",
      "fx-backend",
      `pages/${pageId}/notes`,
      { body: "hi" },
      { userName: "", jwt: false, userToken: false, siteToken: false },
    );
    assert.equal(visitor.statusCode, 401);
    const missing = await r.call("GET", "fx-backend", "nope");
    assert.equal(missing.statusCode, 404);
  });

  test("contributions: site-surface entries and advertised contracts, without plugin ids in the contract list", async () => {
    const r = mount();
    const res = await r.get("/x/api/v1/plugins/contributions");
    assert.equal(res.statusCode, null, JSON.stringify(res.body));
    const data = res.body.data;
    // the example plugin ships a site slot (insights.section) but stays inactive until its required greeting is set,
    // and an inactive plugin contributes nothing (spec/07 separation rule)
    assert.equal(
      data.contributions.find((c) => c.id === "explosions-insights"),
      undefined,
    );
    assert.ok(data.contributions.every((c) => c.surface === "site"));
    assert.ok(
      data.contributions.find((c) => c.id === "fx-backend-insights"),
      JSON.stringify(data.contributions),
    );
    assert.deepEqual(data.contracts["insights.check"].provides, ["word.count"]);
    const visitor = await r.get("/x/api/v1/plugins/contributions", {
      userName: "",
      jwt: false,
      userToken: false,
      siteToken: false,
    });
    assert.equal(visitor.statusCode, 401);
  });

  test(".well-known: reserved names only; fx-well-known answers once its issuer is set", async () => {
    const r = mount();
    const unknown = await r.get("/.well-known/security.txt");
    assert.ok(
      unknown.nextCalled,
      "not reserved: falls through to the rest of the app",
    );
    pluginSystem.reset();
    const before = await r.get("/.well-known/oauth-authorization-server");
    // fx-well-known stays inactive until its required issuer has a value, so nothing serves the name yet
    assert.ok(before.nextCalled, JSON.stringify(before.body));
    // its settings are part of its record on the plugin entity
    fs.outputJsonSync(path.join(configDir, "plugins", "fx-well-known.json"), {
      settings: { issuer: "https://cms.example.edu" },
    });
    pluginSystem.reset();
    const meta = await r.get("/.well-known/oauth-authorization-server");
    assert.equal(meta.nextCalled, false);
    assert.deepEqual(meta.body, { issuer: "https://cms.example.edu" });
  });
});

// the system engine (spec/13 section 8b): system routes, the plugin list and dashboard contributions run with no site,
// never on some site's engine
describe("system-scope routes run on the system engine", () => {
  test("the plugin list and dashboard contributions never resolve a site", async () => {
    const routes = [];
    const app = {
      all: (p, h) => routes.push({ p, h }),
      get: (p, h) => routes.push({ p, h }),
      post: (p, h) => routes.push({ p, h, post: true }),
    };
    mountPluginRoutes(app, {
      basePath: "/",
      sitesDirectory: "_sites",
      resolveSite: async () => {
        throw new Error("a system route asked for a site");
      },
      resolveAuth: (req, site) => {
        assert.equal(site, null);
        return {
          userName: "admin",
          jwt: true,
          userToken: true,
          siteToken: false,
        };
      },
    });
    const call = async (path, query = {}) => {
      const res = stubRes();
      await routes
        .find((r) => r.p === path)
        .h({ method: "GET", params: {}, query, body: {}, headers: {} }, res);
      return res;
    };
    const list = await call("/system/api/v1/plugins");
    assert.ok(Array.isArray(list.body.data), JSON.stringify(list.body));
    assert.ok(list.body.data.length > 0, "core plugins are listed");
    // each entry carries the manifest's description and its suggests, for the Plugins screen (spec/03)
    list.body.data.forEach((entry) => {
      assert.ok("description" in entry, `${entry.id} has a description field`);
      assert.ok(Array.isArray(entry.suggests), `${entry.id} lists suggests`);
    });
    const dash = await call("/system/api/v1/plugins/contributions");
    assert.ok(
      dash.body.data.contributions.every(
        (c) => (c.surface || "dashboard") === "dashboard",
      ),
    );
    assert.deepEqual(dash.body.data.choices, {}, "no importer is on yet");
    // choices (spec/07): an importer is offered on the dashboard by title and description, with what it asks for;
    // a hidden plugin never is. The core importers' own inputs
    // are checked by the spec's conformance cases (plat-017) on this engine. Mirrors haxcms-php's
    // PluginPlatformTest::testSystemEngineOffersImporterChoices.
    const dirs = [];
    const pick = {
      "fx-pick": "implements: [import.platform]",
      "fx-pick-hidden": "hidden: true\nimplements: [import.platform]",
    };
    for (const [id, extra] of Object.entries(pick)) {
      const dir = path.join(testRoot, "pick-plugins", id);
      fs.mkdirSync(path.join(dir, "src", "nodejs"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "plugin.yaml"),
        `specVersion: "0.1.0"\nid: ${id}\nuuid: ${id === "fx-pick" ? "a5b1e0c3-6928-4d47-8bf0-2c4d7e1f5a69" : "b6c2f1d4-7a39-4e58-9c01-3d5e8f2a6b70"}\ntitle: Pick ${id}\ndescription: An importer to choose.\nversion: 0.1.0\nruntimes: [nodejs]\nentry: { nodejs: src/nodejs/index.js }\n${extra}\n`,
      );
      fs.writeFileSync(
        path.join(dir, "src", "nodejs", "index.js"),
        'export default { contracts: { "import.platform": { async convert() { return { title: "x", items: [] }; } } } };\n',
      );
      dirs.push(dir);
    }
    const before = process.env.HAXCMS_PLUGIN_DIRS;
    process.env.HAXCMS_PLUGIN_DIRS = [before, ...dirs].join(path.delimiter);
    pluginSystem.reset();
    try {
      const on = await call("/system/api/v1/plugins/contributions");
      assert.deepEqual(on.body.data.choices, {
        "import.platform": [
          {
            id: "fx-pick",
            title: "Pick fx-pick",
            description: "An importer to choose.",
          },
        ],
      });
      // the CLI and MCP ask for their own surface; anything else is the admin screens
      for (const surface of ["cli", "mcp", "nonsense"]) {
        const other = await call("/system/api/v1/plugins/contributions", {
          surface,
        });
        assert.deepEqual(
          other.body.data.choices,
          on.body.data.choices,
          surface,
        );
      }
      const h = await pluginSystem.systemHost({ user: null });
      assert.equal(h.get("fx-pick-hidden").status, "active");
      assert.deepEqual(
        h
          .contractImplementers("import.platform", { surface: "cli" })
          .map((x) => x.id),
        ["fx-pick"],
      );
    } finally {
      process.env.HAXCMS_PLUGIN_DIRS = before;
      pluginSystem.reset();
    }
  });

  test("the system engine has no site: site stores, records and rendering refuse", async () => {
    const h = await pluginSystem.systemHost({ user: null });
    assert.equal(h.site, null);
    assert.equal(h.siteInfo(), null);
    await assert.rejects(
      () => h.render({ id: "p1", content: "x" }),
      /rendering: needs a site; this is the system engine/,
    );
    await assert.rejects(
      () => h.saveEntity("page", { id: "p1", title: "x" }),
      /page records: needs a site/,
    );
    // each request gets its own view; the engine underneath is cached per HAXcms root
    assert.strictEqual(
      Object.getPrototypeOf(await pluginSystem.systemHost({ user: null })),
      Object.getPrototypeOf(h),
      "cached per HAXcms root",
    );
  });
});

// ctx.exec on a real HAXcms (spec/13): the engine checks the exec list and argument list; the host runs the command
// with no shell, files in a private {tmp} folder removed afterwards, the site folder as cwd, a minimal environment
// and a timeout. haxcms-php runs the same rules (PluginPlatformTest).
describe("ctx.exec runs listed commands", () => {
  const plugin = {
    id: "fx-exec-live",
    manifest: { capabilities: ["exec:run"], exec: [process.execPath] },
    settings: {},
    explicit: new Set(),
    form: [],
  };
  let host;
  before(async () => {
    const { HaxcmsPluginHost } = await import(
      "../../src/lib/plugins/HaxcmsPluginHost.mjs"
    );
    const dir = fs.mkdtempSync(path.join(testRoot, "exec-site-"));
    host = new HaxcmsPluginHost({
      site: {
        siteDirectory: dir,
        manifest: {
          id: "site-exec",
          title: "x",
          metadata: { site: { name: "x" } },
          items: [],
        },
      },
      root: testRoot,
      version: "0.0.0",
      liveExec: true,
    });
  });

  test("files reach {tmp}, cwd is the site, the environment is minimal, {tmp} is removed", async () => {
    const script =
      "const fs=require('fs');const t=process.argv[1];" +
      "process.stdout.write(JSON.stringify({key:fs.readFileSync(t+'/id','utf8'),mode:(fs.statSync(t+'/id').mode&0o777).toString(8)," +
      "home:process.env.HOME===t,cwd:process.cwd(),secret:process.env.HAX_SECRET_TEST||null,input:fs.readFileSync(0,'utf8')}));" +
      "process.stderr.write('warn')";
    process.env.HAX_SECRET_TEST = "leak";
    const r = await host.execFor(
      plugin,
      process.execPath,
      ["-e", script, "{tmp}"],
      {
        files: { id: { content: "KEY" } },
        input: "hello",
      },
    );
    delete process.env.HAX_SECRET_TEST;
    assert.equal(r.code, 0);
    assert.equal(r.stderr, "warn");
    const out = JSON.parse(r.stdout);
    assert.deepEqual(
      {
        key: out.key,
        mode: out.mode,
        home: out.home,
        secret: out.secret,
        input: out.input,
      },
      { key: "KEY", mode: "600", home: true, secret: null, input: "hello" },
    );
    assert.equal(fs.realpathSync(out.cwd), fs.realpathSync(host.site.path));
    assert.deepEqual(host.execCalls.slice(-1)[0].args.slice(-1), ["<tmp>"]);
  });

  test("a non-zero exit is returned, a timeout kills and throws, cwd and file names stay inside", async () => {
    const r = await host.execFor(plugin, process.execPath, [
      "-e",
      "process.exit(3)",
    ]);
    assert.equal(r.code, 3);
    await assert.rejects(
      host.execFor(
        plugin,
        process.execPath,
        ["-e", "setTimeout(()=>{},10000)"],
        { timeout: 200 },
      ),
      /timed out after 200 ms/,
    );
    await assert.rejects(
      host.execFor(plugin, process.execPath, ["-e", "1"], { cwd: ".." }),
      /cwd must be inside the site folder/,
    );
    await assert.rejects(
      host.execFor(plugin, process.execPath, ["-e", "1"], {
        files: { "../x": { content: "" } },
      }),
      /not a plain file name/,
    );
    await assert.rejects(
      host.execFor(plugin, "sh", ["-c", "id"]),
      /may not run "sh"/,
    );
  });
});

// One engine serves every request for a site, so a request's user must not live on it (spec/13 section 8c). Each
// request here carries its own credentials and the two overlap; with the user kept on the shared engine, both notes
// were written as the same author.
describe("overlapping requests keep their own user", () => {
  test("two people posting a note at the same moment are each the author of their own", async () => {
    const routes = [];
    const app = {
      all: (p, h) => routes.push({ p, h }),
      get: (p, h) => routes.push({ p, h }),
      post: (p, h) => routes.push({ p, h }),
    };
    mountPluginRoutes(app, {
      basePath: "/",
      sitesDirectory: "_sites",
      resolveSite: async () => freshSite(),
      resolveAuth: (req) => ({
        userName: req.who,
        jwt: true,
        userToken: false,
        siteToken: true,
      }),
    });
    const siteRoute = routes.find((r) => r.p === "/x/api/v1/plugins/:plugin/*");
    const s = await freshSite();
    const pageId = s.manifest.items[0].id;
    const post = async (who) => {
      const res = stubRes();
      await siteRoute.h(
        {
          who,
          method: "POST",
          params: { plugin: "fx-backend", 0: `pages/${pageId}/notes` },
          query: {},
          body: { body: `from ${who}` },
          headers: {},
        },
        res,
      );
      return res;
    };
    for (let round = 0; round < 10; round++) {
      const [a, b] = await Promise.all([post("alice"), post("bob")]);
      assert.equal(a.statusCode, 200, JSON.stringify(a.body));
      assert.equal(a.body.authorId, "alice", `round ${round}`);
      assert.equal(b.body.authorId, "bob", `round ${round}`);
    }
  });

  test("a view has its own user and shares the engine's plugins and stores", async () => {
    const s = await freshSite();
    const alice = await pluginSystem.host(s, { user: { id: "alice" } });
    const bob = await pluginSystem.host(s, { user: { id: "bob" } });
    assert.equal(alice.user.id, "alice");
    assert.equal(bob.user.id, "bob");
    assert.equal(alice.plugins, bob.plugins);
    assert.equal(alice.memory, bob.memory);
  });
});

// The plugin registry (spec/03): what is installed, what is on, and the routes that change it. fx-exec and
// fx-optional are installed the way a deployment installs a plugin, as folders under <HAXCMS_ROOT>/_plugins/.
describe("the plugin registry: installed is not enabled", () => {
  const authAll = {
    userName: "admin",
    jwt: true,
    userToken: true,
    siteToken: true,
  };
  let routes;
  let auth;
  const find = (p) => routes.find((r) => r.p === p);
  const run = async (p, params) => {
    const res = stubRes();
    await find(p).h(
      {
        method: "POST",
        params: params || {},
        query: {},
        body: {},
        headers: {},
      },
      res,
    );
    return res;
  };
  const entry = (res, id) => res.body.data.find((e) => e.id === id);

  before(() => {
    for (const id of ["fx-exec", "fx-optional"]) {
      fs.copySync(
        path.join(spec, "conformance", "fixtures", id),
        path.join(testRoot, "_plugins", id),
      );
    }
    pluginSystem.reset();
    routes = [];
    const app = {
      all: (p, h) => routes.push({ p, h }),
      get: (p, h) => routes.push({ p, h }),
      post: (p, h) => routes.push({ p, h }),
    };
    auth = authAll;
    mountPluginRoutes(app, {
      basePath: "/",
      sitesDirectory: "_sites",
      resolveSite: async () => freshSite(),
      resolveAuth: () => auth,
    });
  });

  test("a plugin dropped into _plugins is available: listed, not loaded, no routes", async () => {
    const list = await run("/system/api/v1/plugins");
    assert.equal(list.statusCode, null, JSON.stringify(list.body));
    const e = entry(list, "fx-exec");
    assert.equal(e.status, "available");
    assert.equal(e.enabled, false);
    assert.deepEqual(e.needs, ["backend", "process"]);
    assert.deepEqual(e.targets, {
      server: "full",
      desktop: "full",
      cli: "full",
      browser: "no",
    });
    const res = stubRes();
    await find("/x/api/v1/plugins/:plugin/*").h(
      {
        method: "POST",
        params: { plugin: "fx-exec", 0: "run/echo" },
        query: {},
        body: {},
        headers: {},
      },
      res,
    );
    assert.equal(res.statusCode, 404);
  });

  test("the registry needs both credentials; a site's registry needs the site token", async () => {
    auth = { userName: "admin", jwt: true, userToken: false, siteToken: false };
    assert.equal((await run("/system/api/v1/plugins")).statusCode, 401);
    assert.equal((await run("/x/api/v1/plugins")).statusCode, 401);
    assert.equal(
      (
        await run("/system/api/v1/plugins/:plugin/enable", {
          plugin: "fx-exec",
        })
      ).statusCode,
      401,
    );
    auth = authAll;
  });

  test("enable for the system: its record on the plugin entity, active in every site, a site cannot turn it off", async () => {
    const on = await run("/system/api/v1/plugins/:plugin/enable", {
      plugin: "fx-exec",
    });
    assert.equal(on.statusCode, null, JSON.stringify(on.body));
    assert.equal(on.body.data.status, "active");
    assert.equal(on.body.data.scope, "system");
    const record = JSON.parse(
      fs.readFileSync(path.join(configDir, "plugins", "fx-exec.json"), "utf8"),
    );
    assert.equal(record.enabled, true);
    assert.equal(record.by, "admin");
    assert.ok(record.enabledAt && record.version !== undefined);
    assert.deepEqual(pluginSystem.records.enabledIds(configDir, null), [
      "fx-exec",
    ]);
    const inSite = await run("/x/api/v1/plugins");
    assert.equal(entry(inSite, "fx-exec").status, "active");
    const off = await run("/x/api/v1/plugins/:plugin/disable", {
      plugin: "fx-exec",
    });
    assert.equal(off.statusCode, 409, JSON.stringify(off.body));
  });

  test("enable for one site: its record is private (siteData), never in the site folder, and counted by the system", async () => {
    const on = await run("/x/api/v1/plugins/:plugin/enable", {
      plugin: "fx-optional",
    });
    assert.equal(on.statusCode, null, JSON.stringify(on.body));
    assert.equal(on.body.data.scope, "site");
    const s = await freshSite();
    assert.deepEqual(pluginSystem.records.enabledIds(configDir, s), [
      "fx-optional",
    ]);
    assert.ok(
      fs.existsSync(
        path.join(
          configDir,
          "siteData",
          String(s.manifest.id),
          "plugins",
          "fx-optional.json",
        ),
      ),
      "the site's record is under siteData/<site uuid>/plugins",
    );
    assert.ok(
      !fs.existsSync(path.join(s.siteDirectory, "_config", "plugins")),
      "nothing about the site's plugins is written in the site folder",
    );
    const system = await run("/system/api/v1/plugins");
    assert.equal(entry(system, "fx-optional").status, "available");
    assert.deepEqual(entry(system, "fx-optional").sites, [
      path.basename(s.siteDirectory),
    ]);
  });

  test("disable: the record says off and the plugin is off again; unknown ids are 404", async () => {
    const off = await run("/system/api/v1/plugins/:plugin/disable", {
      plugin: "fx-exec",
    });
    assert.equal(off.statusCode, null, JSON.stringify(off.body));
    assert.equal(off.body.data.enabled, false);
    assert.deepEqual(pluginSystem.records.enabledIds(configDir, null), []);
    assert.equal(
      pluginSystem.records.read(configDir, null, "fx-exec").enabled,
      false,
    );
    const siteOff = await run("/x/api/v1/plugins/:plugin/disable", {
      plugin: "fx-optional",
    });
    assert.equal(siteOff.statusCode, null, JSON.stringify(siteOff.body));
    const s = await freshSite();
    assert.deepEqual(pluginSystem.records.enabledIds(configDir, s), []);
    const missing = await run("/system/api/v1/plugins/:plugin/enable", {
      plugin: "no-such-plugin",
    });
    assert.equal(missing.statusCode, 404);
    const odd = await run("/system/api/v1/plugins/:plugin/enable", {
      plugin: "../etc",
    });
    assert.equal(odd.statusCode, 404);
  });

  test("a site whose id is claimed by another site folder gets none of that site's plugin records", async () => {
    const s = await freshSite();
    await pluginSystem.records.markEnabled(configDir, s, "fx-optional", {
      version: "1.0.0",
    });
    const copy = path.join(path.dirname(s.siteDirectory), "claimed-copy");
    fs.copySync(s.siteDirectory, copy);
    const twin = { siteDirectory: copy, id: s.manifest.id };
    assert.deepEqual(pluginSystem.records.enabledIds(configDir, twin), []);
    assert.equal(
      pluginSystem.records.secretsFile(configDir, twin, "fx-optional"),
      null,
    );
    await assert.rejects(
      pluginSystem.records.markEnabled(configDir, twin, "fx-optional"),
    );
    fs.removeSync(copy);
    await pluginSystem.records.markDisabled(configDir, s, "fx-optional");
  });

  test("a blocked plugin cannot be enabled", async () => {
    const file = path.join(configDir, "plugins", "plugins.yaml");
    fs.writeFileSync(file, "version: 1\nblocked: [fx-exec]\n");
    pluginSystem.reset();
    const on = await run("/system/api/v1/plugins/:plugin/enable", {
      plugin: "fx-exec",
    });
    assert.equal(on.statusCode, 409, JSON.stringify(on.body));
    fs.writeFileSync(file, "version: 1\n");
    pluginSystem.reset();
  });
});

// Settings, front-end files, anonymous limits and store writes over the routes (spec/13 sections 5, 7 and 8).
describe("settings, assets, rate limits and stores over the routes", () => {
  const authAll = {
    userName: "admin",
    jwt: true,
    userToken: true,
    siteToken: true,
  };
  let routes;
  let auth;
  const find = (p) => routes.find((r) => r.p === p);
  const run = async (p, req) => {
    const res = stubRes();
    res.sendBody = null;
    await find(p).h(
      Object.assign(
        { method: "GET", params: {}, query: {}, body: {}, headers: {} },
        req || {},
      ),
      res,
    );
    return res;
  };

  before(async () => {
    fs.copySync(
      path.join(spec, "conformance", "fixtures", "fx-tally"),
      path.join(testRoot, "_plugins", "fx-tally"),
    );
    pluginSystem.reset();
    routes = [];
    const app = {
      all: (p, h) => routes.push({ p, h }),
      get: (p, h) => routes.push({ p, h }),
      post: (p, h) => routes.push({ p: `POST ${p}`, h }),
    };
    auth = authAll;
    mountPluginRoutes(app, {
      basePath: "/",
      sitesDirectory: "_sites",
      resolveSite: async () => freshSite(),
      resolveAuth: () => auth,
    });
    const on = await run("POST /system/api/v1/plugins/:plugin/enable", {
      params: { plugin: "fx-tally" },
    });
    assert.equal(on.statusCode, null, JSON.stringify(on.body));
  });

  test("a secret setting is saved outside the config file, never sent back, and kept when left empty", async () => {
    const before = await run("/system/api/v1/plugins/:plugin/settings", {
      params: { plugin: "example" },
    });
    assert.equal(before.statusCode, null, JSON.stringify(before.body));
    assert.deepEqual(before.body.data.values.apiKey, {
      secret: true,
      set: false,
    });
    const saved = await run("POST /system/api/v1/plugins/:plugin/settings", {
      params: { plugin: "example" },
      body: { values: { apiKey: "k-12345-secret" } },
    });
    assert.equal(saved.statusCode, null, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.data.values.apiKey, {
      secret: true,
      set: true,
    });
    assert.ok(
      !JSON.stringify(saved.body).includes("k-12345-secret"),
      "the secret came back",
    );
    const secrets = path.join(
      testRoot,
      "_config",
      "plugins",
      "secrets",
      "example.json",
    );
    assert.equal(
      JSON.parse(fs.readFileSync(secrets, "utf8")).apiKey,
      "k-12345-secret",
    );
    assert.equal(
      fs.statSync(secrets).mode & 0o077,
      0,
      "the secrets file is readable by others",
    );
    // the record keeps the plain settings and never the secret
    const record = path.join(configDir, "plugins", "example.json");
    assert.ok(fs.existsSync(record), "the settings went to the plugin record");
    assert.ok(!fs.readFileSync(record, "utf8").includes("k-12345-secret"));
    // after a restart the secret is read back from its own file
    pluginSystem.reset();
    const again = await run("POST /system/api/v1/plugins/:plugin/settings", {
      params: { plugin: "example" },
      body: { values: { apiKey: "" } },
    });
    assert.deepEqual(again.body.data.values.apiKey, {
      secret: true,
      set: true,
    });
    assert.equal(
      JSON.parse(fs.readFileSync(secrets, "utf8")).apiKey,
      "k-12345-secret",
    );
    auth = { userName: "admin", jwt: true, userToken: false, siteToken: true };
    assert.equal(
      (
        await run("/system/api/v1/plugins/:plugin/settings", {
          params: { plugin: "example" },
        })
      ).statusCode,
      401,
    );
    auth = authAll;
  });

  test("assets: a listed front-end file is served with its type; anything else is 404", async () => {
    const ok = await run("/x/api/v1/plugins/:plugin/assets/*", {
      params: { plugin: "fx-tally", 0: "fx-tally-board.js" },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.headers["Content-Type"], "text/javascript");
    assert.equal(ok.headers["X-Content-Type-Options"], "nosniff");
    assert.match(String(ok.sent), /fx-tally-board/);
    for (const bad of [
      "unlisted.js",
      "edited.js",
      "../config/openapi.yaml",
      "img/../../src/nodejs/index.js",
      "sneaky.php",
      ".env",
    ]) {
      const res = await run("/x/api/v1/plugins/:plugin/assets/*", {
        params: { plugin: "fx-tally", 0: bad },
      });
      assert.equal(res.statusCode, 404, bad);
    }
    const off = await run("/x/api/v1/plugins/:plugin/assets/*", {
      params: { plugin: "fx-exec", 0: "x.js" },
    });
    assert.equal(off.statusCode, 404);
  });

  test("the contract: a plugin's operations at their mounted paths, as JSON or YAML, to a signed-in caller only", async () => {
    const one = await run("/x/api/v1/plugins/:plugin/openapi.json", {
      path: "/x/api/v1/plugins/fx-tally/openapi.json",
      params: { plugin: "fx-tally" },
    });
    assert.equal(one.statusCode, 200, JSON.stringify(one.body));
    assert.deepEqual(Object.keys(one.body.paths), [
      "/x/api/v1/plugins/fx-tally/burst",
      "/x/api/v1/plugins/fx-tally/careless",
      "/x/api/v1/plugins/fx-tally/vote",
    ]);
    assert.equal(
      one.body.paths["/x/api/v1/plugins/fx-tally/vote"].post.operationId,
      "fxTallyVote",
    );
    const asYaml = await run("/x/api/v1/plugins/:plugin/openapi.yaml", {
      path: "/x/api/v1/plugins/fx-tally/openapi.yaml",
      params: { plugin: "fx-tally" },
    });
    assert.equal(asYaml.statusCode, 200);
    assert.equal(
      asYaml.headers["Content-Type"],
      "application/yaml; charset=utf-8",
    );
    assert.match(String(asYaml.sent), /fxTallyVote/);
    // every plugin that is on, for the scope asked: fx-tally has nothing at system scope
    const site = await run("/x/api/v1/plugins/openapi.json", {
      path: "/x/api/v1/plugins/openapi.json",
    });
    assert.equal(site.statusCode, 200);
    assert.ok(site.body.paths["/x/api/v1/plugins/fx-tally/vote"]);
    const system = await run("/system/api/v1/plugins/openapi.json", {
      path: "/system/api/v1/plugins/openapi.json",
    });
    assert.equal(system.statusCode, 200);
    assert.ok(
      Object.keys(system.body.paths).every(
        (k) => k.indexOf("/system/api/v1/plugins/") === 0,
      ),
    );
    for (const missing of [
      ["/x/api/v1/plugins/:plugin/openapi.json", "fx-absent"],
      ["/system/api/v1/plugins/:plugin/openapi.json", "fx-tally"],
    ]) {
      const res = await run(missing[0], {
        path: "/openapi.json",
        params: { plugin: missing[1] },
      });
      assert.equal(res.statusCode, 404, missing.join(" "));
    }
    auth = { userName: "", jwt: false, userToken: false, siteToken: false };
    for (const p of [
      "/x/api/v1/plugins/openapi.json",
      "/system/api/v1/plugins/openapi.json",
      "/x/api/v1/plugins/:plugin/openapi.json",
    ]) {
      const res = await run(p, {
        path: "/openapi.json",
        params: { plugin: "fx-tally" },
      });
      assert.equal(res.statusCode, 401, p);
    }
    auth = authAll;
  });

  test("an anonymous caller is limited per address; the store file is written whole", async () => {
    auth = { userName: "", jwt: false, userToken: false, siteToken: false };
    const vote = (ip) =>
      run("/x/api/v1/plugins/:plugin/*", {
        method: "POST",
        ip,
        params: { plugin: "fx-tally", 0: "vote" },
      });
    const first = await Promise.all([
      vote("203.0.113.5"),
      vote("203.0.113.5"),
      vote("203.0.113.5"),
    ]);
    assert.deepEqual(
      first.map((r) => r.statusCode),
      [200, 200, 200],
    );
    const over = await vote("203.0.113.5");
    assert.equal(over.statusCode, 429);
    assert.ok(Number(over.headers["retry-after"]) > 0);
    assert.equal((await vote("203.0.113.9")).statusCode, 200);
    auth = authAll;
    const s = await freshSite();
    const dir = path.join(
      testRoot,
      "_config",
      "siteData",
      s.manifest.id,
      "fx-tally",
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(dir, "tally.json"), "utf8")),
      { n: 4 },
    );
    assert.deepEqual(
      fs.readdirSync(dir),
      ["tally.json"],
      "a temp file was left behind",
    );
  });
});

// An outline save and a new page are page events (spec/06): the page hooks fire for each page inside one bulk
// transaction whose origin names the operation, a veto refuses the whole save before anything is written, and
// what the hooks return is not applied.
describe("outline saves and new pages fire the page hooks", () => {
  const saveOutline = require("../../src/siteRoutes/v1/routes/saveOutline.js");
  const createNode = require("../../src/siteRoutes/v1/routes/createNode.js");
  const logOf = async (s) => (await pluginSystem.host(s, { user: null })).log;
  const count = (log, text) => log.filter((l) => l.message === text).length;

  // its own site: earlier tests leave a page named "forbidden" in the shared one
  const outlineSite = () => HAXCMS.loadSite("plugin-outline");

  before(async () => {
    assert.ok(await HAXCMS.loadSite("plugin-outline", true));
    fs.copySync(
      path.join(spec, "conformance", "fixtures", "fx-probe-a"),
      path.join(testRoot, "_plugins", "fx-probe-a"),
    );
    pluginSystem.reset();
    const on = await pluginSystem.enable(null, "fx-probe-a", {});
    assert.equal(on.status, 200, JSON.stringify(on));
  });

  test("saveOutline: one transaction, a before and an after hook per page, and the outline saved as sent", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    const s = await outlineSite();
    const items = JSON.parse(JSON.stringify(s.manifest.items));
    items.push({
      id: "item-new-from-outline",
      title: "Added in the outline",
      parent: null,
      order: items.length,
      indent: 0,
    });
    const from = (await logOf(s)).length;
    const res = stubRes();
    await saveOutline(siteReq(s, { items }), res);
    assert.equal(res.statusCode, null, JSON.stringify(res.body));
    assert.equal(res.body.status, 200);
    const after = await outlineSite();
    assert.equal(after.manifest.items.length, items.length);
    assert.ok(
      after.manifest.items.some((i) => i.title === "Added in the outline"),
    );
    const log = (await logOf(after)).slice(from);
    assert.equal(count(log, "fx-probe-a:page.before.save"), items.length);
    assert.equal(count(log, "fx-probe-a:page.after.save"), items.length);
    // one transaction for the whole save (spec/06): started once, and ended once, after the last after hook
    assert.equal(count(log, "fx-probe-a:transaction.before.start"), 1);
    assert.equal(count(log, "fx-probe-a:transaction.after.end"), 1);
    // the activity line counts the page that changed, not every page the
    // outline sent (haxtheweb/issues#3508)
    const core = log.filter((l) => l.plugin === "core").map((l) => l.message);
    const line = core.find((m) => /^Outline saved on site /.test(m));
    assert.ok(line, JSON.stringify(core));
    assert.match(line, /: 1 page created$/);
    const messages = log.map((l) => l.message);
    assert.ok(
      messages.lastIndexOf("fx-probe-a:page.after.save") <
        messages.indexOf("fx-probe-a:transaction.after.end"),
    );
    const order = log
      .map((l) => l.message)
      .filter((m) => /fx-probe-a:(page|transaction\.before\.start)/.test(m));
    assert.equal(order[0], "fx-probe-a:transaction.before.start");
    assert.ok(
      order.lastIndexOf("fx-probe-a:page.before.save") <
        order.indexOf("fx-probe-a:page.after.save"),
    );
  });

  // haxtheweb/issues#3565: the hooks fire for the full rebuilds (after the changed pages, and at the end), not for
  // the llms.txt step inside the managed files
  test("saveOutline: the rebuild hooks fire once per full rebuild", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    const reasons = [];
    const real = pluginSystem.rebuild;
    t.mock.method(pluginSystem, "rebuild", async (site, reason, opts) => {
      reasons.push(reason);
      return real(site, reason, opts);
    });
    const s = await outlineSite();
    const items = JSON.parse(JSON.stringify(s.manifest.items));
    items[0].title = "Renamed for rebuild count";
    reasons.length = 0;
    const res = stubRes();
    await saveOutline(siteReq(s, { items }), res);
    assert.equal(res.body.status, 200, JSON.stringify(res.body));
    assert.deepEqual(reasons, ["save", "save"]);
    // managed files alone: the caller tells plugins
    reasons.length = 0;
    await s.rebuildManagedFiles();
    assert.deepEqual(reasons, []);
    await s.updateAlternateFormats("rss");
    assert.deepEqual(reasons, ["rss"]);
  });

  test("saveOutline: a veto refuses the whole save and site.json is untouched", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    const s = await outlineSite();
    const file = path.join(s.siteDirectory, "site.json");
    const stored = fs.readFileSync(file, "utf8");
    const items = JSON.parse(JSON.stringify(s.manifest.items));
    items[0].title = "Renamed, and should not be";
    items.push({
      id: "item-forbidden",
      title: "forbidden page",
      parent: null,
      order: items.length,
      indent: 0,
    });
    const res = stubRes();
    await saveOutline(siteReq(s, { items }), res);
    assert.equal(res.statusCode, 409, JSON.stringify(res.body));
    assert.equal(res.body.data.message, "fx-vetoer: forbidden");
    assert.equal(fs.readFileSync(file, "utf8"), stored);
    assert.ok(
      !fs.existsSync(path.join(s.siteDirectory, "pages", "forbidden-page")),
    );
  });

  test("createNode: the new page goes through page.before.save and a veto refuses it", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    const s = await outlineSite();
    const before = s.manifest.items.length;
    const from = (await logOf(s)).length;
    const ok = stubRes();
    await createNode(siteReq(s, { node: { title: "Made by createNode" } }), ok);
    assert.equal(
      ok.sent && ok.sent.status,
      200,
      JSON.stringify(ok.body || ok.sent),
    );
    const log = (await logOf(await outlineSite())).slice(from);
    assert.equal(count(log, "fx-probe-a:page.before.save"), 1);
    assert.equal(count(log, "fx-probe-a:page.after.save"), 1);
    const no = stubRes();
    await createNode(
      siteReq(await outlineSite(), { node: { title: "forbidden" } }),
      no,
    );
    assert.equal(no.statusCode, 409, JSON.stringify(no.body || no.sent));
    assert.equal((await outlineSite()).manifest.items.length, before + 1);
  });
});

// Files, site lifecycle, sign-in and git commits fire their hooks from core (spec/06): a before hook can refuse,
// an after hook is told, and with the plugin off nothing fires.
describe("files, site lifecycle, sign-in and git commits fire their hooks", () => {
  const files = require("../../src/siteRoutes/v1/files.js");
  const archiveSite = require("../../src/systemRoutes/v1/routes/archiveSite.js");
  const cloneSite = require("../../src/systemRoutes/v1/routes/cloneSite.js");
  const downloadSite = require("../../src/systemRoutes/v1/routes/downloadSite.js");
  const loginRoute = require("../../src/systemRoutes/v1/routes/login.js");
  const logoutRoute = require("../../src/systemRoutes/v1/routes/logout.js");
  const eventSite = () => HAXCMS.loadSite("plugin-events");
  const siteLog = async (s) => (await pluginSystem.host(s, { user: null })).log;
  const systemLog = async () =>
    (await pluginSystem.systemHost({ user: null })).log;
  const heard = (log, hook) =>
    log.filter((l) => l.message === "fx-core-events:" + hook).length;
  const put = (s, name) => {
    const dir = path.join(s.siteDirectory, "files");
    fs.ensureDirSync(dir);
    fs.writeFileSync(path.join(dir, name), "data");
    return "files/" + name;
  };

  before(async () => {
    assert.ok(await HAXCMS.loadSite("plugin-events", true));
    fs.copySync(
      path.join(spec, "conformance", "fixtures", "fx-core-events"),
      path.join(testRoot, "_plugins", "fx-core-events"),
    );
    pluginSystem.reset();
    const on = await pluginSystem.enable(null, "fx-core-events", {});
    assert.equal(on.status, 200, JSON.stringify(on));
  });

  test("a file operation fires the file hooks; a veto leaves the file alone", async () => {
    const s = await eventSite();
    const kept = put(s, "forbidden.txt");
    await assert.rejects(
      () => files.performFileOperation(s, kept, { operation: "delete" }, 90),
      (e) => e.status === 409 && e.message === "fx-core-events: forbidden",
    );
    assert.ok(fs.existsSync(path.join(s.siteDirectory, kept)));
    const from = (await siteLog(s)).length;
    const gone = put(s, "plain.txt");
    const result = await files.performFileOperation(
      s,
      gone,
      { operation: "delete" },
      90,
    );
    assert.equal(result.data.deleted, true);
    assert.ok(!fs.existsSync(path.join(s.siteDirectory, gone)));
    const log = (await siteLog(await eventSite())).slice(from);
    assert.equal(heard(log, "file.before.delete"), 1);
    assert.equal(heard(log, "file.after.delete"), 1);
    // a change to a file that stays is a save
    const renamed = put(s, "before.txt");
    await files.performFileOperation(
      s,
      renamed,
      { operation: "rename", newName: "after" },
      90,
    );
    const log2 = (await siteLog(await eventSite())).slice(from);
    assert.equal(heard(log2, "file.before.save"), 1);
    assert.equal(heard(log2, "file.after.save"), 1);
  });

  test("a git commit fires git.before.commit and git.after.commit; a veto leaves the work uncommitted", async () => {
    const s = await eventSite();
    const from = (await siteLog(s)).length;
    // something to commit, and an identity to commit as
    put(s, "committed.txt");
    for (const k of ["AUTHOR", "COMMITTER"]) {
      process.env["GIT_" + k + "_NAME"] = "Test";
      process.env["GIT_" + k + "_EMAIL"] = "test@example.invalid";
    }
    await s.gitCommit("Page added");
    const log = (await siteLog(await eventSite())).slice(from);
    assert.equal(heard(log, "git.before.commit"), 1);
    assert.equal(heard(log, "git.after.commit"), 1);
    await s.gitCommit("forbidden");
    const log2 = (await siteLog(await eventSite())).slice(from);
    assert.equal(heard(log2, "git.before.commit"), 2);
    assert.equal(heard(log2, "git.after.commit"), 1);
  });

  test("duplicate and export tell the site's plugins; create, sign-in and sign-out tell the system's", async (t) => {
    const s = await eventSite();
    const from = (await siteLog(s)).length;
    const zip = stubRes();
    await downloadSite({ body: { site: { name: "plugin-events" } } }, zip);
    assert.equal(zip.sent && zip.sent.status, 200, JSON.stringify(zip.body));
    const copy = stubRes();
    await cloneSite({ body: { site: { name: "plugin-events" } } }, copy);
    assert.equal(copy.sent && copy.sent.status, 200, JSON.stringify(copy.body));
    const log = (await siteLog(await eventSite())).slice(from);
    assert.equal(heard(log, "site.before.export"), 1);
    assert.equal(heard(log, "site.after.export"), 1);
    assert.equal(heard(log, "site.before.duplicate"), 1);
    const copyLog = await siteLog(await HAXCMS.loadSite(copy.sent.data.name));
    assert.equal(heard(copyLog, "site.after.duplicate"), 1);

    const sysFrom = (await systemLog()).length;
    const made = await pluginSystem.event(null, "site.before.create", {
      name: "fine",
      title: "Fine",
    });
    assert.equal(made.veto, null);
    const refused = await pluginSystem.event(null, "site.before.create", {
      name: "forbidden",
      title: "No",
    });
    assert.equal(refused.veto.message, "fx-core-events: forbidden");

    t.mock.method(HAXCMS, "testLoginAsync", async () => true);
    t.mock.method(HAXCMS, "setRefreshTokenCookie", () => {});
    t.mock.method(HAXCMS, "getSessionRequestTokens", async () => ({
      userToken: "t",
    }));
    const ok = stubRes();
    await loginRoute({ body: { username: "ada", password: "x" } }, ok);
    assert.equal(ok.statusCode, null, JSON.stringify(ok.body));
    assert.ok(ok.body && ok.body.jwt);
    const no = stubRes();
    await loginRoute({ body: { username: "forbidden", password: "x" } }, no);
    assert.equal(no.statusCode, 403, JSON.stringify(no.body));
    assert.equal(no.body.data.message, "fx-core-events: forbidden");
    assert.equal(no.body.jwt, undefined);
    const sysLog = (await systemLog()).slice(sysFrom);
    assert.equal(heard(sysLog, "site.before.create"), 2);
    assert.equal(heard(sysLog, "user.before.login"), 2);
    assert.equal(heard(sysLog, "user.after.login"), 1);

    // sign-out ends the session before any plugin hears of it
    t.mock.method(HAXCMS, "decodeRefreshToken", () => ({
      user: "ada",
      family: "f1",
    }));
    let revoked = 0;
    t.mock.method(HAXCMS, "revokeRefreshSession", () => {
      revoked += 1;
    });
    const out = stubRes();
    logoutRoute({ cookies: { haxcms_refresh_token: "r" } }, out);
    assert.equal(revoked, 1);
    assert.equal(out.sent.data, "loggedout");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(
      heard((await systemLog()).slice(sysFrom), "user.after.logout"),
      1,
    );
  });

  test("archive: a veto keeps the site where it is; otherwise the system hears it is archived", async () => {
    assert.ok(await HAXCMS.loadSite("forbidden-archive", true));
    const no = stubRes();
    await archiveSite({ body: { site: { name: "forbidden-archive" } } }, no);
    assert.equal(no.statusCode, 409, JSON.stringify(no.body || no.sent));
    assert.ok(
      fs.existsSync(
        path.join(
          HAXCMS.HAXCMS_ROOT,
          HAXCMS.sitesDirectory,
          "forbidden-archive",
        ),
      ),
    );
    assert.ok(await HAXCMS.loadSite("plain-archive", true));
    const sysFrom = (await systemLog()).length;
    const ok = stubRes();
    await archiveSite({ body: { site: { name: "plain-archive" } } }, ok);
    assert.equal(ok.sent && ok.sent.status, 200, JSON.stringify(ok.body));
    assert.equal(
      heard((await systemLog()).slice(sysFrom), "site.after.archive"),
      1,
    );
  });

  test("restore: a veto keeps the site archived; otherwise the system hears it is back", async () => {
    const {
      restoreArchivedSite,
    } = require("../../src/systemRoutes/v1/routes/archivedSites.js");
    const archived = path.join(HAXCMS.HAXCMS_ROOT, HAXCMS.archivedDirectory);
    const live = path.join(HAXCMS.HAXCMS_ROOT, HAXCMS.sitesDirectory);
    // an archive a plugin refuses to bring back
    fs.ensureDirSync(path.join(archived, "forbidden-restore"));
    fs.writeFileSync(
      path.join(archived, "forbidden-restore", "site.json"),
      JSON.stringify({
        id: "forbidden-restore-id",
        title: "Old",
        metadata: { site: { name: "forbidden-restore" } },
        items: [],
      }),
    );
    let sysFrom = (await systemLog()).length;
    const no = stubRes();
    await restoreArchivedSite(
      { params: { archivedName: "forbidden-restore" } },
      no,
    );
    assert.equal(no.statusCode, 409, JSON.stringify(no.body || no.sent));
    assert.equal(no.body.data.plugin, "fx-core-events");
    assert.ok(fs.existsSync(path.join(archived, "forbidden-restore")));
    assert.ok(!fs.existsSync(path.join(live, "forbidden-restore")));
    let log = (await systemLog()).slice(sysFrom);
    assert.equal(heard(log, "site.before.restore"), 1);
    assert.equal(heard(log, "site.after.restore"), 0);
    // one that comes back: archive a live site, then restore it
    assert.ok(await HAXCMS.loadSite("plain-restore", true));
    const gone = stubRes();
    await archiveSite({ body: { site: { name: "plain-restore" } } }, gone);
    assert.equal(gone.sent && gone.sent.status, 200, JSON.stringify(gone.body));
    assert.ok(!fs.existsSync(path.join(live, "plain-restore")));
    sysFrom = (await systemLog()).length;
    const ok = stubRes();
    await restoreArchivedSite(
      { params: { archivedName: "plain-restore" } },
      ok,
    );
    assert.equal(ok.sent && ok.sent.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.sent.data.detail, "Site restored");
    assert.ok(fs.existsSync(path.join(live, "plain-restore", "site.json")));
    assert.ok(!fs.existsSync(path.join(archived, "plain-restore")));
    log = (await systemLog()).slice(sysFrom);
    assert.equal(heard(log, "site.before.restore"), 1);
    assert.equal(heard(log, "site.after.restore"), 1);
  });

  test("with plugins off nothing fires and nothing is refused", async () => {
    process.env.HAXCMS_PLUGINS = "off";
    try {
      const r = await pluginSystem.event(null, "site.before.create", {
        name: "forbidden",
      });
      assert.equal(r.veto, null);
      const s = await eventSite();
      const kept = "files/forbidden.txt";
      const result = await files.performFileOperation(
        s,
        kept,
        { operation: "delete" },
        90,
      );
      assert.equal(result.data.deleted, true);
    } finally {
      delete process.env.HAXCMS_PLUGINS;
    }
  });
});

// A build that cannot load the plugin engine (a bundle that leaves it out) has the plugin system off: saves go on
// as if nothing were installed, instead of every save failing.
describe("without the plugin engine, plugins are off and saves go on", () => {
  test("nothing listens, nothing is refused, and it is said once", async (t) => {
    const state = pluginSystem._state;
    const saved = {
      engine: state.engine,
      engineMissing: state.engineMissing,
      loadEngine: state.loadEngine,
    };
    const said = [];
    t.mock.method(console, "error", (m) => said.push(String(m)));
    pluginSystem.reset();
    state.engine = null;
    state.engineMissing = undefined;
    state.loadEngine = async () => {
      throw new Error("Cannot find module HaxcmsPluginHost.mjs");
    };
    try {
      const s = await HAXCMS.loadSite("plugin-events");
      assert.equal(await pluginSystem.engineAvailable(), false);
      assert.equal(await pluginSystem.listening(s), false);
      const pre = await pluginSystem.before(
        s,
        "page",
        { id: "p", title: "forbidden" },
        null,
      );
      assert.equal(pre.veto, null);
      assert.equal(pre.record.title, "forbidden");
      const many = await pluginSystem.beforeMany(s, "page", [
        { op: "create", record: { id: "p", title: "forbidden" } },
      ]);
      assert.equal(many.veto, null);
      const ev = await pluginSystem.event(null, "site.before.create", {
        name: "forbidden",
      });
      assert.equal(ev.veto, null);
      assert.equal(await pluginSystem.rebuild(s), null);
      assert.equal(said.length, 1);
      assert.match(said[0], /plugins are off/);
    } finally {
      state.engine = saved.engine;
      state.engineMissing = saved.engineMissing;
      state.loadEngine = saved.loadEngine;
      pluginSystem.reset();
    }
  });
});

// The log (spec/13, log.sink): what plugins and core write reaches a plugin that implements log.sink when one is
// on, and costs nothing when none is.
describe("the log reaches a log sink, from plugins and from core", () => {
  const got = async () =>
    (await pluginSystem.systemHost({ user: null })).log
      .map((l) => l.message)
      .filter((m) => m.indexOf("fx-log-sink got") === 0);

  test("with no sink on, core's entry goes nowhere", async () => {
    pluginSystem.reset();
    assert.equal(
      await pluginSystem.log(null, "warn", "nobody is listening"),
      true,
      "a plugin is on, so the entry was taken",
    );
    assert.deepEqual(await got(), []);
  });

  test("with a sink on, it receives core's entries and what other plugins log in hooks", async () => {
    fs.copySync(
      path.join(spec, "conformance", "fixtures", "fx-log-sink"),
      path.join(testRoot, "_plugins", "fx-log-sink"),
    );
    pluginSystem.reset();
    const on = await pluginSystem.enable(null, "fx-log-sink", {});
    assert.equal(on.status, 200, JSON.stringify(on));
    assert.equal(
      await pluginSystem.log(null, "error", "site.json could not be written"),
      true,
    );
    await pluginSystem.event(null, "site.before.create", { name: "logged" });
    const lines = await got();
    assert.ok(
      lines.includes(
        "fx-log-sink got [error] core: site.json could not be written",
      ),
      lines.join("\n"),
    );
    assert.ok(
      lines.includes(
        "fx-log-sink got [info] fx-core-events: fx-core-events:site.before.create",
      ),
      lines.join("\n"),
    );
    // the sink never receives its own entries
    assert.ok(!lines.some((l) => l.indexOf("] fx-log-sink:") !== -1));
  });

  test("core's activity goes to the sink at info: site events by name, records by title and id", async () => {
    await pluginSystem.event(null, "site.after.create", {
      name: "activity-site",
    });
    await pluginSystem.event(null, "site.after.archive", {
      name: "activity-site",
      archivedName: "activity-site-2",
    });
    await pluginSystem.event(null, "site.after.restore", {
      name: "activity-site",
    });
    await pluginSystem.event(null, "user.after.login", { name: "ada" });
    const lines = await got();
    assert.ok(
      lines.includes(
        "fx-log-sink got [info] core: Site restored: activity-site",
      ),
      lines.join("\n"),
    );
    assert.ok(
      lines.includes(
        "fx-log-sink got [info] core: Site created: activity-site",
      ),
      lines.join("\n"),
    );
    assert.ok(
      lines.includes(
        "fx-log-sink got [info] core: Site archived: activity-site (as activity-site-2)",
      ),
      lines.join("\n"),
    );
    // haxtheweb/issues#3542 H4: plain words, never an operation's code name
    const site = { manifest: { metadata: { site: { name: "blog" } } } };
    assert.equal(
      pluginSystem.recordActivity(
        "file",
        "update",
        { id: "u2", name: "new.png", path: "files/new.png" },
        { id: "u1", name: "old.png", path: "files/old.png" },
        site,
      ),
      "File renamed: files/old.png → files/new.png on site blog",
    );
    assert.equal(
      pluginSystem.recordActivity(
        "file",
        "update",
        { id: "u1", name: "a.png", path: "files/a.png", operation: "scale" },
        { id: "u1", name: "a.png", path: "files/a.png" },
        site,
      ),
      "File resized: a.png (u1) on site blog",
    );
    // haxtheweb/issues#3546: an operation says what it did, not "saved"
    for (const [operation, said] of [
      ["rotate-90", "File rotated"],
      ["duplicate", "File duplicated"],
    ]) {
      assert.equal(
        pluginSystem.recordActivity(
          "file",
          "update",
          { id: "u1", name: "a.png", path: "files/a.png", operation },
          { id: "u1", name: "a.png", path: "files/a.png" },
          site,
        ),
        `${said}: a.png (u1) on site blog`,
      );
    }
    for (const [locked, said] of [
      [true, "Page locked"],
      [false, "Page unlocked"],
    ]) {
      assert.equal(
        pluginSystem.recordActivity(
          "page",
          "update",
          { id: "item-1", title: "Intro", metadata: { locked } },
          { id: "item-1", title: "Intro", metadata: {} },
          site,
          "setLocked",
        ),
        `${said}: Intro (item-1) on site blog`,
      );
    }
    // a save with no operation of its own is still a save
    assert.equal(
      pluginSystem.recordActivity(
        "page",
        "update",
        { id: "item-1", title: "Intro" },
        { id: "item-1", title: "Intro" },
        site,
      ),
      "Page saved: Intro (item-1) on site blog",
    );
    assert.equal(
      pluginSystem.recordActivity(
        "site",
        "update",
        { id: "u", metadata: { site: { name: "blog" } } },
        {},
        site,
      ),
      "Site settings saved: blog",
    );
    assert.equal(
      pluginSystem.bulkActivity(
        "page",
        "saveOutline",
        [
          ["update", 2],
          ["delete", 1],
        ],
        site,
      ),
      "Outline saved on site blog: 2 pages saved, 1 deleted",
    );
    assert.equal(
      pluginSystem.bulkActivity("page", "createNode", [["create", 1]], site),
      "Pages added on site blog: 1 page created",
    );
    assert.equal(
      pluginSystem.bulkActivity("page", "somethingElse", [], site),
      "Bulk change on site blog: no pages changed",
    );
    // sign-ins are not activity: no user names in the log
    assert.ok(!lines.some((l) => l.indexOf("ada") !== -1));
    assert.equal(
      pluginSystem.activityLabel("page", { id: "item-1", title: "Intro" }),
      "Intro (item-1)",
    );
    assert.equal(
      pluginSystem.activityLabel("site", {
        id: "u",
        metadata: { site: { name: "my-site" } },
      }),
      "my-site",
    );
    assert.equal(
      pluginSystem.activityLabel("page", { id: "x", title: "y".repeat(200) })
        .length,
      "y".repeat(80).length + 1 + " (x)".length,
    );
  });

  test("the engine's in-memory log stays bounded", async () => {
    const h = await pluginSystem.systemHost({ user: null });
    for (let i = 0; i < 1200; i++) {
      h.log.push({ level: "info", plugin: "core", message: "filler " + i });
    }
    await pluginSystem.settle(h);
    assert.ok(h.log.length <= 1000, String(h.log.length));
  });

  test("a site that lists a plugin missing, inactive or limited here gets one warning per plugin", () => {
    const h = {
      log: [],
      get: (id) =>
        ({
          on: { id: "on", status: "active", limited: [] },
          off: { id: "off", status: "disabled", limited: [] },
          part: { id: "part", status: "active", limited: [{ key: "x" }] },
        })[id] || undefined,
    };
    pluginSystem.siteListWarnings(
      h,
      { name: "moved", manifest: { metadata: { site: { name: "moved" } } } },
      ["on", "off", "gone", "part", "gone"],
    );
    assert.deepEqual(
      h.log.map((e) => [e.level, e.plugin, e.message]),
      [
        [
          "warn",
          "core",
          "site moved lists the plugin gone, which is not installed here",
        ],
        [
          "warn",
          "core",
          "site moved lists the plugin off, which is disabled here",
        ],
        [
          "warn",
          "core",
          "site moved lists the plugin part, which is limited here",
        ],
      ],
    );
  });

  test("a command says nothing of a plugin that only needs a server", (t) => {
    const was = process.env.HAXCMS_TARGET;
    t.after(() => {
      if (was === undefined) {
        delete process.env.HAXCMS_TARGET;
      } else {
        process.env.HAXCMS_TARGET = was;
      }
    });
    const warnings = (target) => {
      process.env.HAXCMS_TARGET = target;
      const h = {
        log: [],
        get: (id) =>
          ({
            comments: { status: "inactive" },
            part: { status: "active", limited: [{ key: "x" }] },
          })[id],
      };
      pluginSystem.siteListWarnings(h, { name: "s" }, [
        "comments",
        "part",
        "gone",
      ]);
      return h.log.map((e) => e.message.replace(/.*plugin /, ""));
    };
    assert.deepEqual(warnings("cli"), ["gone, which is not installed here"]);
    assert.equal(warnings("server").length, 3);
  });

  test("core's entries name files inside the HAXcms root, never by absolute path", () => {
    const coreLog = require("../../src/lib/coreLog.js");
    const { HAXCMS } = require("../../src/lib/HAXCMS.js");
    const root = path.resolve(HAXCMS.HAXCMS_ROOT);
    assert.equal(
      coreLog.relativePath(path.join(root, "_sites", "a", "site.json")),
      "_sites/a/site.json",
    );
    assert.equal(
      coreLog.relativePath(
        path.join(HAXCMS.configDirectory, "settings", "x.json"),
      ),
      "config/settings/x.json",
    );
    assert.equal(coreLog.relativePath("/elsewhere/secret.txt"), "secret.txt");
    const msg = coreLog.cleanMessage(
      "EACCES: open '" +
        path.join(root, "_sites", "a", "site.json") +
        "'\nnext line",
    );
    assert.equal(msg, "EACCES: open '_sites/a/site.json' next line");
    assert.equal(coreLog.cleanMessage("x".repeat(400)).length, 301);
  });

  test("with plugins off nothing is logged", async () => {
    process.env.HAXCMS_PLUGINS = "off";
    try {
      assert.equal(await pluginSystem.log(null, "info", "x"), false);
    } finally {
      delete process.env.HAXCMS_PLUGINS;
    }
  });
});

// Every other place core writes site.json or a page fires the same hooks as the main saves (spec/06): the site
// settings screens are manifest saves, and block edits, restored revisions, item details and the slug clean-up
// are page saves.
describe("settings screens and the other page writes fire the manifest and page hooks", () => {
  const saveEditorSettings = require("../../src/siteRoutes/v1/routes/saveEditorSettings.js");
  const siteRoutes = require("../../src/siteRoutes/v1/site.js");
  const probeConfig = path.join(configDir, "plugins", "fx-probe-a.json");
  const hooksSite = () => HAXCMS.loadSite("plugin-settings");
  const heardBy = async (s, id, hook) =>
    (await pluginSystem.host(s, { user: null })).log.filter(
      (l) => l.message === id + ":" + hook,
    ).length;
  // settings are part of the plugin's record, beside enabled: change only them
  const setProbe = (settings) => {
    const record = fs.existsSync(probeConfig)
      ? JSON.parse(fs.readFileSync(probeConfig, "utf8"))
      : {};
    fs.outputJsonSync(probeConfig, { ...record, settings });
    pluginSystem.reset();
  };

  before(async () => {
    assert.ok(await HAXCMS.loadSite("plugin-settings", true));
    for (const id of ["fx-probe-a", "fx-vetoer"]) {
      fs.copySync(
        path.join(spec, "conformance", "fixtures", id),
        path.join(testRoot, "_plugins", id),
      );
      pluginSystem.reset();
      const on = await pluginSystem.enable(null, id, {});
      assert.ok(on.status === 200 || on.status === 409, JSON.stringify(on));
    }
    setProbe({});
  });

  test("a theme changed on any screen fires theme.before.change, and a veto refuses the write", async () => {
    const s = await hooksSite();
    const stored = () => HAXCMS.loadSite("plugin-settings");
    const from = await heardBy(s, "fx-probe-a", "theme.before.change");
    // a save that leaves the theme alone is a manifest save and not a theme change
    s.manifest.metadata.site.updated = 1;
    const plain = await pluginSystem.siteSave(s, { stored });
    assert.equal(plain.veto, null);
    await plain.after();
    assert.equal(await heardBy(s, "fx-probe-a", "theme.before.change"), from);
    // the theme changes
    const t = await hooksSite();
    t.manifest.metadata.theme = Object.assign({}, t.manifest.metadata.theme, {
      element: "clean-two",
    });
    const themed = await pluginSystem.siteSave(t, { stored });
    assert.equal(themed.veto, null);
    assert.equal(
      await heardBy(t, "fx-probe-a", "theme.before.change"),
      from + 1,
    );
    // and a plugin can refuse it
    setProbe({ "theme.before.change": "veto" });
    const u = await hooksSite();
    u.manifest.metadata.theme = Object.assign({}, u.manifest.metadata.theme, {
      element: "clean-two",
    });
    const refused = await pluginSystem.siteSave(u, { stored });
    assert.equal(refused.veto.message, "fx-probe-a says no");
  });

  test("a settings screen goes through the manifest hooks and still saves", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    // the probe would refuse a theme change; this screen does not change the theme
    setProbe({ "theme.before.change": "veto" });
    const s = await hooksSite();
    const res = stubRes();
    await saveEditorSettings(
      siteReq(s, { platform: { audience: "expert" } }),
      res,
    );
    assert.equal(res.statusCode, null, JSON.stringify(res.body));
    assert.equal(res.body.status, 200);
    assert.equal(
      (await hooksSite()).manifest.metadata.platform.audience,
      "expert",
    );
    setProbe({});
  });

  test("editing one site field in place goes through the manifest hooks; a veto writes nothing", async () => {
    const {
      updateSiteDetails,
    } = require("../../src/siteRoutes/v1/siteDetails.js");
    // refuses a site title with "forbidden" in it, and says when it was asked
    const guard = path.join(testRoot, "_plugins", "fx-site-guard");
    fs.outputFileSync(
      path.join(guard, "plugin.yaml"),
      [
        'specVersion: "0.1.0"',
        "id: fx-site-guard",
        "uuid: 7c2f4b1e-93a8-4d57-8e21-5f0b6c9d3a14",
        "title: fx-site-guard (test fixture)",
        "description: Refuses a site title that contains forbidden.",
        "version: 0.1.0",
        "runtimes: [nodejs]",
        "entry:",
        "  nodejs: src/nodejs/index.js",
        "hooks:",
        "  - name: manifest.before.save",
        "  - name: manifest.after.save",
        "",
      ].join("\n"),
    );
    fs.outputFileSync(
      path.join(guard, "src", "nodejs", "index.js"),
      `const title = (r) => String((r && r.title) || "");
export default { hooks: {
  "manifest.before.save": (ctx) => {
    ctx.log.info("asked " + title(ctx.previous) + " > " + title(ctx.subject));
    if (/forbidden/i.test(title(ctx.subject))) return ctx.veto("that title is not allowed");
  },
  "manifest.after.save": (ctx) => { ctx.log.info("saved " + title(ctx.subject)); },
} };
`,
    );
    pluginSystem.reset();
    const on = await pluginSystem.enable(null, "fx-site-guard", {});
    assert.equal(on.status, 200, JSON.stringify(on));
    pluginSystem.reset();
    try {
      const rename = async (title) => {
        const res = stubRes();
        await updateSiteDetails(
          siteReq(await hooksSite(), { operation: "setTitle", title }),
          res,
        );
        return res;
      };
      const heard = async () =>
        (await pluginSystem.host(await hooksSite(), { user: null })).log
          .map((l) => l.message)
          .filter((m) => /^(asked|saved) /.test(m));
      const was = (await hooksSite()).manifest.title;
      assert.equal((await rename("Renamed in place")).statusCode, 200);
      assert.equal((await hooksSite()).manifest.title, "Renamed in place");
      // the before hook compares with what is on disk
      assert.deepEqual(await heard(), [
        `asked ${was} > Renamed in place`,
        "saved Renamed in place",
      ]);
      const refused = await rename("A forbidden title");
      assert.equal(refused.statusCode, 409);
      assert.deepEqual(refused.body.data, {
        message: "that title is not allowed",
        plugin: "fx-site-guard",
      });
      assert.equal((await hooksSite()).manifest.title, "Renamed in place");
      assert.equal((await heard()).length, 3, "and nothing was saved");
    } finally {
      await pluginSystem.disable(null, "fx-site-guard", {});
      fs.removeSync(guard);
      pluginSystem.reset();
    }
  });

  test("a page write outside the page save fires the page hooks; a veto refuses it", async () => {
    const s = await hooksSite();
    const page = s.manifest.items[0];
    const from = await heardBy(s, "fx-probe-a", "page.before.save");
    const ok = await pluginSystem.pageSave(
      s,
      Object.assign({}, page, { content: "<p>new</p>" }),
      page,
    );
    assert.equal(ok.veto, null);
    await ok.after();
    assert.equal(await heardBy(s, "fx-probe-a", "page.before.save"), from + 1);
    assert.equal((await heardBy(s, "fx-probe-a", "page.after.save")) > 0, true);
    const no = await pluginSystem.pageSave(
      s,
      Object.assign({}, page, { title: "forbidden" }),
      page,
    );
    assert.equal(no.veto.message, "fx-vetoer: forbidden");
  });

  test("the slug clean-up is one transaction of page saves, and a veto leaves site.json alone", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    const s = await hooksSite();
    const file = path.join(s.siteDirectory, "site.json");
    // two pages with slugs the clean-up will change
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    // a second page next to the one a new site starts with
    json.items.push(
      Object.assign({}, json.items[0], {
        id: "item-second-page",
        title: "Second page",
        order: 1,
      }),
    );
    json.items[0].slug = "stale-slug-one";
    json.items[1].slug = "stale-slug-two";
    fs.writeFileSync(file, JSON.stringify(json, null, 2));
    const req = async (body) => {
      const site = await hooksSite();
      const r = siteReq(site, body || {});
      r.params = {};
      // the route resolves its site from the multisite path
      r.originalUrl =
        "/" + HAXCMS.sitesDirectory + "/plugin-settings/x/api/v1/site";
      return r;
    };
    const startsNow = async () =>
      (await pluginSystem.host(await hooksSite(), { user: null })).log.filter(
        (l) => l.message === "fx-probe-a:transaction.before.start",
      ).length;
    const startsBefore = await startsNow();
    const res = stubRes();
    await siteRoutes.normalizeSiteSlugs(await req(), res);
    assert.equal(res.statusCode, null, JSON.stringify(res.body));
    const changed = res.body.data.changes.length;
    assert.ok(changed >= 2, JSON.stringify(res.body.data));
    // spec/06: one transaction for the whole clean-up, its before and after hooks inside it
    assert.equal((await startsNow()) - startsBefore, 1);
    // a page a plugin refuses stops the whole clean-up
    const again = JSON.parse(fs.readFileSync(file, "utf8"));
    again.items[0].slug = "stale-again";
    again.items[0].title = "forbidden";
    fs.writeFileSync(file, JSON.stringify(again, null, 2));
    const before = fs.readFileSync(file, "utf8");
    const no = stubRes();
    await siteRoutes.normalizeSiteSlugs(await req(), no);
    assert.equal(no.statusCode, 409, JSON.stringify(no.body));
    assert.equal(no.body.data.message, "fx-vetoer: forbidden");
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });
});

// describe.before (spec/06): what a site tells machines is core's schema.org graph, and a plugin can add what the
// site sells. Core keeps a plugin's graph only while it is a list of typed nodes, and writes it escaped.
describe("describe.before lets a plugin say what a site sells", () => {
  const JSONOutlineSchemaItem = require("../../src/lib/JSONOutlineSchemaItem.js");
  const describeSite = () => HAXCMS.loadSite("plugin-describe");
  const graphOf = (metadata) => {
    const m = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(
      metadata,
    );
    assert.ok(m, "the page carries a schema.org graph");
    return JSON.parse(m[1])["@graph"];
  };
  const page = (id) => {
    const item = new JSONOutlineSchemaItem();
    item.id = id;
    item.slug = id;
    item.title = "A page";
    return item;
  };

  before(async () => {
    assert.ok(await HAXCMS.loadSite("plugin-describe", true));
    fs.copySync(
      path.join(spec, "conformance", "fixtures", "fx-describe"),
      path.join(testRoot, "_plugins", "fx-describe"),
    );
    pluginSystem.reset();
    const on = await pluginSystem.enable(null, "fx-describe", {});
    assert.equal(on.status, 200, JSON.stringify(on));
  });

  test("the plugin's Service and Offer are in the graph, and its text cannot end the script", async () => {
    const s = await describeSite();
    const metadata = await s.getSiteMetadata(
      page("p1"),
      "https://example.com/",
    );
    const graph = graphOf(metadata);
    const service = graph.find((n) => n["@type"] === "Service");
    assert.ok(service, JSON.stringify(graph));
    assert.equal(service.offers.price, "75");
    assert.ok(graph.some((n) => n["@type"] === "WebSite"));
    assert.ok(!metadata.includes("</script><b>"));
    assert.ok(metadata.includes("\\u003c/script>"));
    const log = (await pluginSystem.host(s, { user: null })).log;
    assert.ok(
      log.some((l) => /^fx-describe saw .*Service/.test(String(l.message))),
      "describe.after sees the final graph",
    );
  });

  test("a result that is not a graph is refused and core's graph is written", async () => {
    const s = await describeSite();
    const graph = graphOf(
      await s.getSiteMetadata(page("bad"), "https://example.com/"),
    );
    assert.ok(graph.some((n) => n["@type"] === "WebSite"));
    assert.ok(!graph.some((n) => n["@type"] === "Service"));
    const log = (await pluginSystem.host(s, { user: null })).log;
    assert.ok(
      log.some((l) =>
        String(l.message).includes(
          "describe.before: a hook returned a graph that is not a list of typed nodes",
        ),
      ),
    );
  });

  test("with plugins off the graph is core's own", async () => {
    process.env.HAXCMS_PLUGINS = "off";
    try {
      const graph = graphOf(
        await (
          await describeSite()
        ).getSiteMetadata(page("p1"), "https://example.com/"),
      );
      assert.ok(!graph.some((n) => n["@type"] === "Service"));
    } finally {
      delete process.env.HAXCMS_PLUGINS;
    }
  });
});

describe("core answers import.file for Markdown", () => {
  let host;
  before(async () => {
    const { HaxcmsPluginHost } = await import(
      "../../src/lib/plugins/HaxcmsPluginHost.mjs"
    );
    const dir = fs.mkdtempSync(path.join(testRoot, "core-md-site-"));
    host = new HaxcmsPluginHost({
      site: {
        siteDirectory: dir,
        manifest: {
          id: "site-core-md",
          title: "x",
          metadata: { site: { name: "x" } },
          items: [],
        },
      },
      root: testRoot,
      version: "0.0.0",
    });
  });

  test("coreImportFile runs core's Markdown import: front matter title, markdown-it HTML, empty and binary refused", async () => {
    const md =
      '---\ntitle: "Field notes"\n---\nHello *there*.\n\n# Part two\n\nMore `code` here.\n';
    assert.deepEqual(
      await host.coreImportFile({
        name: "notes.md",
        data: Buffer.from(md).toString("base64"),
      }),
      {
        html: "<p>Hello <em>there</em>.</p>\n<h1>Part two</h1>\n<p>More <code>code</code> here.</p>\n",
        title: "Field notes",
      },
    );
    assert.deepEqual(
      await host.coreImportFile({ name: "empty.md", data: "" }),
      { error: "Uploaded file is empty" },
    );
    assert.deepEqual(
      await host.coreImportFile({
        name: "bin.md",
        data: Buffer.from("a\0b").toString("base64"),
      }),
      { error: "Uploaded file is not a valid text file." },
    );
  });
});

// spec/06 Traces (haxtheweb/issues#3485): an outline save is one transaction for the whole request, and its trace
// shows the site lock, the before hooks, core's real file writes, the after hooks and the response, in that order,
// with paths relative to their scope (never absolute). Recording it changes nothing the save writes.
describe("an outline save's trace", () => {
  const saveOutline = require("../../src/siteRoutes/v1/routes/saveOutline.js");
  const traceSite = () => HAXCMS.loadSite("plugin-trace");
  const traced = () =>
    JSON.parse(
      fs.readFileSync(
        path.join(configDir, "systemData", "fx-trace", "traces.json"),
        "utf8",
      ),
    );

  before(async () => {
    assert.ok(await HAXCMS.loadSite("plugin-trace", true));
    for (const id of ["fx-trace", "fx-probe-a"]) {
      fs.copySync(
        path.join(spec, "conformance", "fixtures", id),
        path.join(testRoot, "_plugins", id),
      );
    }
    pluginSystem.reset();
    for (const id of ["fx-trace", "fx-probe-a"]) {
      const on = await pluginSystem.enable(null, id, {});
      assert.equal(on.status, 200, JSON.stringify(on));
    }
  });
  after(async () => {
    await pluginSystem.disable(null, "fx-trace", {});
    pluginSystem.reset();
  });

  test("with the log plugin at info and Record traces on, an outline save is an entry and a trace", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    pluginSystem.reset();
    const on = await pluginSystem.enable(null, "log", {});
    assert.equal(on.status, 200, JSON.stringify(on));
    const saved = await pluginSystem.saveSettings(null, "log", {
      traces: true,
      level: "info",
      maxEntries: 2000,
      maxTraces: 200,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved));
    pluginSystem.reset();
    try {
      const s = await traceSite();
      const items = JSON.parse(JSON.stringify(s.manifest.items));
      items.push({
        id: "item-logged-page",
        title: "Logged page",
        parent: null,
        order: items.length,
        indent: 0,
      });
      const res = stubRes();
      await saveOutline(siteReq(s, { items }), res);
      assert.equal(res.body && res.body.status, 200, JSON.stringify(res.body));
      const sys = await pluginSystem.systemHost({ user: null });
      const list = await sys.call("logList", { query: { plugin: "core" } });
      const messages = list.body.items.map((e) => e.message);
      assert.ok(
        messages.some((m) =>
          /^Outline saved on site plugin-trace: 1 page created/.test(m),
        ),
        JSON.stringify(messages),
      );
      const traces = await sys.call("logTraceList", { query: {} });
      assert.ok(traces.body.total >= 1, JSON.stringify(traces.body));
      assert.equal(traces.body.items[0].op, "saveOutline");
    } finally {
      await pluginSystem.disable(null, "log", {});
      pluginSystem.reset();
    }
  });

  test("lock, before hooks, writes, after hooks, response: one transaction", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    const s = await traceSite();
    const items = JSON.parse(JSON.stringify(s.manifest.items));
    items.push({
      id: "item-traced-page",
      title: "Traced page",
      parent: null,
      order: items.length,
      indent: 0,
    });
    const req = siteReq(s, { items });
    req.haxSiteLockWaitedMs = 7;
    const res = stubRes();
    await saveOutline(req, res);
    assert.equal(res.body && res.body.status, 200, JSON.stringify(res.body));
    // the outline is saved as sent, traced or not
    const after = await traceSite();
    assert.equal(after.manifest.items.length, items.length);
    const t1 = traced();
    assert.equal(t1.hasTrace, true);
    assert.equal(t1.origin, "saveOutline");
    const ev = t1.events;
    const kinds = ev.map((e) => e.kind);
    assert.equal(kinds[0], "request");
    assert.equal(ev[0].op, "saveOutline");
    assert.deepEqual(
      [ev[1].kind, ev[1].lock, ev[1].scope, ev[1].waitedMs],
      ["lock", "acquired", "site", 7],
    );
    const last = ev[ev.length - 1];
    assert.deepEqual(
      [last.kind, last.op, last.status],
      ["response", "saveOutline", 200],
    );
    const released = ev[ev.length - 2];
    assert.deepEqual([released.kind, released.lock], ["lock", "released"]);
    // one transaction: started once, ended (before.end) once
    const hooks = ev.filter((e) => e.kind === "hook").map((e) => e.hook);
    assert.equal(
      hooks.filter((h) => h === "transaction.before.start").length,
      1,
    );
    assert.equal(hooks.filter((h) => h === "transaction.before.end").length, 1);
    // the writes sit between the last before hook and the first after hook
    const at = (pred) => ev.findIndex(pred);
    const lastBefore = ev
      .map((e) => /^entity\.before\./.test(e.hook || ""))
      .lastIndexOf(true);
    const firstAfter = at((e) => /^entity\.after\./.test(e.hook || ""));
    const writes = ev.map((e, i) => [e, i]).filter(([e]) => e.kind === "write");
    assert.ok(writes.length > 0);
    assert.ok(
      writes.some(([e]) => e.scope === "site" && e.path === "site.json"),
    );
    assert.ok(
      writes.some(
        ([e]) => e.scope === "site" && /^pages\/.+\/index\.html$/.test(e.path),
      ),
      JSON.stringify(writes.map(([e]) => e.path)),
    );
    for (const [e, i] of writes.filter(([e]) => e.scope === "site")) {
      assert.ok(i > lastBefore && i < firstAfter, `${e.path} at ${i}`);
    }
    // never an absolute path, a temp file or a page's content
    for (const e of ev) {
      if (e.path) {
        assert.ok(!e.path.startsWith("/") && !/\.tmp$/.test(e.path), e.path);
      }
    }
    assert.ok(!JSON.stringify(ev).includes(testRoot));
  });

  // spec/06 Traces, "Where it came from" (haxtheweb/issues#3486); mirrors
  // testAnOutlineSaveTraceSaysWhereItCameFrom in haxcms-php tests/Unit/PluginOutlineHooksTest.php
  test("a trace says where it came from: this backend and the client the request declared", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    const s = await traceSite();
    const items = JSON.parse(JSON.stringify(s.manifest.items));
    const req = siteReq(s, { items });
    req.headers["x-hax-client"] = "haxcms-mcp/1.4.0";
    const res = stubRes();
    res.req = req;
    await saveOutline(req, res);
    assert.equal(res.body && res.body.status, 200, JSON.stringify(res.body));
    const info = traced().info;
    assert.equal(info.format, 1);
    assert.deepEqual(
      [info.haxcms.runtime, info.haxcms.target],
      ["nodejs", "server"],
    );
    assert.equal(typeof info.haxcms.version, "string");
    assert.deepEqual(info.caller, {
      name: "haxcms-mcp",
      version: "1.4.0",
      declared: true,
    });
    // markup or an unknown name is never copied; with no header there is no caller
    req.headers["x-hax-client"] = "haxcms-mcp/<img src=x onerror=alert(1)>";
    const res2 = stubRes();
    res2.req = req;
    await saveOutline(req, res2);
    assert.equal(res2.body && res2.body.status, 200);
    assert.deepEqual(traced().info.caller, { name: "unknown", declared: true });
    assert.ok(!JSON.stringify(traced()).includes("onerror"));
    delete req.headers["x-hax-client"];
    const res3 = stubRes();
    res3.req = req;
    await saveOutline(req, res3);
    assert.equal(res3.body && res3.body.status, 200);
    assert.equal(traced().info.caller, undefined);
  });

  // spec/06 Traces, "Where it came from": actor (haxtheweb/issues#3486); mirrors
  // testAnOutlineSaveTraceRecordsTheActor in haxcms-php tests/Unit/PluginOutlineHooksTest.php
  test("a trace records who the request said drove it (X-HAX-Actor): agent or human, nothing else", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    const s = await traceSite();
    const items = JSON.parse(JSON.stringify(s.manifest.items));
    const req = siteReq(s, { items });
    const save = async (actor) => {
      if (actor === null) delete req.headers["x-hax-actor"];
      else req.headers["x-hax-actor"] = actor;
      const res = stubRes();
      res.req = req;
      await saveOutline(req, res);
      assert.equal(res.body && res.body.status, 200, JSON.stringify(res.body));
      return traced().info;
    };
    assert.equal((await save("Agent")).actor, "agent");
    assert.equal((await save("human")).actor, "human");
    const robot = await save("robot<b>");
    assert.equal(robot.actor, undefined);
    assert.ok(!JSON.stringify(traced()).includes("robot"));
    assert.equal((await save(null)).actor, undefined);
  });

  test("a deleted page is a delete of its file, and the save is still one transaction", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    const s = await traceSite();
    const items = JSON.parse(JSON.stringify(s.manifest.items));
    const gone = items.find((i) => i.title === "Traced page");
    assert.ok(gone);
    gone.delete = true;
    const res = stubRes();
    await saveOutline(siteReq(s, { items }), res);
    assert.equal(res.body && res.body.status, 200, JSON.stringify(res.body));
    const ev = traced().events;
    assert.ok(
      ev.some(
        (e) =>
          e.kind === "delete" && e.scope === "site" && e.path === gone.location,
      ),
      JSON.stringify(ev.filter((e) => e.kind !== "hook")),
    );
    assert.equal(
      ev.filter((e) => e.hook === "transaction.before.start").length,
      1,
    );
  });

  test("a veto is answered with its status, and nothing is written", async (t) => {
    t.mock.method(HAXCMS, "validateRequestToken", () => true);
    const s = await traceSite();
    const file = path.join(s.siteDirectory, "site.json");
    const stored = fs.readFileSync(file, "utf8");
    const items = JSON.parse(JSON.stringify(s.manifest.items));
    items.push({
      id: "item-forbidden-traced",
      title: "forbidden page",
      parent: null,
      order: items.length,
      indent: 0,
    });
    const res = stubRes();
    await saveOutline(siteReq(s, { items }), res);
    assert.equal(res.statusCode, 409, JSON.stringify(res.body));
    assert.equal(fs.readFileSync(file, "utf8"), stored);
    const ev = traced().events;
    assert.equal(ev.filter((e) => e.kind === "write").length, 0);
    assert.equal(ev[ev.length - 1].status, 409);
  });
});
