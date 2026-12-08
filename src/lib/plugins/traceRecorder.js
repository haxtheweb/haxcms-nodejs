"use strict";

// Trace recording for the files core writes (spec/06, Traces;
// haxtheweb/issues#3485). While a plugin transaction that records a trace is
// open, the plugin host puts itself here for the async work inside it, and
// core's write chokepoints (site.json, page files, trash moves, ConfigStorage
// records) report each file they write or remove. The host turns the path into
// a scope and a path relative to that scope's root; an absolute path is never
// recorded, and nothing outside the site folder and the system config folder
// is named.
//
// Invariants:
// - recording never changes what is written, in what order, or whether a write
//   fails: a chokepoint reports after its write, and a report that throws is
//   swallowed;
// - with no trace being recorded (the usual case) a report is one
//   AsyncLocalStorage lookup and nothing else.

const { AsyncLocalStorage } = require("async_hooks");

const active = new AsyncLocalStorage();

/** Run fn with `host` as the engine recording this async context's trace. */
function run(host, fn) {
  return active.run(host, fn);
}

/** The engine recording this async context's trace, if any. */
function current() {
  return active.getStore() || null;
}

/** Report a file core wrote ("write") or removed ("delete"), by its absolute path. */
function file(kind, fullPath) {
  const host = active.getStore();
  if (!host || !host.currentTx || !host.currentTx.__trace) {
    return;
  }
  try {
    host.traceFile(kind, fullPath);
  } catch {
    // a trace never fails the write it describes
  }
}

/** Report every file under a folder core just wrote (a copied boilerplate), only while a trace is recorded. */
function tree(kind, dir) {
  const host = active.getStore();
  if (!host || !host.currentTx || !host.currentTx.__trace) {
    return;
  }
  try {
    const fs = require("fs");
    const path = require("path");
    const files = [];
    const walk = (d) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          files.push(full);
        }
      }
    };
    if (fs.statSync(dir).isDirectory()) {
      walk(dir);
    } else {
      files.push(dir);
    }
    // by path, so the order does not depend on the filesystem (haxcms-php sorts the same way)
    files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const full of files) {
      host.traceFile(kind, full);
    }
  } catch {
    // a trace never fails the write it describes
  }
}

module.exports = { run, current, file, tree };
