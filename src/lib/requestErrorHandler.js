// Security (SEC-ROUTE): final express error handler.
//
// body-parser errors carry the full raw request body on err.body (and, for
// JSON parse failures, an excerpt of it in err.message). Never log the whole
// error object: that writes arbitrary client-supplied
// bodies (credentials, page content, tokens) to the server log. Do not answer
// with a generic 500 either: body-parser failures are client errors: answer with the
// existing {status, message} JSON envelope and log only the error type plus a
// truncated message.

const BODY_ERROR_LOG_MESSAGE_MAX = 120;

// body-parser / raw-body error types and the status each maps to
const BODY_PARSER_ERROR_STATUS = {
  "entity.parse.failed": 400,
  "entity.verify.failed": 400,
  "request.aborted": 400,
  "request.size.invalid": 400,
  "entity.too.large": 413,
  "parameters.too.many": 413,
  "encoding.unsupported": 415,
  "charset.unsupported": 415,
};

const BODY_PARSER_ERROR_MESSAGE = {
  400: "Malformed request body",
  413: "Request body too large",
  415: "Unsupported request body encoding",
};

function truncateForLog(value, max) {
  const text = String(
    value === undefined || value === null ? "" : value,
  ).replace(/[\x00-\x1f\x7f]+/g, " ");
  if (text.length <= max) {
    return text;
  }
  return text.substring(0, max) + "…";
}

/**
 * Returns the HTTP status for a body-parser error, or 0 when err is not one.
 */
function bodyParserErrorStatus(err) {
  if (!err || typeof err !== "object") {
    return 0;
  }
  if (
    typeof err.type === "string" &&
    Object.prototype.hasOwnProperty.call(BODY_PARSER_ERROR_STATUS, err.type)
  ) {
    return BODY_PARSER_ERROR_STATUS[err.type];
  }
  // any other client error raised by the body parsers (http-errors with
  // expose=true and a body attached) with a 400/413 status
  const status = Number(err.status || err.statusCode);
  if (
    err.expose === true &&
    Object.prototype.hasOwnProperty.call(err, "body") &&
    (status === 400 || status === 413)
  ) {
    return status;
  }
  return 0;
}

/**
 * True for the error Express raises when a path or parameter cannot be
 * percent-decoded.
 */
function isUndecodableAddressError(err) {
  return (
    err instanceof URIError && Number(err.status || err.statusCode) === 400
  );
}

function haxcmsErrorHandler(err, req, res, _next) {
  if (err && err.code === "ENOENT") {
    res.status(404).end();
    return;
  }
  // Security (SEC-UPLOAD, SEC-DOS): return 413 for multer file-size/count limit errors
  // so the client gets a meaningful status instead of a generic 500.
  if (
    err &&
    (err.code === "LIMIT_FILE_SIZE" || err.code === "LIMIT_FILE_COUNT")
  ) {
    // a file over the size cap names the cap (haxtheweb/issues#3542 A13), the
    // same message HAXCMSFile.save gives for the Media setting
    const message =
      err.code === "LIMIT_FILE_SIZE" &&
      typeof err.limitMb === "number" &&
      err.limitMb > 0
        ? "File exceeds the maximum upload size of " + err.limitMb + "MB"
        : "File too large or too many files";
    res
      .status(413)
      .json({ status: 413, message: message, data: { message: message } });
    return;
  }
  // An address that cannot be decoded (a stray "%", a cut-off UTF-8 sequence)
  // is the client's mistake: Express raises a URIError with status 400 for it.
  if (isUndecodableAddressError(err)) {
    if (!res.headersSent) {
      res.status(400).send("Bad request");
    }
    return;
  }
  // Security (SEC-ROUTE): never log err.body (the raw request body).
  const bodyStatus = bodyParserErrorStatus(err);
  if (bodyStatus) {
    console.warn(
      "HAXcms: rejected request body (" +
        truncateForLog(err.type || "unknown", 40) +
        "): " +
        truncateForLog(err.message, BODY_ERROR_LOG_MESSAGE_MAX),
    );
    if (res.headersSent) {
      return;
    }
    res
      .status(bodyStatus)
      .json({
        status: bodyStatus,
        message: BODY_PARSER_ERROR_MESSAGE[bodyStatus],
      });
    return;
  }
  if (
    err &&
    typeof err === "object" &&
    Object.prototype.hasOwnProperty.call(err, "body")
  ) {
    // unknown error that still carries a request body: log without it
    const safe = {};
    for (const key of [
      "name",
      "message",
      "type",
      "status",
      "statusCode",
      "code",
      "stack",
    ]) {
      if (err[key] !== undefined) {
        safe[key] =
          key === "message"
            ? truncateForLog(err[key], BODY_ERROR_LOG_MESSAGE_MAX)
            : err[key];
      }
    }
    console.error(safe);
  } else {
    console.error(err);
  }
  res.status(500).send("Server error");
}

module.exports = {
  haxcmsErrorHandler,
  isUndecodableAddressError,
  bodyParserErrorStatus,
  BODY_PARSER_ERROR_STATUS,
  BODY_ERROR_LOG_MESSAGE_MAX,
};
