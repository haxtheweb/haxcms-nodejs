#!/usr/bin/env node
"use strict";

// Server load + capacity harness: how much traffic a HAXcms backend serves on
// a given machine, and whether concurrent saves keep a site's data whole.
// Works against haxcms-nodejs and haxcms-php alike (HTTP API only).
// See test/perf/README.md ("Server load and capacity").
//
//   node test/perf/server.cjs [scenario,...] [options]
//   node test/perf/server.cjs --compare a.json b.json [c.json ...]
//     --fail-below <ratio>  exit 1 when a later run sustains less than this
//                           share of the first run's ops/s in any scenario
//                           (0.7 = a drop of more than 30% fails)
//     --repeat <file>       a second run of the first (baseline) setup, made
//                           after the others (A, B, A). Their spread is the
//                           noise; with two runs, each scenario then gets a
//                           verdict: within noise, faster or slower
//     --title <text>        heading for the comparison report
//
// scenarios (default: all of them, in this order)
//   land       GET a deep page's route: the server-rendered HTML a visitor lands on
//   navigate   GET a page's content file (what each in-site click fetches)
//   siteJson   GET site.json (fetched once per visit)
//   visit      one visitor: land + site.json + 3 navigates (one op = 5 requests)
//   login      POST /system/api/v1/session/login
//   read       GET x/api/v1/items/{id} as a signed-in editor
//   save       PATCH x/api/v1/content/{id}: each virtual user saves its own page
//   outline    PATCH x/api/v1/site/outline with the whole outline, unchanged
//   integrity  editors save their own pages while another saves the outline,
//              then checks site.json and every page body (pass/fail)
//
// options
//   --base-url <url>      server to measure; credentials from HAXCMS_PERF_USERNAME
//                         (default admin) and HAXCMS_PERF_PASSWORD. Without it an
//                         isolated haxcms-nodejs is booted in a child process.
//   --server-cpus <list>  with no --base-url: pin the booted server to these CPUs
//                         (taskset, Linux), e.g. 1 for a one-vCPU budget
//   --sites-dir <dir>     URL folder sites are served from (default _sites;
//                         haxcms-php uses sites)
//   --size <n>            fixture page count (default 500, the perf<N> outline)
//   --concurrency <list>  virtual users per step (default 1,4,16,32; writes cap at 8,
//                         outline at 4)
//   --duration <s>        seconds per step (default 15) after a 2 s warmup
//   --slo-ms <n>          p95 a step must stay under to count as sustainable
//                         (default 1000)
//   --integrity-users <n> editors in the integrity check (default 8)
//   --integrity-saves <n> saves per editor in the integrity check (default 10)
//   --label <text>        name for this run in reports (default: the base URL)
//   --out <file>          results JSON (default test/perf/results/server-<label>.json)
//   --report <file>       markdown report (default: next to the JSON)
//
// The load generator is closed-loop: each virtual user sends its next request
// when the last one answers. Run it on a different machine or different CPUs
// than the server, or the generator's own CPU use is counted against the server.
//
// Writes only to the perf<N> fixture site it builds (or reuses).

const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const { spawn } = require("child_process");
const minimist = require("minimist");
const {
  ensureFixtureSite,
  login,
  normalizeSitesDir,
  siteBaseUrl,
} = require("./fixture.cjs");

const ALL_SCENARIOS = [
  "land",
  "navigate",
  "siteJson",
  "visit",
  "login",
  "read",
  "save",
  "outline",
  "integrity",
];
const WRITE_CAP = { save: 8, outline: 4 };
const WARMUP_MS = 2000;

function log(message) {
  process.stdout.write("[perf:server] " + message + "\n");
}

function parseList(value, fallback) {
  if (value === undefined || value === null || value === true) {
    return fallback;
  }
  return String(value)
    .split(",")
    .map(function (part) {
      return part.trim();
    })
    .filter(Boolean);
}

function percentile(sorted, p) {
  if (!sorted.length) {
    return null;
  }
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Math.round(sorted[index] * 10) / 10;
}

// ---------------------------------------------------------------- HTTP client

function makeClient(baseUrl, maxSockets) {
  const url = new URL(baseUrl);
  const lib = url.protocol === "https:" ? https : http;
  const agent = new lib.Agent({ keepAlive: true, maxSockets: maxSockets });
  // One request; resolves { status, ms, bytes, text? } and never rejects
  // (a network error is status 0).
  return function request(method, target, options) {
    const opts = options || {};
    const started = process.hrtime.bigint();
    const full = new URL(target, baseUrl);
    const body =
      opts.json !== undefined ? Buffer.from(JSON.stringify(opts.json)) : null;
    const headers = Object.assign(
      { "Accept-Encoding": "gzip", Accept: opts.accept || "*/*" },
      opts.headers || {},
    );
    if (body) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = body.length;
    }
    if (opts.keepText) {
      headers["Accept-Encoding"] = "identity";
    }
    return new Promise(function (resolve) {
      const req = lib.request(
        full,
        { method: method, agent: agent, headers: headers, timeout: 60000 },
        function (res) {
          const chunks = [];
          let bytes = 0;
          res.on("data", function (chunk) {
            bytes += chunk.length;
            if (opts.keepText) {
              chunks.push(chunk);
            }
          });
          res.on("end", function () {
            resolve({
              status: res.statusCode,
              ms: Number(process.hrtime.bigint() - started) / 1e6,
              bytes: bytes,
              text: opts.keepText
                ? Buffer.concat(chunks).toString("utf8")
                : undefined,
            });
          });
          res.on("error", function () {
            resolve({ status: 0, ms: 0, bytes: 0 });
          });
        },
      );
      req.on("timeout", function () {
        req.destroy(new Error("timeout"));
      });
      req.on("error", function () {
        resolve({
          status: 0,
          ms: Number(process.hrtime.bigint() - started) / 1e6,
          bytes: 0,
        });
      });
      if (body) {
        req.write(body);
      }
      req.end();
    });
  };
}

// ---------------------------------------------------------------- server boot

async function startServer(argv) {
  if (argv["base-url"]) {
    const password = process.env.HAXCMS_PERF_PASSWORD;
    if (!password) {
      throw new Error(
        "--base-url needs HAXCMS_PERF_PASSWORD in the environment",
      );
    }
    return {
      baseUrl: String(argv["base-url"]).replace(/\/+$/, ""),
      credentials: {
        username: process.env.HAXCMS_PERF_USERNAME || "admin",
        password: password,
      },
      stop: async function () {},
    };
  }
  const boot = path.join(__dirname, "server-boot.cjs");
  const cpus = argv["server-cpus"] ? String(argv["server-cpus"]) : null;
  if (cpus && !/^[0-9,-]+$/.test(cpus)) {
    throw new Error("--server-cpus must be a CPU list like 1 or 0-1");
  }
  const command = cpus ? "taskset" : process.execPath;
  const args = cpus ? ["-c", cpus, process.execPath, boot] : [boot];
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
  const ready = await new Promise(function (resolve, reject) {
    let buffer = "";
    child.on("error", reject);
    child.on("exit", function (code) {
      reject(new Error("server-boot exited early (" + code + ")"));
    });
    child.stdout.on("data", function (chunk) {
      buffer += chunk.toString("utf8");
      const line = buffer.split("\n").find(function (l) {
        return l.indexOf("READY ") === 0;
      });
      if (line) {
        resolve(JSON.parse(line.slice(6)));
      }
    });
  });
  child.stdout.resume();
  return {
    baseUrl: ready.baseUrl,
    credentials: { username: ready.username, password: ready.password },
    booted: cpus ? "haxcms-nodejs (cpus " + cpus + ")" : "haxcms-nodejs",
    stop: async function () {
      child.removeAllListeners("exit");
      child.kill("SIGTERM");
    },
  };
}

// ---------------------------------------------------------------- scenarios

function siteHeaders(session) {
  return {
    Authorization: "Bearer " + session.jwt,
    "X-HAXCMS-User-Token": session.userToken || "",
    "X-HAXCMS-Site-Token": session.siteToken || "",
    "X-HAX-Actor": "agent",
  };
}

// A save's leading page-break carries the page's details. `published` is a
// boolean attribute, so a page-break without it unpublishes the page, and an
// unpublished page answers visitors with the site shell instead of the page:
// the saves here keep every page published so `land` keeps measuring pages.
function marker(tag) {
  return '<p data-perf-marker="' + tag + '">perf ' + tag + "</p>";
}

// Each scenario returns { requests, ok } for one op by virtual user `vu`.
function buildScenarios(ctx) {
  const pages = ctx.items;
  const deep = pages.filter(function (item) {
    return item.indent >= 2;
  });
  const pick = function (n) {
    return deep[n % deep.length];
  };
  const get = async function (target, accept) {
    const res = await ctx.request("GET", target, { accept: accept });
    return res.status === 200;
  };
  return {
    land: async function (vu, i) {
      return {
        requests: 1,
        ok: await get(ctx.siteBase + pick(vu * 7919 + i).slug, "text/html"),
      };
    },
    navigate: async function (vu, i) {
      return {
        requests: 1,
        ok: await get(ctx.siteBase + pick(vu * 7919 + i).location),
      };
    },
    siteJson: async function () {
      return { requests: 1, ok: await get(ctx.siteBase + "site.json") };
    },
    visit: async function (vu, i) {
      const base = vu * 7919 + i * 4;
      let ok = await get(ctx.siteBase + pick(base).slug, "text/html");
      ok = (await get(ctx.siteBase + "site.json")) && ok;
      for (let n = 1; n <= 3; n++) {
        ok = (await get(ctx.siteBase + pick(base + n).location)) && ok;
      }
      return { requests: 5, ok: ok };
    },
    login: async function () {
      const res = await ctx.request("POST", "/system/api/v1/session/login", {
        json: {
          username: ctx.credentials.username,
          password: ctx.credentials.password,
        },
      });
      return { requests: 1, ok: res.status === 200 };
    },
    read: async function (vu, i) {
      const res = await ctx.request(
        "GET",
        ctx.siteBase + "x/api/v1/items/" + pick(vu * 7919 + i).id,
        { headers: siteHeaders(ctx.session), accept: "application/json" },
      );
      return { requests: 1, ok: res.status === 200 };
    },
    save: async function (vu, i) {
      // virtual users never share a page, so a failure is not a lost race
      const page = deep[vu % deep.length];
      const res = await ctx.request(
        "PATCH",
        ctx.siteBase + "x/api/v1/content/" + page.id,
        {
          headers: siteHeaders(ctx.session),
          json: {
            site: { name: ctx.site },
            body:
              "<page-break published></page-break>" +
              marker("save-" + vu + "-" + i),
          },
        },
      );
      return { requests: 1, ok: res.status === 200 };
    },
    outline: async function () {
      const res = await ctx.request(
        "PATCH",
        ctx.siteBase + "x/api/v1/site/outline",
        {
          headers: siteHeaders(ctx.session),
          json: { site: { name: ctx.site }, items: ctx.outlineItems },
        },
      );
      return { requests: 1, ok: res.status === 200 };
    },
  };
}

async function runStep(fn, users, durationMs) {
  let recording = false;
  let stopAt = Date.now() + WARMUP_MS;
  const latencies = [];
  let ops = 0;
  let requests = 0;
  let errors = 0;
  const worker = async function (vu) {
    let i = 0;
    while (Date.now() < stopAt) {
      const started = process.hrtime.bigint();
      const result = await fn(vu, i++);
      if (!recording) {
        continue;
      }
      latencies.push(Number(process.hrtime.bigint() - started) / 1e6);
      ops++;
      requests += result.requests;
      if (!result.ok) {
        errors++;
      }
    }
  };
  // warmup, then the measured window (same connections, same users)
  const warm = [];
  for (let vu = 0; vu < users; vu++) {
    warm.push(worker(vu));
  }
  await Promise.all(warm);
  recording = true;
  const startedAt = Date.now();
  stopAt = startedAt + durationMs;
  const measured = [];
  for (let vu = 0; vu < users; vu++) {
    measured.push(worker(vu + users));
  }
  await Promise.all(measured);
  const seconds = (Date.now() - startedAt) / 1000;
  latencies.sort(function (a, b) {
    return a - b;
  });
  return {
    users: users,
    seconds: Math.round(seconds * 10) / 10,
    ops: ops,
    opsPerSec: Math.round((ops / seconds) * 10) / 10,
    requestsPerSec: Math.round((requests / seconds) * 10) / 10,
    errorRate: ops ? Math.round((errors / ops) * 10000) / 10000 : 0,
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    p99: percentile(latencies, 99),
  };
}

// The busiest step that still met the SLO with under 1% errors.
function sustainable(steps, sloMs) {
  let best = null;
  steps.forEach(function (step) {
    if (step.errorRate < 0.01 && step.p95 !== null && step.p95 <= sloMs) {
      if (!best || step.opsPerSec > best.opsPerSec) {
        best = step;
      }
    }
  });
  return best;
}

async function sweep(name, fn, levels, durationMs, sloMs) {
  const steps = [];
  for (let l = 0; l < levels.length; l++) {
    const step = await runStep(fn, levels[l], durationMs);
    log(
      name +
        " x" +
        step.users +
        ": " +
        step.opsPerSec +
        " ops/s, p95 " +
        step.p95 +
        " ms, errors " +
        (step.errorRate * 100).toFixed(1) +
        "%",
    );
    steps.push(step);
    // saturated: more users only adds queueing
    if (step.errorRate > 0.05 || (step.p95 !== null && step.p95 > sloMs * 4)) {
      break;
    }
  }
  const best = sustainable(steps, sloMs);
  return {
    steps: steps,
    sustainable: best
      ? { users: best.users, opsPerSec: best.opsPerSec, p95: best.p95 }
      : null,
  };
}

// ---------------------------------------------------------------- integrity

async function runIntegrity(ctx, users, saves) {
  const deep = ctx.items.filter(function (item) {
    return item.indent >= 2;
  });
  const owned = deep.slice(0, users);
  const stamp = Date.now().toString(36);
  const failures = [];
  let saveErrors = 0;
  let outlineSaves = 0;
  let outlineErrors = 0;
  let done = false;
  const editor = async function (vu) {
    for (let i = 0; i < saves; i++) {
      const res = await ctx.request(
        "PATCH",
        ctx.siteBase + "x/api/v1/content/" + owned[vu].id,
        {
          headers: siteHeaders(ctx.session),
          json: {
            site: { name: ctx.site },
            body:
              "<page-break published></page-break>" +
              marker("integrity-" + stamp + "-" + vu + "-" + i),
          },
        },
      );
      if (res.status !== 200) {
        saveErrors++;
      }
    }
  };
  const structure = async function () {
    while (!done) {
      const res = await ctx.request(
        "PATCH",
        ctx.siteBase + "x/api/v1/site/outline",
        {
          headers: siteHeaders(ctx.session),
          json: { site: { name: ctx.site }, items: ctx.outlineItems },
        },
      );
      outlineSaves++;
      if (res.status !== 200) {
        outlineErrors++;
      }
    }
  };
  const editors = [];
  for (let vu = 0; vu < owned.length; vu++) {
    editors.push(editor(vu));
  }
  const outlineRun = structure();
  await Promise.all(editors);
  done = true;
  await outlineRun;
  // judge only from what the server serves back
  const siteJson = await ctx.request("GET", ctx.siteBase + "site.json", {
    keepText: true,
    headers: { "Cache-Control": "no-cache" },
  });
  let stored = null;
  try {
    stored = JSON.parse(siteJson.text);
  } catch (e) {
    failures.push("site.json is not valid JSON after the run");
  }
  if (stored) {
    const count = Array.isArray(stored.items) ? stored.items.length : 0;
    if (count !== ctx.items.length) {
      failures.push(
        "site.json has " + count + " items, expected " + ctx.items.length,
      );
    }
    const ids = {};
    (stored.items || []).forEach(function (item) {
      if (ids[item.id]) {
        failures.push("duplicate id in site.json: " + item.id);
      }
      ids[item.id] = true;
    });
  }
  for (let vu = 0; vu < owned.length; vu++) {
    const want = "integrity-" + stamp + "-" + vu + "-" + (saves - 1);
    const res = await ctx.request(
      "GET",
      ctx.siteBase + owned[vu].location + "?nocache=" + stamp,
      { keepText: true },
    );
    if (res.status !== 200 || res.text.indexOf(want) === -1) {
      failures.push(
        "page " + owned[vu].id + " does not hold its last save (" + want + ")",
      );
    }
  }
  return {
    pass: failures.length === 0 && saveErrors === 0 && outlineErrors === 0,
    editors: owned.length,
    savesPerEditor: saves,
    saveErrors: saveErrors,
    outlineSaves: outlineSaves,
    outlineErrors: outlineErrors,
    failures: failures,
  };
}

// ---------------------------------------------------------------- reports

function fmt(value, digits) {
  if (value === null || value === undefined) {
    return "–";
  }
  return Number(value).toFixed(digits === undefined ? 1 : digits);
}

function statusText(statuses) {
  const keys = Object.keys(statuses || {});
  if (!keys.length) {
    return "";
  }
  return (
    " Non-200 answers: " +
    keys
      .map(function (k) {
        return (k === "0" ? "no response" : k) + " x" + statuses[k];
      })
      .join(", ") +
    "."
  );
}

function formatRun(results) {
  const lines = [];
  lines.push("# Server load: " + results.label);
  lines.push("");
  lines.push(
    "- Target: " +
      results.target +
      " · fixture `" +
      results.fixture +
      "` (" +
      results.pages +
      " pages) · " +
      results.durationSec +
      " s per step · SLO p95 ≤ " +
      results.sloMs +
      " ms",
  );
  lines.push("- Run at " + results.startedAt);
  lines.push("");
  lines.push(
    "| scenario | sustainable ops/s | at users | p95 ms | peak ops/s | steps |",
  );
  lines.push("| --- | ---: | ---: | ---: | ---: | --- |");
  Object.keys(results.scenarios).forEach(function (name) {
    const s = results.scenarios[name];
    const peak = s.steps.reduce(function (m, step) {
      return Math.max(m, step.opsPerSec);
    }, 0);
    const steps = s.steps
      .map(function (step) {
        return (
          "x" +
          step.users +
          " " +
          fmt(step.opsPerSec) +
          "/s p95 " +
          fmt(step.p95, 0) +
          (step.errorRate
            ? " err " + (step.errorRate * 100).toFixed(1) + "%"
            : "")
        );
      })
      .join("; ");
    lines.push(
      "| " +
        name +
        " | " +
        (s.sustainable ? fmt(s.sustainable.opsPerSec) : "none") +
        " | " +
        (s.sustainable ? s.sustainable.users : "–") +
        " | " +
        (s.sustainable ? fmt(s.sustainable.p95, 0) : "–") +
        " | " +
        fmt(peak) +
        " | " +
        steps +
        statusText(s.errorStatuses) +
        " |",
    );
  });
  if (results.integrity) {
    const i = results.integrity;
    lines.push("");
    lines.push(
      "Integrity: **" +
        (i.pass ? "pass" : "FAIL") +
        "**: " +
        i.editors +
        " editors x " +
        i.savesPerEditor +
        " saves alongside " +
        i.outlineSaves +
        " outline saves; save errors " +
        i.saveErrors +
        ", outline errors " +
        i.outlineErrors +
        "." +
        statusText(i.errorStatuses),
    );
    i.failures.slice(0, 20).forEach(function (f) {
      lines.push("- " + f);
    });
  }
  if (results.scenarios.visit && results.scenarios.visit.sustainable) {
    const v = results.scenarios.visit.sustainable.opsPerSec;
    lines.push("");
    lines.push(
      "Visits: " +
        fmt(v) +
        "/s sustained is about " +
        Math.round(v * 3600).toLocaleString("en-US") +
        " visits an hour at that pace (land + site.json + 3 page clicks each, front-end assets not counted).",
    );
  }
  return lines.join("\n") + "\n";
}

// Verdicts with a noise estimate. `repeat` is the baseline run again, after
// the head (A, B, A), so drift during the job shows up as noise instead of as
// a change. A change counts when it is bigger than twice the baseline's own
// spread and never below NOISE_FLOOR: two base runs can agree by chance, and
// two runs of the same code on a shared runner differ by up to ~10%.
const NOISE_FLOOR = 0.1;

function pct(value) {
  return (value >= 0 ? "+" : "") + (value * 100).toFixed(0) + "%";
}

function formatVerdicts(base, head, repeat, failBelow, title) {
  const lines = [
    "## " + (title || "Server load: " + base.label + " vs " + head.label),
    "",
  ];
  lines.push(
    "| scenario | " +
      base.label +
      " ops/s | " +
      head.label +
      " ops/s | change | noise | verdict | " +
      head.label +
      " p95 ms |",
  );
  lines.push("| --- | ---: | ---: | ---: | ---: | --- | ---: |");
  const counts = { faster: 0, slower: 0, noise: 0, gate: 0 };
  Object.keys(base.scenarios).forEach(function (name) {
    const a = base.scenarios[name].sustainable;
    const b = head.scenarios[name] && head.scenarios[name].sustainable;
    const r =
      repeat && repeat.scenarios[name] && repeat.scenarios[name].sustainable;
    if (!a) {
      return;
    }
    const baseOps = r ? (a.opsPerSec + r.opsPerSec) / 2 : a.opsPerSec;
    const noise = r ? Math.abs(a.opsPerSec - r.opsPerSec) / baseOps : null;
    const threshold = Math.max(NOISE_FLOOR, noise === null ? 0 : noise * 2);
    let verdict;
    let change = null;
    if (!b) {
      verdict = "**no sustainable step**";
      counts.gate++;
    } else {
      change = (b.opsPerSec - baseOps) / baseOps;
      if (failBelow && b.opsPerSec < baseOps * failBelow) {
        verdict = "**slower, fails the gate**";
        counts.gate++;
      } else if (Math.abs(change) <= threshold) {
        verdict = "within noise";
        counts.noise++;
      } else if (change > 0) {
        verdict = "faster";
        counts.faster++;
      } else {
        verdict = "**slower**";
        counts.slower++;
      }
    }
    lines.push(
      "| " +
        name +
        " | " +
        fmt(baseOps) +
        " | " +
        (b ? fmt(b.opsPerSec) : "none") +
        " | " +
        (change === null ? "–" : pct(change)) +
        " | " +
        (noise === null ? "–" : "±" + (noise * 100).toFixed(0) + "%") +
        " | " +
        verdict +
        " | " +
        (b ? fmt(b.p95, 0) : "–") +
        " |",
    );
  });
  lines.push("");
  const parts = [];
  if (counts.gate) {
    parts.push(counts.gate + " fail the gate");
  }
  if (counts.slower) {
    parts.push(counts.slower + " slower beyond noise");
  }
  if (counts.faster) {
    parts.push(counts.faster + " faster beyond noise");
  }
  if (counts.noise) {
    parts.push(counts.noise + " within noise");
  }
  lines.push("**" + parts.join(", ") + ".**");
  lines.push("");
  lines.push(
    "ops/s is the busiest step that kept p95 under " +
      base.sloMs +
      " ms with under 1% errors" +
      (repeat
        ? "; the base column is the mean of two base runs, one before and one after " +
          head.label +
          ", and noise is their spread"
        : "") +
      ". A change counts when it is bigger than " +
      (NOISE_FLOOR * 100).toFixed(0) +
      "% and twice the noise" +
      (failBelow
        ? "; the gate fails a scenario under " +
          Math.round(failBelow * 100) +
          "% of the base"
        : "") +
      ". Base and head ran back to back on one runner with the load generator, so compare ratios, not absolute numbers.",
  );
  [base, head, repeat].forEach(function (run) {
    if (run && run.integrity) {
      lines.push(
        "- " +
          run.label +
          " concurrent-save check: " +
          (run.integrity.pass
            ? "pass"
            : "**FAIL** (" +
              run.integrity.failures.length +
              " data problems, " +
              (run.integrity.saveErrors + run.integrity.outlineErrors) +
              " failed requests)" +
              statusText(run.integrity.errorStatuses)),
      );
    }
  });
  return lines.join("\n") + "\n";
}

function formatCompare(runs) {
  const names = [];
  runs.forEach(function (run) {
    Object.keys(run.scenarios).forEach(function (name) {
      if (names.indexOf(name) === -1) {
        names.push(name);
      }
    });
  });
  const lines = ["# Server load comparison", ""];
  const header = ["scenario"];
  runs.forEach(function (run, index) {
    header.push(run.label + " ops/s (p95)");
    if (index > 0) {
      header.push("vs " + runs[0].label);
    }
  });
  lines.push("| " + header.join(" | ") + " |");
  lines.push(
    "| " +
      header
        .map(function (h, i) {
          return i === 0 ? "---" : "---:";
        })
        .join(" | ") +
      " |",
  );
  names.forEach(function (name) {
    const base = runs[0].scenarios[name];
    const baseOps =
      base && base.sustainable ? base.sustainable.opsPerSec : null;
    const row = [name];
    runs.forEach(function (run, index) {
      const s = run.scenarios[name];
      const best = s && s.sustainable;
      row.push(
        best ? fmt(best.opsPerSec) + " (" + fmt(best.p95, 0) + ")" : "none",
      );
      if (index > 0) {
        row.push(
          best && baseOps
            ? (best.opsPerSec >= baseOps ? "+" : "") +
                fmt(((best.opsPerSec - baseOps) / baseOps) * 100, 0) +
                "%"
            : "–",
        );
      }
    });
    lines.push("| " + row.join(" | ") + " |");
  });
  lines.push("");
  runs.forEach(function (run) {
    if (run.integrity) {
      lines.push(
        "- " +
          run.label +
          " integrity: " +
          (run.integrity.pass
            ? "pass"
            : "FAIL (" +
              run.integrity.failures.length +
              " data problems, " +
              (run.integrity.saveErrors + run.integrity.outlineErrors) +
              " failed requests)") +
          statusText(run.integrity.errorStatuses),
      );
    }
  });
  return lines.join("\n") + "\n";
}

// Scenarios where a later run sustains less than `ratio` of the first run's
// ops/s (or nothing at all). Only scenarios the first run sustained count.
function findRegressions(runs, ratio, repeat) {
  if (!(ratio > 0)) {
    throw new Error("--fail-below needs a ratio above 0, e.g. 0.7");
  }
  const out = [];
  const base = runs[0];
  runs.slice(1).forEach(function (run) {
    Object.keys(base.scenarios).forEach(function (name) {
      const first = base.scenarios[name].sustainable;
      const again =
        repeat && repeat.scenarios[name] && repeat.scenarios[name].sustainable;
      const got = run.scenarios[name] && run.scenarios[name].sustainable;
      if (!first || !run.scenarios[name]) {
        return;
      }
      // with a repeat run, the base is the mean of both base runs
      const want = {
        opsPerSec: again
          ? (first.opsPerSec + again.opsPerSec) / 2
          : first.opsPerSec,
      };
      if (!got || got.opsPerSec < want.opsPerSec * ratio) {
        out.push(
          run.label +
            " " +
            name +
            ": " +
            (got ? fmt(got.opsPerSec) : "none") +
            " ops/s against " +
            fmt(want.opsPerSec),
        );
      }
    });
  });
  return out;
}

// ---------------------------------------------------------------- main

async function main() {
  const argv = minimist(process.argv.slice(2), {
    boolean: ["compare", "help"],
    string: [
      "base-url",
      "sites-dir",
      "label",
      "out",
      "report",
      "server-cpus",
      "fail-below",
      "repeat",
      "title",
    ],
  });
  if (argv.help) {
    process.stdout.write(
      fs.readFileSync(__filename, "utf8").split("\n").slice(3, 47).join("\n") +
        "\n",
    );
    return 0;
  }
  if (argv.compare) {
    const runs = argv._.map(function (file) {
      return JSON.parse(fs.readFileSync(path.resolve(String(file)), "utf8"));
    });
    if (runs.length < 2) {
      throw new Error("--compare needs two or more results JSON files");
    }
    const repeat = argv.repeat
      ? JSON.parse(fs.readFileSync(path.resolve(String(argv.repeat)), "utf8"))
      : null;
    const regressions = argv["fail-below"]
      ? findRegressions(runs, Number(argv["fail-below"]), repeat)
      : [];
    let markdown =
      repeat && runs.length === 2
        ? formatVerdicts(
            runs[0],
            runs[1],
            repeat,
            argv["fail-below"] ? Number(argv["fail-below"]) : null,
            argv.title ? String(argv.title) : null,
          )
        : formatCompare(runs);
    // the verdict table already marks each scenario that fails the gate
    if (argv["fail-below"] && !(repeat && runs.length === 2)) {
      markdown +=
        "\n" +
        (regressions.length
          ? "**Regression** (under " +
            Math.round(Number(argv["fail-below"]) * 100) +
            "% of " +
            runs[0].label +
            "):\n" +
            regressions
              .map(function (r) {
                return "- " + r;
              })
              .join("\n")
          : "No scenario fell under " +
            Math.round(Number(argv["fail-below"]) * 100) +
            "% of " +
            runs[0].label +
            ".") +
        "\n";
    }
    if (argv.report) {
      fs.writeFileSync(path.resolve(argv.report), markdown);
    }
    process.stdout.write(markdown);
    return regressions.length ? 1 : 0;
  }
  const scenarios = parseList(argv._[0], ALL_SCENARIOS);
  scenarios.forEach(function (name) {
    if (ALL_SCENARIOS.indexOf(name) === -1) {
      throw new Error("unknown scenario " + name);
    }
  });
  const levels = parseList(argv.concurrency, ["1", "4", "16", "32"]).map(
    function (n) {
      return Math.max(1, parseInt(n, 10));
    },
  );
  const durationMs = (argv.duration ? Number(argv.duration) : 15) * 1000;
  const sloMs = argv["slo-ms"] ? Number(argv["slo-ms"]) : 1000;
  const size = argv.size ? parseInt(argv.size, 10) : 500;
  const sitesDir = normalizeSitesDir(argv["sites-dir"]);
  const server = await startServer(argv);
  try {
    const label = String(argv.label || server.booted || server.baseUrl);
    const fixtureName = "perf" + size;
    log("fixture " + fixtureName + " on " + server.baseUrl);
    const fixture = await ensureFixtureSite(
      server.baseUrl,
      server.credentials,
      fixtureName,
      sitesDir,
    );
    const siteBase = siteBaseUrl(server.baseUrl, sitesDir, fixture.name);
    const maxUsers = Math.max.apply(
      null,
      levels.concat([argv["integrity-users"] || 8]),
    );
    const request = makeClient(server.baseUrl, maxUsers * 2);
    const siteJson = await request("GET", siteBase + "site.json", {
      keepText: true,
    });
    const stored = JSON.parse(siteJson.text);
    // non-200 answers by status, per scenario, so a failing step says why
    let statuses = {};
    const tallied = async function (method, target, options) {
      const res = await request(method, target, options);
      if (res.status !== 200) {
        statuses[res.status] = (statuses[res.status] || 0) + 1;
      }
      return res;
    };
    const ctx = {
      request: tallied,
      credentials: server.credentials,
      site: fixture.name,
      siteBase: new URL(siteBase).pathname,
      items: stored.items,
      outlineItems: stored.items,
    };
    const results = {
      label: label,
      target: server.baseUrl,
      fixture: fixture.name,
      pages: stored.items.length,
      durationSec: durationMs / 1000,
      sloMs: sloMs,
      startedAt: new Date().toISOString(),
      scenarios: {},
      integrity: null,
    };
    const runners = buildScenarios(ctx);
    for (let s = 0; s < scenarios.length; s++) {
      const name = scenarios[s];
      // a fresh session per scenario keeps long runs inside the JWT lifetime
      ctx.session = await login(
        server.baseUrl,
        server.credentials,
        fixture.name,
      );
      statuses = {};
      if (name === "integrity") {
        log("integrity: concurrent page saves + outline saves");
        results.integrity = await runIntegrity(
          ctx,
          argv["integrity-users"] ? parseInt(argv["integrity-users"], 10) : 8,
          argv["integrity-saves"] ? parseInt(argv["integrity-saves"], 10) : 10,
        );
        results.integrity.errorStatuses = statuses;
        log("integrity: " + (results.integrity.pass ? "pass" : "FAIL"));
        continue;
      }
      const cap = WRITE_CAP[name] || Infinity;
      const capped = levels.filter(function (n) {
        return n <= cap;
      });
      results.scenarios[name] = await sweep(
        name,
        runners[name],
        capped.length ? capped : [Math.min(cap, levels[0])],
        durationMs,
        sloMs,
      );
      results.scenarios[name].errorStatuses = statuses;
    }
    const safeLabel = label
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    const out = argv.out
      ? path.resolve(argv.out)
      : path.join(
          __dirname,
          "results",
          "server-" + (safeLabel || "run") + ".json",
        );
    const report = argv.report
      ? path.resolve(argv.report)
      : out.replace(/\.json$/, ".md");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(results, null, 2) + "\n");
    const markdown = formatRun(results);
    fs.writeFileSync(report, markdown);
    process.stdout.write("\n" + markdown);
    log("wrote " + out);
    return results.integrity && !results.integrity.pass ? 1 : 0;
  } finally {
    await server.stop();
  }
}

main().then(
  function (code) {
    process.exit(code);
  },
  function (e) {
    process.stderr.write(
      "[perf:server] " + (e && e.stack ? e.stack : e) + "\n",
    );
    process.exit(2);
  },
);
