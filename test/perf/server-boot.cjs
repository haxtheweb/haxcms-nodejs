#!/usr/bin/env node
"use strict";

// Boots the isolated haxcms-nodejs runtime the e2e suite uses (temp
// HAXCMS_ROOT, ephemeral port, real auth) in its own process, so a load test
// never shares an event loop with the server it measures. Used by
// test/perf/server.cjs when no --base-url is given; not meant to be run by
// hand.
//
// Prints one line, `READY {"baseUrl":...,"username":...,"password":...}`,
// then keeps serving until it gets SIGTERM/SIGINT.

const harness = require("../e2e/helpers/harness.cjs");

async function main() {
  const runtime = await harness.setupE2ERuntime();
  process.stdout.write(
    "READY " +
      JSON.stringify({
        baseUrl: runtime.baseUrl,
        username: runtime.credentials.username,
        password: runtime.credentials.password,
      }) +
      "\n",
  );
  const stop = async function () {
    try {
      await harness.teardownE2ERuntime(runtime);
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch(function (e) {
  process.stderr.write("server-boot failed: " + (e && e.stack) + "\n");
  process.exit(1);
});
