"use strict";

// The plugin routes decide an operation's declared security before the engine is called, and hand a plugin the
// request's headers without the session cookie. The same rules as haxcms-php tests/Unit/PluginRouteSecurityTest.php.
//
// Constraints honored: CommonJS (.cjs), require(), node:test + node:assert/strict.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const {
  operationAccess,
  pluginRequestHeaders,
} = require("../../src/lib/plugins/pluginRoutes.js");

const USER_TOKEN_REQUIRED =
  "X-HAXCMS-User-Token header is required for this endpoint";
const SITE_TOKEN_REQUIRED =
  "X-HAXCMS-Site-Token header is required for this endpoint";

const nobody = { jwt: false, userToken: false, siteToken: false };
const jwtOnly = { jwt: true, userToken: false, siteToken: false };
const user = { jwt: true, userToken: true, siteToken: false };
const siteHolder = { jwt: true, userToken: false, siteToken: true };
const op = (security, isPublic) => ({
  operationId: "x",
  public: isPublic === true,
  security: security === undefined ? [] : security,
});

test("an operation that declares no security fails closed", async () => {
  for (const undeclared of [op(), op([{}]), op(null), { operationId: "x" }]) {
    assert.deepEqual(operationAccess(undeclared, nobody, "site"), {
      error: "unauthorized",
    });
    assert.equal(typeof operationAccess(undeclared, jwtOnly, "site"), "object");
    // a site operation asks for the site token
    assert.deepEqual(operationAccess(undeclared, user, "site"), {
      error: SITE_TOKEN_REQUIRED,
    });
    assert.equal(operationAccess(undeclared, siteHolder, "site"), null);
    assert.deepEqual(operationAccess(undeclared, jwtOnly, "system"), {
      error: USER_TOKEN_REQUIRED,
    });
    assert.equal(operationAccess(undeclared, user, "system"), null);
  }
  // the spec fixture that declares none is read the same way
  const { readFileSync } = require("fs");
  const fixture = path.join(
    __dirname,
    "..",
    "..",
    "src",
    "lib",
    "plugins",
    "spec",
    "conformance",
    "fixtures",
    "fx-no-security",
    "config",
    "openapi.yaml",
  );
  const api = require("js-yaml").load(readFileSync(fixture, "utf8"));
  const declared = api.paths["/open"].get;
  assert.equal(declared.security, undefined);
  assert.deepEqual(
    operationAccess(
      { public: declared["x-hax-public"] === true, security: [] },
      nobody,
      "site",
    ),
    { error: "unauthorized" },
  );
});

test("a site token is asked for by name and a user token never stands in", () => {
  const needsSite = op([{ bearerAuth: [], siteTokenHeader: [] }]);
  assert.deepEqual(operationAccess(needsSite, user, "site"), {
    error: SITE_TOKEN_REQUIRED,
  });
  assert.equal(operationAccess(needsSite, siteHolder, "site"), null);
  // tokens without the access token are nothing
  assert.deepEqual(
    operationAccess(
      needsSite,
      { jwt: false, userToken: true, siteToken: true },
      "site",
    ),
    { error: "unauthorized" },
  );
});

test("a user token requirement is met by the user token or, on a site route, that site's token", () => {
  const needsUser = op([{ bearerAuth: [], userTokenHeader: [] }]);
  assert.deepEqual(operationAccess(needsUser, jwtOnly, "system"), {
    error: USER_TOKEN_REQUIRED,
  });
  assert.equal(operationAccess(needsUser, user, "system"), null);
  assert.equal(operationAccess(needsUser, siteHolder, "site"), null);
  assert.equal(
    typeof operationAccess(needsUser, siteHolder, "system"),
    "object",
  );
});

test("optional and public operations", () => {
  const optional = op([{}, { bearerAuth: [] }]);
  assert.equal(operationAccess(optional, nobody, "site"), "none");
  assert.equal(operationAccess(optional, jwtOnly, "site"), null);
  // optional with a stronger requirement: a caller who does not meet it is anonymous, not half signed in
  const optionalSite = op([{}, { bearerAuth: [], siteTokenHeader: [] }]);
  assert.equal(operationAccess(optionalSite, jwtOnly, "site"), "none");
  assert.equal(operationAccess(op(undefined, true), nobody, "site"), null);
  // a scheme this backend does not know is never met, whatever it is called
  const all = { jwt: true, userToken: true, siteToken: true };
  for (const scheme of [
    "apiKeyHeader",
    "constructor",
    "__proto__",
    "toString",
  ]) {
    const unknown = op([JSON.parse('{"' + scheme + '": []}')]);
    assert.equal(
      typeof operationAccess(unknown, all, "site"),
      "object",
      scheme,
    );
  }
});

test("the session cookie is never handed to a plugin", () => {
  const headers = pluginRequestHeaders({
    cookie: "haxcms_refresh_token=secret-value",
    Cookie: "haxcms_refresh_token=secret-value",
    authorization: "Bearer abc",
    "x-probe": "kept",
  });
  assert.equal(JSON.stringify(headers).indexOf("secret-value"), -1);
  assert.equal(headers.authorization, "Bearer abc");
  assert.equal(headers["x-probe"], "kept");
  assert.deepEqual(pluginRequestHeaders(undefined), {});
});
