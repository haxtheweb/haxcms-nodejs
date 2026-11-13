// Isolated real HAX HTTP server. No mocked authentication or JWT issuer.
const fs = require("node:fs");
const path = require("node:path");
process.env.haxcms_middleware = "node-express";
const { HAXCMS } = require("../../src/lib/HAXCMS.js");
// HAX has no account-creation API. Register a second real hashed account in
// its existing superUser slot so wrong-account passwords/nonces can be tested.
const account = JSON.parse(
  fs.readFileSync(
    path.join(process.cwd(), "_config", ".secondary-account"),
    "utf8",
  ),
);
HAXCMS.superUser = account;
const app = require("../../src/app.js");
app.serverReady.then((port) => process.send({ port }));
process.on("message", (message) => {
  if (message === "stop") {
    app.server.close(() => process.exit(0));
    app.server.closeAllConnections();
  }
});
