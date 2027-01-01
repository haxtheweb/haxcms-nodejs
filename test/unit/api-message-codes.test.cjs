"use strict";

// Translatable API messages (haxtheweb/issues#3157): responses keep their
// English message and gain a `code` (+ `params`) the editor and CLI translate.
//
// Constraints honored: CommonJS (.cjs), require(), NO optional chaining,
// node:test + node:assert/strict.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const catalog = require("../../src/lib/haxcmsApiCodes.json");
const {
  matchApiMessage,
  annotateApiResponse,
  apiMessageCodesMiddleware,
  apiMessageText,
} = require("../../src/lib/apiMessageCodes.js");

test("catalog codes are unique UPPER_SNAKE names with English text and patterns", () => {
  const seen = new Set();
  for (const entry of catalog.codes) {
    assert.match(entry.code, /^[A-Z][A-Z0-9_]*$/);
    assert.ok(!seen.has(entry.code), "duplicate " + entry.code);
    seen.add(entry.code);
    assert.ok(typeof entry.en === "string" && entry.en.length > 0);
    assert.ok(Array.isArray(entry.match) && entry.match.length > 0);
    for (const source of entry.match) {
      assert.doesNotThrow(
        () => new RegExp(source, "i"),
        entry.code + ": " + source,
      );
      // the PHP backend wraps patterns in ~ delimiters
      assert.ok(source.indexOf("~") === -1, entry.code + " pattern uses ~");
    }
  }
});

test("the catalog matches the copy bundled with haxcms-elements when present", () => {
  const bundled = path.join(
    __dirname,
    "../../src/public/build/es6/node_modules/@haxtheweb/haxcms-elements/lib/haxcms-api-codes.json",
  );
  if (!fs.existsSync(bundled)) {
    return;
  }
  const other = JSON.parse(fs.readFileSync(bundled, "utf8"));
  if (other.version !== catalog.version) {
    return;
  }
  assert.deepEqual(
    other.codes.map((entry) => entry.code),
    catalog.codes.map((entry) => entry.code),
    "src/lib/haxcmsApiCodes.json is out of sync with @haxtheweb/haxcms-elements",
  );
});

const EXAMPLES = [
  ["invalid request token", "USER_TOKEN_INVALID", {}],
  // refusals from the optional plugins this backend ships (oauth, page-feedback, quick-poll)
  ["Only site editors can read feedback", "ACCESS_DENIED", {}],
  ["Votes can only be sent from this site", "ACCESS_DENIED", {}],
  ["access_denied", "ACCESS_DENIED", {}],
  ["this token may not call systemListSites", "ACCESS_DENIED", {}],
  ["invalid, expired or revoked token", "AUTH_TOKEN_INVALID", {}],
  ["Sign in to vote in this poll", "AUTH_REQUIRED", {}],
  ["Invalid request", "INVALID_REQUEST", {}],
  [
    'Item not found for idOrSlug "my-page"',
    "ITEM_NOT_FOUND",
    { idOrSlug: "my-page" },
  ],
  [
    "Invalid file type. Expected .docx, got: notes.txt",
    "UPLOAD_WRONG_TYPE",
    { expected: ".docx", filename: "notes.txt" },
  ],
  [
    "File exceeds the maximum upload size of 25MB",
    "UPLOAD_TOO_LARGE",
    { maxMb: "25" },
  ],
  [
    "Unable to resolve site context for /x/api/v1/files",
    "SITE_CONTEXT_UNRESOLVED",
    { route: "/x/api/v1/files" },
  ],
  [
    "Outline operations are disabled for this site",
    "FEATURE_DISABLED_OUTLINE",
    {},
  ],
  ["Site does not exist", "SITE_NOT_FOUND", {}],
  ["contact-form does not exist", "FORM_NOT_FOUND", { form: "contact-form" }],
  ["missing `repoUrl` param", "PARAM_REQUIRED", { param: "repoUrl" }],
  [
    "Error processing PDF import: bad xref",
    "IMPORT_FAILED",
    { format: "PDF", detail: "bad xref" },
  ],
  [
    'Unsupported site export format "rtf"',
    "EXPORT_FORMAT_UNSUPPORTED",
    { format: "rtf" },
  ],
  [
    "Too many failed login attempts. Please try again later.",
    "AUTH_RATE_LIMITED",
    {},
  ],
  ["Style guide saved successfully", "STYLE_GUIDE_SAVED", {}],
  [
    "`repoUrl` must be an openstax.org URL, got: evil.example",
    "URL_NOT_ALLOWED",
    { host: "evil.example" },
  ],
  ['OpenStax has no book with the slug "nope"', "IMPORT_SOURCE_INVALID", {}],
  ['OpenStax returned 503 for the book "physics"', "IMPORT_FETCH_FAILED", {}],
  [
    'OpenStax returned an empty table of contents for "physics"',
    "IMPORT_EMPTY",
    {},
  ],
  [
    "No _quarto.yml file found in example-org/widgets-book",
    "IMPORT_SOURCE_INVALID",
    {},
  ],
  ["The Quarto project has no pages to import", "IMPORT_EMPTY", {}],
  ["Unable to import the Quarto project", "IMPORT_FAILED", {}],
  [
    "The source states all rights reserved, so it was not imported. Ask the owner for permission, or for a license that allows reuse.",
    "IMPORT_RIGHTS_RESERVED",
    {},
  ],
];

test("known messages get the expected code and params", () => {
  for (const [message, code, params] of EXAMPLES) {
    const found = matchApiMessage(message);
    assert.ok(found, "no code for " + message);
    assert.equal(found.code, code, message);
    assert.deepEqual(found.params, params, message);
  }
});

test("unknown or oversized text gets no code", () => {
  assert.equal(matchApiMessage("Everything worked out great today"), null);
  assert.equal(matchApiMessage(""), null);
  assert.equal(matchApiMessage(null), null);
  assert.equal(matchApiMessage("Access denied" + " ".repeat(2000)), null);
});

test("error envelopes get code and params next to data.message", () => {
  const body = {
    status: 404,
    data: { message: 'Item not found for idOrSlug "intro"' },
  };
  annotateApiResponse(body, 404);
  assert.equal(body.data.message, 'Item not found for idOrSlug "intro"');
  assert.equal(body.data.code, "ITEM_NOT_FOUND");
  assert.deepEqual(body.data.params, { idOrSlug: "intro" });
});

test("top-level messages and data.error are annotated too", () => {
  const top = { status: 413, message: "File too large or too many files" };
  annotateApiResponse(top, 413);
  assert.equal(top.code, "REQUEST_TOO_LARGE");
  assert.equal(Object.prototype.hasOwnProperty.call(top, "params"), false);
  const err = {
    status: 400,
    data: { error: "Markdown to HTML conversion failed: oops" },
  };
  annotateApiResponse(err, 400);
  assert.equal(err.data.code, "CONVERSION_FAILED");
  assert.deepEqual(err.data.params, { detail: "oops" });
});

test("codes a handler already set are kept", () => {
  const body = {
    status: 400,
    data: { message: "Invalid request", code: "CUSTOM_CODE" },
  };
  annotateApiResponse(body, 400);
  assert.equal(body.data.code, "CUSTOM_CODE");
});

test("successful responses only get codes for informational messages", () => {
  const ok = { status: 200, data: { message: "Access denied" } };
  annotateApiResponse(ok, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(ok.data, "code"), false);
  const saved = {
    status: 200,
    data: { message: "Style guide saved successfully" },
  };
  annotateApiResponse(saved, 200);
  assert.equal(saved.data.code, "STYLE_GUIDE_SAVED");
});

test("non-object bodies pass through untouched", () => {
  assert.equal(annotateApiResponse("Server error", 500), "Server error");
  assert.deepEqual(annotateApiResponse([1, 2], 400), [1, 2]);
  assert.equal(annotateApiResponse(null, 400), null);
});

test("middleware annotates res.json bodies with the response status", () => {
  let sent = null;
  const res = {
    statusCode: 403,
    json(body) {
      sent = body;
      return this;
    },
  };
  let calledNext = false;
  apiMessageCodesMiddleware({}, res, () => {
    calledNext = true;
  });
  assert.equal(calledNext, true);
  res.json({ status: 403, data: { message: "Access denied" } });
  assert.equal(sent.data.code, "ACCESS_DENIED");
});

test("apiMessageText fills params into the English text", () => {
  assert.equal(
    apiMessageText("UPLOAD_TOO_LARGE", { maxMb: "25" }),
    "The file is larger than the 25 MB upload limit.",
  );
  assert.equal(apiMessageText("NOT_A_CODE", {}), null);
});

// every message literal a route sends should have a code, so new messages
// don't silently stay English-only. Add a pattern to haxcmsApiCodes.json
// (and the copy in @haxtheweb/haxcms-elements) when this fails.
test("message literals in routes all have a code", () => {
  // @babel/core is already a dev dependency (it builds dist/)
  const babel = require("@babel/core");
  const root = path.join(__dirname, "../../src");
  const files = [path.join(root, "app.js")];
  const collect = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      // shared/ is dependency-free code that runs in browsers (a static
      // site's WebMCP tools, the site zip checks), not route messages;
      // plugins/spec is a copy of haxtheweb/haxcms-plugins whose test
      // plugins' text is theirs, like any plugin's (haxtheweb/issues#3450)
      if (
        name === "vendor" ||
        name === "public" ||
        name === "boilerplate" ||
        name === "shared" ||
        full === path.join(root, "lib", "plugins", "spec")
      )
        continue;
      if (fs.statSync(full).isDirectory()) collect(full);
      else if (name.endsWith(".js")) files.push(full);
    }
  };
  collect(path.join(root, "siteRoutes"));
  collect(path.join(root, "systemRoutes"));
  collect(path.join(root, "lib"));
  const text = (node) => {
    if (!node) return null;
    if (node.type === "StringLiteral") return node.value;
    if (node.type === "TemplateLiteral")
      return node.quasis.map((q) => q.value.cooked || "").join("1");
    if (node.type === "BinaryExpression" && node.operator === "+") {
      const left = text(node.left);
      const right = text(node.right);
      if (left === null && right === null) return null;
      return (left === null ? "1" : left) + (right === null ? "1" : right);
    }
    return null;
  };
  const missing = [];
  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    const ast = babel.parseSync(source, {
      configFile: false,
      babelrc: false,
      sourceType: "unambiguous",
      parserOpts: { allowReturnOutsideFunction: true },
    });
    babel.traverse(ast, {
      ObjectProperty(nodePath) {
        const node = nodePath.node;
        if (node.computed || !node.key) return;
        const key = node.key.name || node.key.value;
        if (key !== "message" && key !== "error") return;
        const value = text(node.value);
        if (value === null || !/[a-z]{3}/i.test(value)) return;
        if (!matchApiMessage(value)) {
          missing.push(
            path.relative(root, file) +
              ":" +
              node.loc.start.line +
              " " +
              JSON.stringify(value).slice(0, 90),
          );
        }
      },
    });
  }
  assert.deepEqual(
    missing,
    [],
    "messages without a code:\n" + missing.join("\n"),
  );
});

test("401/403/405 messages passed to status helpers all have a code", () => {
  // The literal scan above only sees { message } / { error } objects. A
  // 401/403/405 thrown through a helper (importError(403, MESSAGE),
  // createStatusError(...), fail(res, 403, ...)) is sent the same way, and
  // without a code the front end treats it as a possibly expired sign-in
  // (refresh -> retry -> logout) instead of a final answer.
  const babel = require("@babel/core");
  const root = path.join(__dirname, "../../src");
  const files = [path.join(root, "app.js")];
  const collect = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (name === "vendor" || name === "public" || name === "boilerplate")
        continue;
      if (fs.statSync(full).isDirectory()) collect(full);
      else if (name.endsWith(".js")) files.push(full);
    }
  };
  collect(path.join(root, "siteRoutes"));
  collect(path.join(root, "systemRoutes"));
  collect(path.join(root, "lib"));
  const AUTH_STATUSES = [401, 403, 405];
  const missing = [];
  for (const file of files) {
    const ast = babel.parseSync(fs.readFileSync(file, "utf8"), {
      configFile: false,
      babelrc: false,
      sourceType: "unambiguous",
      parserOpts: { allowReturnOutsideFunction: true },
    });
    // string constants declared in the file, e.g. const RESERVED_MESSAGE = '...'
    const constants = {};
    babel.traverse(ast, {
      VariableDeclarator(nodePath) {
        const node = nodePath.node;
        if (
          node.id.type === "Identifier" &&
          node.init &&
          node.init.type === "StringLiteral"
        ) {
          constants[node.id.name] = node.init.value;
        }
      },
    });
    const text = (node) => {
      if (!node) return null;
      if (node.type === "StringLiteral") return node.value;
      if (node.type === "TemplateLiteral")
        return node.quasis.map((q) => q.value.cooked || "").join("1");
      if (node.type === "Identifier" && constants[node.name] !== undefined)
        return constants[node.name];
      return null;
    };
    babel.traverse(ast, {
      CallExpression(nodePath) {
        const args = nodePath.node.arguments;
        const status = args.find((arg) => arg.type === "NumericLiteral");
        if (!status || AUTH_STATUSES.indexOf(status.value) === -1) return;
        const message = args
          .map(text)
          .find((value) => value !== null && /[a-z]{3}/i.test(value));
        if (message === undefined) return;
        if (!matchApiMessage(message)) {
          missing.push(
            path.relative(root, file) +
              ":" +
              nodePath.node.loc.start.line +
              " " +
              status.value +
              " " +
              JSON.stringify(message).slice(0, 90),
          );
        }
      },
    });
  }
  assert.deepEqual(
    missing,
    [],
    "auth-status messages without a code:\n" + missing.join("\n"),
  );
});

test("what a page, a setting or a job is refused for has a code, in the old and the new words", () => {
  for (const [message, code, params] of [
    ["Another page already has this address", "PAGE_ADDRESS_TAKEN"],
    [
      "A page can't be placed under itself or a page below it",
      "PAGE_UNDER_ITSELF",
    ],
    ["The parent page must be a page in this site", "PAGE_PARENT_INVALID"],
    ["parent must be a page in this site", "PAGE_PARENT_INVALID"],
    ["The address can't be blank", "PAGE_ADDRESS_REQUIRED"],
    ["slug can't be blank", "PAGE_ADDRESS_REQUIRED"],
    ["The position must be a whole number, 0 or more", "PAGE_POSITION_INVALID"],
    [
      "hideInMenu must be true or false",
      "VALUE_NOT_FLAG",
      { name: "hideInMenu" },
    ],
    ["tags must be text or a list of text", "VALUE_NOT_TEXT", { name: "tags" }],
    ["The home page must be a page in this site", "HOME_PAGE_INVALID"],
    ["homePageId must be a page in this site", "HOME_PAGE_INVALID"],
    ["The license must be one on the list", "LICENSE_INVALID"],
    ["The logo must be a file in this site or a web address", "LOGO_INVALID"],
    ["The domain must be a web address", "DOMAIN_INVALID"],
    ["That is not an email address", "EMAIL_INVALID"],
    [
      "This site credits work it was remixed from, so attribution stays on",
      "ATTRIBUTION_REQUIRED",
    ],
    ["This HAXcms holds one site, and it already has it.", "ONE_SITE_ONLY"],
    ["This site could not be found.", "SITE_NOT_FOUND"],
    ["The export came back empty.", "EXPORT_FAILED"],
    [
      'Unsupported export format "odt"',
      "EXPORT_FORMAT_UNSUPPORTED",
      { format: "odt" },
    ],
  ]) {
    const found = matchApiMessage(message);
    assert.ok(found, message);
    assert.equal(found.code, code, message);
    assert.deepEqual(found.params, params || {}, message);
  }
  // a Kit's choice keeps its own code
  assert.equal(
    matchApiMessage('Choice "x" must be true or false').code,
    "KIT_CHOICE_INVALID",
  );
});
