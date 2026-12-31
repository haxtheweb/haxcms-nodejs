"use strict";

/**
 * Wrap an async Express middleware so a rejected promise reaches the error
 * handler.
 *
 * Security (SEC-DOS): Express 4 ignores the promise a middleware returns, and
 * Node ends the process on an unhandled rejection. One site that cannot be
 * loaded must fail its own request, never the server and every other site.
 *
 * @param {Function} middleware async (req, res, next)
 * @returns {Function}
 */
function asyncMiddleware(middleware) {
  return function (req, res, next) {
    return Promise.resolve()
      .then(() => middleware(req, res, next))
      .catch((err) => {
        if (res.headersSent) {
          // the answer is already on its way: there is nothing left to send
          console.error(err);
          if (!res.writableEnded) {
            res.end();
          }
          return;
        }
        next(err);
      });
  };
}

module.exports = { asyncMiddleware };
