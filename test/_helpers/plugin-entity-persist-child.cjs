"use strict";

// Child process for test/unit/plugin-entity-persist.test.cjs (haxtheweb/issues#3517). Starts the real app in local
// mode in a temp HAXcms root (cwd + HOME set by the parent). Run with the step as its first argument:
//   create  makes a site whose first page mentions a term, enables glossary (an optional plugin the spec copy
//           ships) for it, adds the term through the plugin's own operation and views the page
//   view    a new process (a restarted server) over the same root: lists the glossary on the plugin's public route
//           and views the page again
// A glossary term lives in the plugin's `terms` store (spec/04, Plugin entity storage), so the second process sees
// it only if it was written there. It prints what it saw as JSON on a RESULT line.

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

process.env.HAXCMS_ROOT = process.cwd() + "/";
process.env.PORT = "0";
delete process.env.HAXCMS_PLUGIN_DIRS;

const appModule = require(path.join(__dirname, "..", "..", "src", "app.js"));

const SITE = "entitypersist";
const TERM = "Photosynthesis";
const DEFINITION = "How plants turn light into food";
const step = process.argv[2];

function request(port, method, url) {
  return new Promise(function (resolve, reject) {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: port,
        method: method,
        path: url,
        headers: { host: "localhost" },
      },
      function (res) {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", function (chunk) {
          text += chunk;
        });
        res.on("end", function () {
          resolve({ status: res.statusCode, text: text });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function marked(html) {
  return html.indexOf("<vocab-term") !== -1 && html.indexOf(DEFINITION) !== -1;
}

appModule.serverReady
  .then(async function (port) {
    const out = {};
    const { HAXCMS } = require(
      path.join(__dirname, "..", "..", "src", "lib", "HAXCMS.js"),
    );
    const pluginSystem = require(
      path.join(
        __dirname,
        "..",
        "..",
        "src",
        "lib",
        "plugins",
        "pluginSystem.js",
      ),
    );
    if (step === "create") {
      await HAXCMS.createSite(SITE);
      const site = await HAXCMS.loadSite(SITE);
      const first = site.manifest.items[0];
      fs.writeFileSync(
        path.join(site.siteDirectory, first.location),
        "<p>" + TERM + " happens in leaves.</p>",
      );
      const admin = pluginSystem.userRecord("admin");
      out.enable = (
        await pluginSystem.enable(site, "glossary", { user: admin })
      ).status;
      const view = await pluginSystem.host(site, { user: admin });
      const created = await view.call("glossaryCreate", {
        body: { term: TERM, definition: DEFINITION },
      });
      out.created = Boolean(created && (created.body || created).term === TERM);
    }
    const site = await HAXCMS.loadSite(SITE);
    const first = site.manifest.items[0];
    out.storeFile = fs.existsSync(
      path.join(
        site.siteDirectory,
        "_config",
        "data",
        "glossary",
        "terms.json",
      ),
    );
    const list = await request(
      port,
      "GET",
      "/_sites/" + SITE + "/x/api/v1/plugins/glossary/terms",
    );
    out.listStatus = list.status;
    out.listHasTerm = list.text.indexOf(DEFINITION) !== -1;
    const page = await request(
      port,
      "GET",
      "/_sites/" + SITE + "/" + (first.slug || ""),
    );
    out.pageStatus = page.status;
    out.pageMarked = marked(page.text);
    process.stdout.write("RESULT " + JSON.stringify(out) + "\n");
  })
  .catch(function (e) {
    process.stdout.write("ERROR " + String((e && e.stack) || e) + "\n");
    process.exitCode = 1;
  })
  .finally(function () {
    if (appModule.server) {
      appModule.server.close();
    }
  });
