"use strict";

// Child process for test/unit/site-rename.test.cjs: boots src/app.js in local
// mode on an ephemeral port in a temp root (cwd + HOME set by the parent),
// makes a site, renames it through the API and prints what the old and the
// new address answer.

const http = require("node:http");
const path = require("node:path");

process.env.HAXCMS_DISABLE_JWT_CHECKS = "true";
process.env.HAXCMS_ROOT = process.cwd() + "/";
process.env.PORT = "0";

const src = path.join(__dirname, "..", "..", "src");
const appModule = require(path.join(src, "app.js"));
const { HAXCMS } = require(path.join(src, "lib", "HAXCMS.js"));

function request(port, method, url, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: url,
        headers: {
          host: "localhost",
          accept: body ? "application/json" : "text/html",
          "content-type": "application/json",
          "X-HAXCMS-User-Token": HAXCMS.getRequestToken(
            HAXCMS.getActiveUserName(),
          ),
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            location: res.headers.location || "",
            cache: res.headers["cache-control"] || "",
            text: text.substring(0, 20000),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

appModule.serverReady
  .then(async (port) => {
    await HAXCMS.createSite("old-course");
    const api = "/system/api/v1/sites/old-course/rename";
    const out = {
      settings: await request(
        port,
        "GET",
        "/system/api/v1/session/connection-settings",
      ),
      before: await request(port, "GET", "/_sites/old-course/"),
      check: await request(port, "GET", `${api}?newName=New%20Course`),
      rename: await request(port, "POST", api, { newName: "New Course" }),
      page: await request(port, "GET", "/_sites/old-course/a/b?c=d"),
      file: await request(port, "GET", "/_sites/old-course/files/a.png"),
      home: await request(port, "GET", "/_sites/new-course/"),
      again: await request(port, "POST", api, { newName: "third" }),
    };
    process.stdout.write("RESULT " + JSON.stringify(out) + "\n");
    process.exit(0);
  })
  .catch((e) => {
    process.stdout.write("ERROR " + (e && e.stack) + "\n");
    process.exit(1);
  });
