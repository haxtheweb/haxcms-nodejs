# Perf + memory harness

Repeatable front-end performance and memory checks for HAXcms sites, run
against a real server and system Chrome (the same setup as `test/e2e`).
Tracks: haxtheweb/issues#3245.

Lighthouse alone does not catch memory problems: a page can score well while
every visit leaves components, MobX reactions or observers behind. This
harness counts what stays reachable per visit, measures cold loads, and times
the outline designer, on seeded fixture sites of any size.

## Quick start

```bash
npm run perf:memory -- --short      # ~5 min: leaks per visit and per opened screen
npm run perf:lighthouse -- --short  # ~1 min: cold load on a throttled phone
npm run perf:check                  # ~10 min: everything, compared to budgets.json
npm run perf:scale -- --sizes 100,500,1000   # growth with page count
```

Each run writes `test/perf/results/<command>-<profile>.json` and a markdown
report next to it (`--out` / `--report` to choose). With no `--base-url`, the
harness boots an isolated server (temp `HAXCMS_ROOT`, ephemeral port, real
auth) and builds the fixture site in it, then throws it away.

## Commands

| command         | what it does                                                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `all` (default) | site + memory + lighthouse + outline on one fixture                                                                                                            |
| `memory`        | client-side navigation churn as a reader, then as an editor (edit mode every 5th visit), then idle; then edit mode and the settings screens, opened and closed |
| `lighthouse`    | cold loads, phone (4x CPU, slow 4G) and desktop, home and deep page                                                                                            |
| `outline`       | log in and open the outline designer (Site settings > Structure)                                                                                               |
| `scale`         | site + reader memory + load + outline at each of `--sizes`, with a growth report                                                                               |
| `site`          | only build the fixture (use with `--base-url` to keep it on a dev server)                                                                                      |

Options: `--short` (fewer visits, one load run), `--size <n>` (default 500),
`--sizes a,b,c`, `--check`, `--out`, `--report`, `--base-url`,
`--sites-dir <dir>` (the URL folder sites are served from; default `_sites`).

## Against haxcms-php

The harness builds its fixture through the HTTP API only, so it runs against
a haxcms-php server too. haxcms-php serves sites from `/sites/`, not `/_sites/`:

```bash
HAXCMS_PERF_PASSWORD=admin node test/perf/run.cjs all \
  --base-url http://haxcms.ddev.site --sites-dir sites
```

`budgets.json` is tuned for haxcms-nodejs, so run without `--check` until
haxcms-php has a baseline of its own (haxtheweb/issues#3355).

## Fixtures

`perf<N>` is a seeded course outline of exactly N pages: modules of 4 lessons
x 5 pages, page bodies built from the kinds of blocks real pages have
(headings, lists, collapses, self-checks, grid-plate, accent-card). Same N,
same site, so runs compare across machines. Sites are created through the API
(`createSite`, then bulk item creates of about 250 pages per request), so
10,000 pages works the same way as 500.

## What gets measured

Memory (`reader.<fixture>`, `editor.<fixture>`). GC is forced before every
sample; growth is over the measured visits after 10 warmup visits:

- `heapKBPerVisit`, `nodesPerVisit`, `listenersPerVisit`
- `reactionsPerVisit`: MobX reactions created and never disposed (a
  `Reaction.prototype.schedule_` hook records each one)
- `detachedObserved`: ResizeObserver / IntersectionObserver targets that left
  the document but are still observed (the observer keeps them alive)
- `i18nDeadEntries`: i18n-manager registrations whose element is gone
- `idleRequests`, `idleTimers`, `idleGrowthKB`: work done while nobody touches
  the tab
- `navMsMedian`: click to page content in the store; `navTimeouts` must be 0

Edit mode and settings screens (`screens.<fixture>`): edit mode turned on and
off on one page, then Blocks, Features, Editor and Structure each opened and
closed, after two opens to warm up:

- `<screen>NodesPerOpen`, `<screen>ListenersPerOpen`: what is still held after
  each close. A screen that lets go of itself sits near 0, whatever the size of
  the site; up to about 100 nodes come and go with garbage collection
- `screenFailures`: screens that did not open or close; must be 0

A new settings screen goes in the `SCREENS` list in `screens.cjs`.

The `screens` budgets were set on front end 26.12.2, before the leaks they
measure were fixed, so they only stop those from getting worse. With the fixes,
8 opens each on `perf500` left 0 to 38 nodes and no listeners per open: when
that front end ships here, set every `NodesPerOpen` and `ListenersPerOpen`
budget to `{ "max": 0 }` with its slack.

Load (`mobile.deep.<fixture>` etc.), median of the runs, cold cache:
`lcpMs`, `fcpMs`, `blockingMs` (long tasks after FCP, minus 50 ms each),
`requests`, `transferKB`, `elements` (including shadow roots), `heapMB`.

Lighthouse is large, so it is not a dependency of the server. Its version is
locked in `test/perf/lighthouse/` (own package.json + lockfile). When it can be
loaded, load scenarios also report `lighthouseScore`, `lighthouseLcpMs`,
`lighthouseTbtMs`:

```bash
npm ci --prefix test/perf/lighthouse
HAXCMS_PERF_LIGHTHOUSE_DIR=test/perf/lighthouse npm run perf:lighthouse
```

Outline designer (`outline.<fixture>`): `outlineOpenMs` (click to rows on
screen and stable), `outlineRows`, `outlineHeapMB`, `outlineNodes`.

Site (`site.<fixture>`): `siteJsonKB`, `siteJsonGzipKB`, `siteJsonMs`,
`pageHtmlKB`, `pageHtmlMs` (what the server sends before any script runs).

## Budgets

`budgets.json` has a `full` and a `short` profile. A budget is a number (a
ceiling), `{ "max": n, "slack": s }` (a ceiling plus an absolute allowance,
for metrics that should sit near 0) or `{ "min": n }` (a floor, for scores).
Every limit is widened by `tolerance` (15%). A budgeted metric that is
missing from the run fails, so a scenario can't silently stop running.

The budgets are the measured values of `main` at the time they were set
(bundled front end 26.8.0). Counts (reactions, observed nodes, elements,
requests, bytes) carry little slack because they don't depend on the machine.
Timings (LCP, blocking time, navigation, outline open) carry wide slack because
CI runners are slower than a developer machine; if the weekly job's timings
sit far from these numbers, re-baseline the timing budgets from its artifact.
When a fix lands and its front end ships, lower them to the new numbers in the
same PR that updates the build, so the improvement can't quietly regress.

## Measuring a webcomponents branch

The harness measures whatever front end the server serves. To measure the
monorepo instead of the bundled build:

```bash
NODE_ENV=development HAXCMS_WEBCOMPONENTS_ROOT=../webcomponents \
  npm run perf:memory -- --short
```

Run it on the branch and on `main` and compare the two JSON files.

## Scale runs

`scale` reports each metric across sizes with its growth: the log-log slope
of value against page count (about 0 flat, about 1 linear, above 1.15
super-linear) and a projection to 10,000 pages along that slope. The
projection is a line, not a measurement; use it to rank where to look, then
run the size you care about. Super-linear metrics are listed at the end.

## Server load and capacity

`npm run perf:server` answers a different question from the rest of this
harness: how much traffic one backend serves on a given machine, and whether
concurrent saves keep a site whole. It needs no browser and speaks only the
HTTP API, so it runs against haxcms-nodejs and haxcms-php alike.

```bash
# haxcms-nodejs: boots an isolated server in its own process, pinned to CPU 1
taskset -c 0 npm run perf:server -- --server-cpus 1

# haxcms-php (or any running server)
HAXCMS_PERF_PASSWORD=... npm run perf:server -- \
  --base-url http://localhost:8080 --sites-dir sites --label php-26.12.0

# compare two or more runs (the first is the baseline)
npm run perf:server -- --compare test/perf/results/server-php-26.12.0.json \
  test/perf/results/server-php-main.json
```

Each scenario is stepped through `--concurrency` (default 1,4,16,32 virtual
users, closed loop) for `--duration` seconds a step. A step is sustainable
when its p95 is at or under `--slo-ms` (default 1000) with under 1% errors;
the report gives the busiest sustainable step, every step, and the status of
any non-200 answer.

| scenario    | what one op is                                                                                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `land`      | GET a deep page's route: the server-rendered HTML a visitor arrives on                                                                                              |
| `navigate`  | GET a page's content file, what each click inside the site fetches                                                                                                  |
| `siteJson`  | GET `site.json`                                                                                                                                                     |
| `visit`     | land + `site.json` + 3 navigates: one visitor (front-end assets not counted)                                                                                        |
| `login`     | POST `/system/api/v1/session/login`                                                                                                                                 |
| `read`      | GET `x/api/v1/items/{id}` as a signed-in editor                                                                                                                     |
| `save`      | PATCH `x/api/v1/content/{id}`; each user saves its own page (max 8 users)                                                                                           |
| `outline`   | PATCH `x/api/v1/site/outline` with the whole outline, unchanged (max 4 users)                                                                                       |
| `integrity` | 8 editors save their own pages while another saves the outline, then `site.json` and every page body are checked from what the server serves. Exit 1 when it fails. |

`--compare base.json head.json --repeat base-again.json --fail-below 0.7`
is what CI uses on backend pull requests (haxcms-nodejs and haxcms-php
`server-load` workflows). The base is measured, then the head, then the base
again on the same runner; the two base runs give the noise, and each scenario
gets a verdict: within noise, faster, slower (more than 10% and more than twice
the noise), or slower and failing the gate (under 70% of the base). The
report is posted as one pull request comment, updated on each push, and the
job fails only on the gate or a failed concurrent-save check.

Reading the numbers:

- Run the generator on other CPUs (or another machine) than the server:
  `taskset -c 0` for the harness, the server's processes on the rest. On one
  generator core, static-file numbers above about 2,000/s are the generator's
  ceiling, not the server's.
- To size a VPS, run the server with that machine's CPU and memory. Compare
  versions on the same machine in the same sitting; the ratio between runs
  holds up better than any single number.
- `visit` per second times 3,600 is visits an hour at full load. Plan for
  peaks well under that.
- Saves to one site are serialized by the site write lock, so `save` ops/s is
  per site; several sites save in parallel. A save that waits longer than the
  lock's timeout answers 503 and changes nothing.
- It writes only to the `perf<N>` fixture site it builds (or reuses).

## When to run it

Run `npm run perf:memory -- --short` before a PR that touches
haxcms-elements core, the store, the site menu, i18n or a theme, and attach
the numbers if they moved. CI runs `perf:check` weekly (Sunday night) against `main` and on
PRs labeled `perf`.
