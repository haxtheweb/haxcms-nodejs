const { HAXCMS } = require("../../../lib/HAXCMS.js");
const authorization = require("../../../lib/customCodeAuthorization.js");
const store = require("../../../lib/customCodeStore.js");
const scopes = require("../../../lib/customCodeScope.js");
const {
  validateJavaScriptSyntax,
  validateCSS,
} = require("../../../lib/customCodeValidation.js");

function respondError(res, error) {
  const status = error.status || 500;
  const data = {
    code: error.code && error.status ? error.code : "CUSTOM_CODE_UNAVAILABLE",
    message: error.status
      ? error.message
      : "Unable to access custom code. Check the saved version before retrying.",
  };
  if (error.retryAfterSeconds) {
    data.retryAfterSeconds = error.retryAfterSeconds;
    res.set("Retry-After", String(error.retryAfterSeconds));
  }
  if (error.line) {
    data.line = error.line;
    data.column = error.column;
  }
  return res.status(status).json({ status, data });
}

async function customCode(req, res) {
  res.set("Cache-Control", "no-store");
  try {
    const account = authorization.identity(HAXCMS, req);
    const method = String(req.method).toUpperCase();
    const route = String(req.route.path);
    const target = await scopes.resolve(HAXCMS, req, account);
    const authorize = async () => {
      const current = await scopes.resolve(
        HAXCMS,
        req,
        authorization.identity(HAXCMS, req),
      );
      if (current.user !== target.user || current.key !== target.key)
        throw store.failure(
          "PERMISSION_DENIED",
          "The selected site changed. Your draft is preserved.",
          403,
        );
      await authorization.verify(HAXCMS, req);
    };
    const readState = () =>
      target.key
        ? store.readSiteState(HAXCMS, account.user, target.key)
        : store.readState(HAXCMS, account.user);
    let data;
    if (route.endsWith("custom-code/sites")) {
      const spec = require("js-yaml").load(
        await require("node:fs/promises").readFile(
          require("node:path").join(
            __dirname,
            "../../../openapi/site-spec.yaml",
          ),
          "utf8",
        ),
      );
      const operations = {};
      for (const [url, methods] of Object.entries(spec.paths))
        for (const operation of Object.values(methods))
          if (
            operation &&
            [
              "getSiteCustomCode",
              "saveSiteCustomCode",
              "getSiteCustomCodeHistory",
            ].includes(operation.operationId)
          )
            operations[operation.operationId] = HAXCMS.basePath + url.slice(1);
      data = {
        sites: await scopes.listSites(HAXCMS, account, req),
        operations,
      };
    } else if (route.endsWith("session/reauthenticate")) {
      if (!req.is("application/json"))
        throw store.failure(
          "AUTH_INPUT_INVALID",
          "Send application/json.",
          415,
        );
      data = await authorization.reauthenticate(HAXCMS, req);
    } else if (method === "PATCH") {
      await authorize();
      if (!req.is("application/json"))
        throw store.failure(
          "CODE_INPUT_INVALID",
          "Send application/json.",
          415,
        );
      const body = req.body;
      if (
        !body ||
        Array.isArray(body) ||
        Object.keys(body).some(
          (key) =>
            !["language", "code", ...(target.key ? ["override"] : [])].includes(
              key,
            ),
        ) ||
        (body.override !== undefined && typeof body.override !== "boolean") ||
        (body.override === false && body.code !== "") ||
        !store.LANGUAGES.includes(body.language) ||
        typeof body.code !== "string"
      ) {
        throw store.failure(
          "CODE_INPUT_INVALID",
          "Send only language (javascript or css) and a code string.",
          400,
        );
      }
      if (Buffer.byteLength(body.code) > store.MAX_CODE_BYTES)
        throw store.failure(
          "CODE_TOO_LARGE",
          "Custom code exceeds 256 KiB.",
          413,
        );
      const validation =
        body.language === "javascript"
          ? validateJavaScriptSyntax(body.code)
          : validateCSS(body.code);
      if (!validation.valid)
        throw Object.assign(
          store.failure("CODE_INVALID", validation.message, 422),
          { line: validation.line, column: validation.column },
        );
      data = {
        revision: await store.save(
          HAXCMS,
          account.user,
          body.language,
          body.code,
          authorize,
          target.key,
          body.override !== false,
        ),
      };
    } else if (route.endsWith("custom-code/history")) {
      const { language, id } = req.query;
      if (
        !store.LANGUAGES.includes(language) ||
        (id !== undefined &&
          (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)))
      )
        throw store.failure(
          "CODE_INPUT_INVALID",
          "Choose a valid language and revision ID.",
          400,
        );
      const state = await readState();
      const revisions = state.languages[language].revisions;
      const currentId = revisions.length
        ? revisions[revisions.length - 1].id
        : "";
      if (id !== undefined) {
        const revision = revisions.find((item) => item.id === id);
        if (!revision)
          throw store.failure("REVISION_NOT_FOUND", "Revision not found.", 404);
        data = {
          revision: {
            ...store.metadata(revision, currentId),
            code: revision.code,
          },
        };
      } else
        data = {
          revisions: revisions
            .slice()
            .reverse()
            .map((item) => store.metadata(item, currentId)),
        };
    } else {
      const state = await readState();
      data = {
        javascript: state.languages.javascript.code,
        css: state.languages.css.code,
        reauthentication: await authorization.cooldownStatus(HAXCMS, req),
        ...(target.key
          ? {
              scope: "site",
              siteId: target.siteId,
              overrides: Object.fromEntries(
                store.LANGUAGES.map((language) => [
                  language,
                  state.languages[language].override === true,
                ]),
              ),
              account: await store
                .readState(HAXCMS, account.user)
                .then((saved) =>
                  Object.fromEntries(
                    store.LANGUAGES.map((language) => [
                      language,
                      saved.languages[language].code,
                    ]),
                  ),
                ),
            }
          : {}),
      };
    }
    const current = await scopes.resolve(
      HAXCMS,
      req,
      authorization.identity(HAXCMS, req),
    );
    if (current.user !== target.user || current.key !== target.key)
      throw store.failure(
        "PERMISSION_DENIED",
        "The selected site changed.",
        403,
      );
    return res.json({ status: 200, data });
  } catch (error) {
    return respondError(res, error);
  }
}

module.exports = { customCode, respondError };
