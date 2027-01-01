"use strict";

// Reading and editing a site over real HTTP, in each way haxcms-nodejs is
// deployed: the one site of a server (haxtheweb/issues#2910) and one of many,
// each at a web root, in a folder or on a vanity domain. What someone saves shows where visitors are, stays in that site, and
// is all there in the site's static copy, which has no server behind it.
// haxcms-php has the same in tests/Unit/EditingDeploymentTest.php.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const { pathProxy } = require("../_helpers/path-proxy.cjs");

const CHILD = path.join(__dirname, "../_helpers/deployment-child.cjs");
const PASSWORD = "Deploy-me-2027!";

/** A page two levels deep, and one that is not published. */
function writePages(dir) {
  const items = [
    ["two", "Two", "two", null, {}],
    ["child", "Child", "two/child", "item-two", {}],
    ["draft", "Secret plan", "draft", null, { published: false }],
  ].map(([id, name, slug, parent, metadata], order) => {
    fs.mkdirSync(path.join(dir, "pages", id), { recursive: true });
    const location = `pages/${id}/index.html`;
    fs.writeFileSync(path.join(dir, location), `<p>body of ${id}</p>`);
    return {
      id: "item-" + id,
      title: name,
      slug,
      location,
      order,
      parent,
      indent: parent ? 1 : 0,
      description: "",
      metadata,
    };
  });
  fs.writeFileSync(
    path.join(dir, "site.json"),
    JSON.stringify({
      id: "site-" + path.basename(dir),
      title: "Layout test",
      description: "",
      license: "by",
      metadata: {
        site: { name: path.basename(dir), settings: {} },
        author: {},
        theme: { element: "clean-one", variables: {} },
      },
      items,
    }),
  );
}

/** Run the child in a folder; resolves once it says something. */
async function run(t, cwd, env, args) {
  const child = spawn(process.execPath, [CHILD, ...args], { cwd, env });
  t.after(() => child.kill("SIGKILL"));
  let errors = "";
  child.stderr.on("data", (d) => (errors += d));
  for await (const line of readline.createInterface({ input: child.stdout })) {
    if (line.startsWith("ANSWER ")) {
      return JSON.parse(line.slice(7));
    }
  }
  return assert.fail(errors);
}

// one site with the files HAXcms writes for it, for every layout to start with
const made = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-editing-site-")),
);
test.after(() => fs.rmSync(made, { recursive: true, force: true }));
test.before(async () => {
  fs.mkdirSync(path.join(made, "demo"));
  writePages(path.join(made, "demo"));
  await run(
    { after() {} },
    path.join(made, "demo"),
    { ...process.env, HOME: made, USERPROFILE: made, HAXCMS_ROOT: "" },
    ["files"],
  );
});

function writeSite(dir, title = "Layout test") {
  fs.cpSync(path.join(made, "demo"), dir, {
    recursive: true,
    verbatimSymlinks: true,
  });
  const file = path.join(dir, "site.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  manifest.title = title;
  manifest.metadata.site.name = path.basename(dir);
  fs.writeFileSync(file, JSON.stringify(manifest));
}

// how a visitor reaches the site: at the server's own address of it, on its
// vanity domain, or as a folder of a larger website
const LAYOUTS = {
  "one site": { kind: "one" },
  "one site in a sub-folder": { kind: "one", at: "/course/" },
  "many sites": { kind: "many" },
  "many sites, on a vanity domain": { kind: "many", at: "/" },
  "many sites, in a folder of a website": { kind: "many", at: "/courses/a/" },
};
// HAXiam runs on haxcms-php only. A config.json that says it here is a
// mistake, and then nobody saves
const HAXIAM = { kind: "HAXiam" };

/** Start a HAXcms of this layout; `site` is the folder, `url` where it is. */
async function deploy(t, name) {
  const { kind, at } = LAYOUTS[name] || HAXIAM;
  const base = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "haxcms-editing-")),
  );
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  fs.mkdirSync(home);
  const one = kind === "one";
  const envFor = (root, user) => ({
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PORT: "0",
    NODE_ENV: "",
    VERCEL_ENV: "",
    HAXCMS_ROOT: root + "/",
    HAXCMS_RUNTIME_USERNAME: user,
    HAXCMS_RUNTIME_PASSWORD: PASSWORD,
  });
  const install = (root) => {
    const config = path.join(root, "_config");
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, ".isHAXcmsConfig"), "");
    fs.writeFileSync(
      path.join(config, "config.json"),
      JSON.stringify(kind === "HAXiam" ? { iam: true } : {}),
    );
    for (const key of ["SALT.txt", ".pk", ".rpk"]) {
      fs.writeFileSync(path.join(config, key), key + "-of-this-install");
    }
  };
  const user = kind === "HAXiam" ? "bto108" : "jo";
  const root = path.join(base, kind === "HAXiam" ? "users/bto108" : "demo");
  install(root);
  const site = one ? root : path.join(root, "_sites/demo");
  writeSite(site);
  let neighbor = null;
  if (kind === "many") {
    neighbor = path.join(root, "_sites/neighbor");
    writeSite(neighbor, "Neighbor");
  }
  const { port } = await run(t, root, envFor(root, user), ["serve"]);
  const origin = `http://127.0.0.1:${port}/`;
  const direct = origin + (one ? "" : "_sites/demo/");
  let url = direct;
  if (at) {
    const proxy = await pathProxy(direct, at);
    t.after(proxy.close);
    url = proxy.url;
  }
  return {
    base,
    root,
    site,
    neighbor,
    one,
    kind,
    user,
    origin,
    direct,
    url,
    envFor,
    install,
  };
}

async function ask(url, method = "GET", headers = {}, body = undefined) {
  const answer = await fetch(url, {
    method,
    headers: {
      accept: "text/html",
      "content-type": "application/json",
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
  const text = await answer.text();
  return { status: answer.status, text };
}

/** Sign in as the front end does, for the site at an address. */
async function signIn(origin, referer, user) {
  const login = await ask(
    origin + "system/api/v1/session/login",
    "POST",
    { accept: "application/json" },
    { username: user, password: PASSWORD },
  );
  const jwt = JSON.parse(login.text).jwt;
  assert.ok(jwt, login.text);
  const headers = { authorization: "Bearer " + jwt };
  const script = await ask(
    origin + "system/api/v1/session/connection-settings",
    "GET",
    { ...headers, accept: "application/javascript", referer },
  );
  const settings = JSON.parse(
    /window\.appSettings\s*=\s*(\{.*\});/.exec(script.text)[1],
  );
  return {
    ...headers,
    accept: "application/json",
    "x-haxcms-user-token": settings.userToken,
    "x-haxcms-site-token": settings.siteToken,
  };
}

const edit = (words) => ({
  content: `<page-break title="Child" slug="two/child" published="published"></page-break><p>${words}</p>`,
});

const has = (text, words, note = "") =>
  assert.ok(text.includes(words), `"${words}" is not there ${note}`);

const saysNothingOfTheDraft = (text, note = "") =>
  assert.ok(
    !/body of draft|Secret plan/.test(text),
    `the draft is there ${note}`,
  );

for (const name of Object.keys(LAYOUTS)) {
  test(`${name}: a visitor reads the site and nothing else`, async (t) => {
    const at = await deploy(t, name);
    for (const [address, words] of [
      ["", "body of two"],
      ["two", "body of two"],
      ["two/child", "body of child"],
    ]) {
      const page = await ask(at.url + address);
      assert.equal(page.status, 200, address);
      has(page.text, words, address);
      saysNothingOfTheDraft(page.text);
      assert.ok(!page.text.includes(at.base), "a folder of the server");
    }
    for (const address of ["nothing-here", "two/nothing"]) {
      assert.equal((await ask(at.url + address)).status, 404, address);
    }
    saysNothingOfTheDraft((await ask(at.url + "draft")).text);
    const items = await ask(at.url + "x/api/v1/items");
    assert.equal(items.status, 200, items.text);
    assert.match(items.text, /"two\/child"/);
    saysNothingOfTheDraft(items.text);
    assert.ok(!items.text.includes(at.base));
    for (const secret of [
      "_config/SALT.txt",
      "_config/.pk",
      "_config/config.json",
    ]) {
      assert.equal((await ask(at.url + secret)).status, 404, secret);
      assert.equal((await ask(at.origin + secret)).status, 404, secret);
    }
  });

  test(`${name}: what is saved shows where visitors are, stays in that site, and is in its static copy`, async (t) => {
    const at = await deploy(t, name);
    // the page a visitor saw before is not what they see after
    has((await ask(at.url + "two/child")).text, "body of child");
    const next =
      at.neighbor && fs.readFileSync(at.neighbor + "/site.json", "utf8");
    const me = await signIn(at.origin, at.direct, at.user);
    const api = at.url + "x/api/v1/";
    const saved = await ask(
      api + "content/item-child",
      "PATCH",
      me,
      edit("written anew"),
    );
    assert.equal(saved.status, 200, saved.text);
    const made = await ask(api + "items", "POST", me, {
      node: { title: "Third", location: "third" },
    });
    assert.ok([200, 201].includes(made.status), made.text);
    const renamed = await ask(api + "site/settings", "PATCH", me, {
      settings: { title: "Renamed" },
    });
    assert.equal(renamed.status, 200, renamed.text);

    const page = await ask(at.url + "two/child");
    assert.equal(page.status, 200);
    has(page.text, "written anew");
    has(page.text, "<title>Renamed | Child</title>");
    const manifest = JSON.parse(
      fs.readFileSync(at.site + "/site.json", "utf8"),
    );
    assert.equal(manifest.title, "Renamed");
    assert.ok(manifest.items.some((item) => item.title === "Third"));
    if (at.neighbor) {
      assert.equal(fs.readFileSync(at.neighbor + "/site.json", "utf8"), next);
    }

    // the static copy says the same, and nothing of where it was made
    const out = path.join(at.base, "static");
    await run(t, at.site, at.envFor(at.root, at.user), ["static", out]);
    const copy = fs.readFileSync(out + "/two/child/index.html", "utf8");
    has(copy, "written anew");
    has(copy, "<title>Renamed | Child</title>");
    assert.ok(fs.existsSync(out + "/index.html"));
    assert.ok(!fs.existsSync(out + "/draft/index.html"));
    const files = fs.readdirSync(out, { recursive: true, withFileTypes: true });
    for (const file of files.filter((f) => f.isFile())) {
      const text = fs.readFileSync(
        path.join(file.parentPath, file.name),
        "utf8",
      );
      saysNothingOfTheDraft(text, file.name);
      assert.ok(!text.includes(at.base), file.name);
      assert.doesNotMatch(text, /_sites\/demo|127\.0\.0\.1/, file.name);
    }
  });

  test(`${name}: nobody else saves`, async (t) => {
    const at = await deploy(t, name);
    const before = fs.readFileSync(at.site + "/site.json", "utf8");
    const me = await signIn(at.origin, at.direct, at.user);
    const { "x-haxcms-site-token": mine, ...noSiteToken } = me;
    const tries = { "a visitor": {}, "no site token": noSiteToken };
    if (at.neighbor) {
      const there = await signIn(
        at.origin,
        at.origin + "_sites/neighbor/",
        at.user,
      );
      assert.notEqual(there["x-haxcms-site-token"], mine);
      tries["a token for another site"] = there;
    }
    for (const [who, headers] of Object.entries(tries)) {
      const answer = await ask(
        at.url + "x/api/v1/content/item-child",
        "PATCH",
        headers,
        edit("not theirs"),
      );
      assert.ok(
        [401, 403].includes(answer.status),
        `${who}: ${answer.status} ${answer.text}`,
      );
    }
    assert.equal(
      fs.readFileSync(at.site + "/pages/child/index.html", "utf8"),
      "<p>body of child</p>",
    );
    assert.equal(fs.readFileSync(at.site + "/site.json", "utf8"), before);
    // and the same request, from the person it is for
    const ok = await ask(
      at.url + "x/api/v1/content/item-child",
      "PATCH",
      me,
      edit("mine"),
    );
    assert.equal(ok.status, 200, ok.text);
  });

  if (LAYOUTS[name].at) {
    continue;
  }
  test(`${name}: a second site is made only where there can be one`, async (t) => {
    const at = await deploy(t, name);
    const me = await signIn(at.origin, at.direct, at.user);
    const made = await ask(at.origin + "system/api/v1/sites", "POST", me, {
      site: { name: "second", description: "" },
      build: {},
      theme: {},
    });
    assert.equal(
      made.status === 200 || made.status === 201,
      !at.one,
      made.text,
    );
    if (at.one) {
      assert.equal(made.status, 409);
    }
    assert.equal(
      fs.existsSync(path.join(at.root, "_sites/second/site.json")),
      !at.one,
    );
    assert.equal(fs.existsSync(path.join(at.site, "second")), false);
  });
}

test("set to HAXiam, which only haxcms-php runs: every save is refused", async (t) => {
  const at = await deploy(t, "HAXiam");
  const before = fs.readFileSync(at.site + "/site.json", "utf8");
  const me = await signIn(at.origin, at.direct, at.user);
  for (const [method, route, body] of [
    ["PATCH", "content/item-child", edit("not here")],
    ["POST", "items", { node: { title: "Third", location: "third" } }],
    ["PATCH", "site/settings", { settings: { title: "Renamed" } }],
  ]) {
    const answer = await ask(at.url + "x/api/v1/" + route, method, me, body);
    assert.equal(answer.status, 403, `${route}: ${answer.text}`);
  }
  assert.equal(fs.readFileSync(at.site + "/site.json", "utf8"), before);
  assert.equal(
    fs.readFileSync(at.site + "/pages/child/index.html", "utf8"),
    "<p>body of child</p>",
  );
});
