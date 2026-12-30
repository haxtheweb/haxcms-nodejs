"use strict";

// The web server in front of HAXcms, for tests of the ways a site is reached:
// a vanity domain (its root is one site's folder) or a folder of a larger
// website. It passes a request on at another path and changes nothing in the
// answer, so an address in a header has to be right as HAXcms wrote it.

const http = require("node:http");

/**
 * @param {string} target the address behind it, http://127.0.0.1:1234/_sites/a/
 * @param {string} at the path visitors use, "/" or "/courses/a/"
 * @returns {Promise<{url: string, close: Function}>}
 */
async function pathProxy(target, at) {
  const inner = new URL(target);
  const server = http.createServer((req, res) => {
    if (!req.url.startsWith(at)) {
      res.writeHead(404).end();
      return;
    }
    const pass = http.request(
      {
        host: inner.hostname,
        port: inner.port,
        method: req.method,
        path: inner.pathname + req.url.slice(at.length),
        headers: { ...req.headers, host: "vanity.example.edu" },
      },
      (answer) => {
        res.writeHead(answer.statusCode, answer.headers);
        answer.pipe(res);
      },
    );
    pass.on("error", () => res.writeHead(502).end());
    req.pipe(pass);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}${at}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

module.exports = { pathProxy };
