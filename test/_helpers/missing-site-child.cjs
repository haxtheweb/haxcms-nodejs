"use strict";

// Child process for test/unit/missing-site-page.test.cjs: boots src/app.js in
// local mode on an ephemeral port in a temp root (cwd + HOME set by the
// parent), requests addresses under a site that does not exist and prints
// what it saw.

const http = require("node:http");
const path = require("node:path");

process.env.HAXCMS_DISABLE_JWT_CHECKS = "true";
process.env.HAXCMS_ROOT = process.cwd() + "/";
process.env.PORT = "0";

const appModule = require(path.join(__dirname, "..", "..", "src", "app.js"));

function get(port, url) {
  return new Promise(function (resolve, reject) {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: port,
        method: "GET",
        path: url,
        headers: { host: "localhost", accept: "text/html" },
      },
      function (res) {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", function (chunk) {
          text += chunk;
        });
        res.on("end", function () {
          resolve({
            status: res.statusCode,
            type: String(res.headers["content-type"] || ""),
            text: text,
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

appModule.serverReady
  .then(async function (port) {
    const out = {};
    const urls = [
      "/_sites/no-such-site/",
      "/_sites/no-such-site/some/page",
      "/_sites/%3Cb%3Ex%3C%2Fb%3E/",
      "/_sites/no-such-site/files/missing.png",
    ];
    for (const url of urls) {
      out[url] = await get(port, url);
    }
    process.stdout.write("RESULT " + JSON.stringify(out) + "\n");
    process.exit(0);
  })
  .catch(function (e) {
    process.stdout.write("ERROR " + (e && e.message) + "\n");
    process.exit(1);
  });
