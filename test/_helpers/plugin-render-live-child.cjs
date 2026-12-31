"use strict";

// Child process for test/unit/plugin-render-live.test.cjs. Starts the real app in local mode in a temp HAXcms root
// (cwd + HOME set by the parent), makes a site, then asks for its first page:
//   1. with no plugin enabled: the shell is what core builds
//   2. with google-analytics (a contrib plugin the spec copy ships) enabled for the site and a measurement id set:
//      the live page route runs the render hooks, so the page carries the plugin's loader in the head and its consent
//      ask before </body>, and the loader's inline script gets the request's CSP nonce like core's own
// It prints what it saw as JSON on a RESULT line.

const http = require("node:http");
const path = require("node:path");

// JWT checks stay on, so the page is served with its per-request CSP nonce; the site is made directly, not over the API
process.env.HAXCMS_ROOT = process.cwd() + "/";
process.env.PORT = "0";
delete process.env.HAXCMS_PLUGIN_DIRS;

const appModule = require(path.join(__dirname, "..", "..", "src", "app.js"));

const SITE = "renderlive";

function request(port, method, url, body, headers) {
  const payload = body ? Buffer.from(JSON.stringify(body)) : null;
  const allHeaders = Object.assign({ host: "localhost" }, headers || {});
  if (payload) {
    allHeaders["content-type"] = "application/json";
    allHeaders["content-length"] = String(payload.length);
  }
  return new Promise(function (resolve, reject) {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: port,
        method: method,
        path: url,
        headers: allHeaders,
      },
      function (res) {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", function (chunk) {
          text += chunk;
        });
        res.on("end", function () {
          resolve({ status: res.statusCode, text: text, headers: res.headers });
        });
      },
    );
    req.on("error", reject);
    if (payload) {
      req.write(payload);
    }
    req.end();
  });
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
    await HAXCMS.createSite(SITE);
    out.createStatus = 200;
    const site = await HAXCMS.loadSite(SITE);
    const first = site.manifest.items[0];
    const pageUrl = "/_sites/" + SITE + "/" + (first.slug || "");

    const plain = await request(port, "GET", pageUrl);
    out.plainStatus = plain.status;
    out.plainHasPluginLoader = plain.text.indexOf('var id="G-') !== -1;

    const admin = pluginSystem.userRecord("admin");
    out.enable = (
      await pluginSystem.enable(site, "google-analytics", { user: admin })
    ).status;
    out.settings = (
      await pluginSystem.saveSettings(
        site,
        "google-analytics",
        { measurementId: "G-LIVE123" },
        { user: admin },
      )
    ).status;

    const live = await request(port, "GET", pageUrl);
    out.liveStatus = live.status;
    const html = live.text;
    const loader = html.indexOf('var id="G-LIVE123"');
    out.loaderInHead = loader !== -1 && loader < html.indexOf("</head>");
    const ask = html.indexOf('createElement("hax-consent-gate")');
    out.askBeforeBodyEnd =
      ask !== -1 &&
      ask < html.lastIndexOf("</body>") &&
      ask > html.indexOf("<body");
    // the plugin's inline scripts carry the same nonce as core's (CSP: no 'unsafe-inline')
    const csp = String(live.headers["content-security-policy"] || "");
    const nonce = (csp.match(/'nonce-([^']+)'/) || [])[1] || "";
    const loaderTag = html.slice(html.lastIndexOf("<script", loader), loader);
    out.cspHasNonce = nonce !== "";
    out.loaderNonced =
      nonce !== "" && loaderTag.indexOf('nonce="' + nonce + '"') !== -1;
    // a page's content as the plugins leave it (haxtheweb/issues#3518)
    const contentUrl =
      "/_sites/" + SITE + "/x/api/v1/plugins/content.html?page=";
    await pluginSystem.enable(site, "glossary", { user: admin });
    const h = await pluginSystem.host(site, { user: admin });
    await h.call("glossaryCreate", {
      body: { term: "zebra", definition: "A striped animal" },
    });
    await pluginSystem.settle(h);
    const file = path.join(site.siteDirectory, first.location);
    require("node:fs").writeFileSync(file, "<p>A zebra.</p>");
    const drawn = await request(port, "GET", contentUrl + first.id);
    out.content = {
      status: drawn.status,
      type: drawn.headers["content-type"],
      robots: drawn.headers["x-robots-tag"],
      text: drawn.text,
    };
    // search has no page behind it; the plugins are there anyway
    const siteUrl = pageUrl.replace(/\/[^/]*$/, "/");
    const search = await request(port, "GET", siteUrl + "x/displays/search");
    out.search = [search.status, search.text.includes('var id="G-LIVE123"')];
    const missing = await request(port, "GET", siteUrl + "x/nope");
    out.missing = [missing.status, missing.text.includes('var id="G-LIVE123"')];
    out.contentUnknown = (
      await request(port, "GET", contentUrl + "nope")
    ).status;
    // a page that stands in for the real one is a 503 (haxtheweb/issues#3596)
    const switchMaintenance = async (on) => {
      await pluginSystem.enable(null, "maintenance-mode", { user: admin });
      await pluginSystem.saveSettings(
        null,
        "maintenance-mode",
        { on: on, message: "Back at five" },
        { user: admin },
      );
      const page = await request(port, "GET", pageUrl);
      return [
        page.status,
        page.headers["retry-after"] || "",
        page.text.includes("Back at five"),
      ];
    };
    out.maintenance = await switchMaintenance(true);
    out.maintenanceOver = await switchMaintenance(false);
    const again = await HAXCMS.loadSite(SITE);
    again.manifest.items[0].metadata.published = false;
    await again.manifest.save();
    out.contentUnpublished = (
      await request(port, "GET", contentUrl + first.id)
    ).status;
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
