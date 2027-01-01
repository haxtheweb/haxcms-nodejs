[![Project Status: Active – The project has reached a stable, usable state and is being actively developed.](https://www.repostatus.org/badges/latest/active.svg)](https://www.repostatus.org/#active)
[![build](https://github.com/haxtheweb/haxcms-nodejs/actions/workflows/build.yml/badge.svg?branch=main)](https://github.com/haxtheweb/haxcms-nodejs/actions/workflows/build.yml?query=branch%3Amain)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/haxtheweb/haxcms-nodejs/badge)](https://securityscorecards.dev/viewer/?uri=github.com/haxtheweb/haxcms-nodejs)
[![Published on npm](https://img.shields.io/npm/v/@haxtheweb/haxcms-nodejs?style=flat)](https://www.npmjs.com/package/@haxtheweb/haxcms-nodejs)
[![License](https://img.shields.io/github/license/haxtheweb/haxcms-nodejs)](https://github.com/haxtheweb/haxcms-nodejs/blob/main/LICENSE.md)
[![Contributor Covenant](https://img.shields.io/badge/Contributor%20Covenant-2.1-4baaaa.svg)](/CODE_OF_CONDUCT.md)
[![Community Support](https://badgen.net/badge/support/community/cyan?icon=awesome)](/SUPPORT.md)
[![Discord](https://badgen.net/badge/icon/discord?icon=discord&label)](https://discord.gg/aCGxmRHEJP)
[![#HAXTheWeb](https://img.shields.io/badge/-HAXTheWeb-999999FF?style=flat&logo=data:image/svg%2bxml;base64,PHN2ZyBpZD0iZmVhMTExZTAtMjEwZC00Y2QwLWJhMWQtZGZmOTQyODc0Njg1IiBkYXRhLW5hbWU9IkxheWVyIDEiIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgdmlld0JveD0iMCAwIDE4NC40IDEzNS45NyI+PGRlZnM+PHN0eWxlPi5lMWJjMjAyNS0xODAwLTRkYzItODc4NS1jNDZlZDEwM2Y0OTJ7ZmlsbDojMjMxZjIwO308L3N0eWxlPjwvZGVmcz48cGF0aCBjbGFzcz0iZTFiYzIwMjUtMTgwMC00ZGMyLTg3ODUtYzQ2ZWQxMDNmNDkyIiBkPSJNNzguMDcsODMuNDVWNTVIODYuMnY4LjEzaDE2LjI2djQuMDdoNC4wN1Y4My40NUg5OC40VjY3LjE5SDg2LjJWODMuNDVaIi8+PHBvbHlnb24gcG9pbnRzPSIxNTMuMTMgNjMuNyAxNTMuMTMgNTEuMzkgMTQwLjU0IDUxLjM5IDE0MC41NCAzOS4wOSAxMjcuOTUgMzkuMDkgMTI3Ljk1IDI2Ljc5IDEwMi43OCAyNi43OSAxMDIuNzggMzkuMDkgMTE1LjM2IDM5LjA5IDExNS4zNiA1MS4zOSAxMjcuOTUgNTEuMzkgMTI3Ljk1IDYzLjcgMTQwLjU0IDYzLjcgMTQwLjU0IDc2IDEyNy4zNiA3NiAxMjcuMzYgODguMyAxMTQuNzggODguMyAxMTQuNzggMTAwLjYxIDEwMi4xOSAxMDAuNjEgMTAyLjE5IDExMi45MSAxMjcuMzYgMTEyLjkxIDEyNy4zNiAxMDAuNjEgMTM5Ljk1IDEwMC42MSAxMzkuOTUgODguMyAxNTIuNTQgODguMyAxNTIuNTQgNzYgMTY1LjcyIDc2IDE2NS43MiA2My43IDE1My4xMyA2My43Ii8+PHBvbHlnb24gcG9pbnRzPSIzMy4xMyA2My43IDMzLjEzIDUxLjM5IDQ1LjcyIDUxLjM5IDQ1LjcyIDM5LjA5IDU4LjMxIDM5LjA5IDU4LjMxIDI2Ljc5IDgzLjQ4IDI2Ljc5IDgzLjQ4IDM5LjA5IDcwLjg5IDM5LjA5IDcwLjg5IDUxLjM5IDU4LjMxIDUxLjM5IDU4LjMxIDYzLjcgNDUuNzIgNjMuNyA0NS43MiA3NiA1OC44OSA3NiA1OC44OSA4OC4zIDcxLjQ4IDg4LjMgNzEuNDggMTAwLjYxIDg0LjA3IDEwMC42MSA4NC4wNyAxMTIuOTEgNTguODkgMTEyLjkxIDU4Ljg5IDEwMC42MSA0Ni4zMSAxMDAuNjEgNDYuMzEgODguMyAzMy43MiA4OC4zIDMzLjcyIDc2IDIwLjU0IDc2IDIwLjU0IDYzLjcgMzMuMTMgNjMuNyIvPjwvc3ZnPg==)](https://haxtheweb.org/)

# HAXcms with nodejs backend

Start the server in any HAXsite or HAXcms instance

## Onboarding

New to the HAX ecosystem? **[Start here](https://github.com/haxtheweb/issues/blob/master/CONTRIBUTING.md)** — the single onboarding guide covers prerequisites, cloning the core repos, installing, and running each project locally.

## Who HAXcms is for

- **Faculty, instructors, and course designers** — author course sites, OER materials, and microsites in the browser with HAX, then publish them anywhere.
- **Instructional designers and content teams** — build accessible, standards-based pages out of web components, with no build tooling to maintain.
- **Campus IT and system administrators** — a self-hosted, database-free Node.js backend: flat files, git-backed publishing, an OpenAPI-documented, JWT-authenticated v1 REST API (conformance-tested), and configuration-driven deployment profiles.
- **Students and learners** — consume fast, offline-capable, WCAG-aligned static sites on any device.
- **Desktop and CLI users** — this backend is the engine wrapped by the HAX desktop app and driven by the `hax` CLI.

![HAXcms nodejs backend](screenshots/haxcms-nodejs.png)

## Run commands

Needs Node.js 22.12 or newer (26 is the latest LTS) and yarn (`npm install -g yarn`). This repo tracks `yarn.lock`; `npm install` rewrites it.

```bash
yarn install
npm start
```

Visit http://localhost:3000 if it doesn't automatically open

### Network binding

- `HAXCMS_HOST` sets the interface the server listens on (e.g. `127.0.0.1`,
  `0.0.0.0`, `::`, or a specific address). When unset, the server listens on
  all interfaces — **except** in no-login mode.
- No-login mode (`npx @haxtheweb/haxcms-nodejs`, `npm run dev:nologin`, i.e.
  `HAXCMS_DISABLE_JWT_CHECKS`) binds `127.0.0.1` only, so an unauthenticated
  instance is not reachable from other machines. To deliberately expose it on
  your LAN set `HAXCMS_HOST=0.0.0.0`; a loud warning is printed because anyone
  who can reach the port can edit every site.

### Public address

- `HAXCMS_PUBLIC_URL` is the address people reach this install at (e.g.
  `https://hax.example.edu`). A site with no Domain of its own uses it, plus the
  sites folder and the site's name, wherever a plugin has to write a full address:
  RSS and Atom feeds, calendar files, webhooks. With neither set those leave the
  address out or write nothing, since a made-up one would lead nowhere. Sites
  are taken to be under `/sites/`; this server answers them under `/_sites/`,
  so without a proxy that maps the two set `HAXCMS_SITES_PATH=_sites` as well.

### Email

Sign-in links, and plugins that write to a site's owner, need a mail server. [EMAIL.md](EMAIL.md) says how to set one up, and which DNS records (SPF, DKIM and DMARC) keep messages out of spam.

### Scheduled jobs

Plugins can have jobs that run on a schedule, such as deleting old form submissions. They run while the server does, so there is nothing to set up. Times are in the server's time zone (`TZ`).

To run them from cron instead, set `"scheduler": { "automatic": false }` in `config.json` and add a line like this for the user the server runs as:

```
*/5 * * * * cd /path/to/haxcms && node node_modules/@haxtheweb/haxcms-nodejs/dist/runSchedules.js
```

**System Settings, Scheduled jobs** lists every job, how it last went and when it is next due, and runs one when you ask. The script does the listing with `--list`.

### One site at the web root

Started in a site's own folder (the one with `site.json`), HAXcms serves that
site at `/`, with its editor and the whole site API. There is no list of sites:
**System Settings** in your user menu opens `/system/workbench/`, for email,
plugins and scheduled jobs. Turn on the login link (**Site Settings, SEO**) to
sign in from any page. Settings and passwords are kept outside the site, in a
`_config` folder next to it or in your home folder. haxcms-php does the same
when **One site** is chosen in its installer.

### Embedding (`HAXCMS_EMBEDDED`)

- `HAXCMS_EMBEDDED=1` is for hosting haxcms-nodejs inside another runtime, such
  as [haxcms-browser](https://github.com/haxtheweb/haxcms-browser), which runs
  it in a browser Worker. `src/app.js` builds the Express app and every route as
  usual but creates no HTTP server, never listens and starts no background
  timers. The host waits for the exported `appReady` promise and then passes
  requests to the exported `app`. Unset, nothing changes.

### First-run admin credentials

On first start, if the config directory (`_config/` next to your sites, or
`~/.haxcmsconfig`) has no `.user` file, an `admin` user is created with a
random password. Only the scrypt hash is stored in `.user`; the plaintext is
written once to `.initial-admin-password` in the same config directory with
mode `0600`, and the log shows only that file's path. The password is also
echoed to the terminal when stderr is an interactive TTY, but never to piped
or captured logs (Docker, systemd, CI). Log in, change the password, then
delete `.initial-admin-password`. When `HAXCMS_RUNTIME_USERNAME` /
`HAXCMS_RUNTIME_PASSWORD` are supplied those credentials are used
instead, on every start, and can't be changed in HAXcms: no admin is created, and no `.user` or password file is written. A
later start without them creates the admin then.

To choose the account yourself and still be able to change its password, set
`HAXCMS_INSTALL_PASSWORD` (at least 12 characters), or
`HAXCMS_INSTALL_PASSWORD_FILE` for a file that holds it, with
`HAXCMS_INSTALL_USERNAME` (`admin` unless given) and `HAXCMS_INSTALL_EMAIL`
if you like. They are read once, while there is no account yet. A password that
won't do stops the server with the reason.

### Ubuntu server

On Ubuntu 24.04 or 26.04, the installer sets up Node.js, a `haxcms` system
user, the built server and a systemd service. No web server is installed:
Node serves HTTP itself, on port 3000 unless you pass `--port`.

```bash
git clone https://github.com/haxtheweb/haxcms-nodejs.git
sudo bash haxcms-nodejs/scripts/install/haxcms-nodejs-install.sh
```

- Node.js 26 (the latest LTS) by default; `--node 22` or `--node 24` pick
  another supported line. It comes from nodejs.org and is checked against the
  release's published SHA-256.
- The server is built into `/opt/haxcms-nodejs`. Sites and configuration live
  in `/var/lib/haxcms-nodejs` (`_sites` and `.haxcmsconfig`), which is what to
  back up. Service settings (`PORT`, `HAXCMS_HOST`) are in
  `/etc/haxcms-nodejs.env`.
- First sign-in: `sudo cat /var/lib/haxcms-nodejs/.haxcmsconfig/.initial-admin-password`.
- To update, `git pull` in the checkout and run the installer again. It
  rebuilds and restarts the service and leaves sites and settings alone.
- `scripts/install/ubuntu24.04.sh` and `ubuntu26.04.sh` run the same installer
  for one release. `--help` lists every flag.

Then set the [production settings](#production-settings) below.

### Docker

The image runs as the non-root `node` user and declares three volumes:
`/app/_sites` (site content), `/app/_archived` (archived sites) and
`/home/node/.haxcmsconfig` (keys, salt, hashed admin user, API keys). Mount all
three to persist data and secrets across
container re-creation, e.g.

```bash
docker run -p 3000:3000 \
  -v haxcms-sites:/app/_sites -v haxcms-archived:/app/_archived \
  -v haxcms-config:/home/node/.haxcmsconfig \
  -e HAXCMS_INSTALL_USERNAME=admin -e HAXCMS_INSTALL_PASSWORD='<strong secret>' \
  -e HAXCMS_INSTALL_EMAIL=you@example.com \
  haxcms-nodejs
```

Without an account of your own, read the seeded password with
`docker exec <container> cat /home/node/.haxcmsconfig/.initial-admin-password`.

### Production settings

The server starts without these; with `NODE_ENV=production` it prints a
`SECURITY:` line at startup for each of the first two that is missing. Set them before the server takes
public traffic. They live in the `security` block of `config.json` in the
config directory (`_config/`, or `~/.haxcmsconfig`; in the Docker image
`/home/node/.haxcmsconfig/config.json`):

```json
{
  "security": {
    "allowedHosts": ["cms.example.edu"],
    "trustedProxies": ["10.0.0.5"]
  }
}
```

- `allowedHosts`: the public hostname(s), with the port if it is not 80 or 443. Without it, absolute URLs in responses (canonical and
  alternate links, site metadata, the upload address the editor is given,
  the OpenAPI server URL) are built from whatever `Host` header a client
  sends.
- `trustedProxies`: the addresses of the reverse proxy or load balancer in
  front of the server. Without it the server sees every visitor as the
  proxy's address, so all of them share one request ceiling and one login
  throttle, and HTTPS on the proxy is not detected. `trustProxy` takes a hop
  count (`1`), an address or CIDR, or a list of them instead; `true` is
  ignored because it would let any client forge `X-Forwarded-*`.
- `NODE_ENV=production`: the Docker image sets it. Run the server with it
  anywhere else too: it always marks the refresh cookie `Secure` and it makes
  the server ignore `HAXCMS_DISABLE_JWT_CHECKS` (no-login mode), which should
  not be in a production environment at all.
- Serve over HTTPS. If the proxy ends TLS and `trustedProxies` cannot be set,
  `"forceSecureCookie": true` keeps the refresh cookie `Secure`.
- `siteZipImport` (or `HAXCMS_SITE_ZIP_IMPORT=true`) stays off unless everyone
  who can create a site is trusted to run JavaScript on this address. It
  decides whether a site's own JavaScript (`custom/` `.js` files) comes along
  when a site is imported from a zip or from another HAXcms address.

## API conformance testing

Run endpoint conformance checks against `src/openapi/site-spec.yaml`:

```bash
npm run test:api-conformance
```

The runner creates an isolated runtime workspace, then bootstraps a real site via API before endpoint checks run.

- The first bootstrap step calls `createSite` and generates a runtime site name:
  - `haxcms-test-harness-{timestampStartOfTest}`
- All conformance calls then run against that real site path.
- Optional runtime login override values:
  - `HAXCMS_TEST_USERNAME`
  - `HAXCMS_TEST_PASSWORD`

Runtime credential overrides are also supported in-process via globals:

- `globalThis.HAXCMS_RUNTIME_CREDENTIALS = { username, password }`
- `globalThis.HAXCMS_RUNTIME_USERNAME`
- `globalThis.HAXCMS_RUNTIME_PASSWORD`
- `globalThis.HAXCMS_RUNTIME_EMAIL`, optional: an email address to suggest in
  My Settings. Nothing is sent to it until you confirm it there, so a forgotten
  password can then be solved with an emailed sign-in link (see [EMAIL.md](EMAIL.md))

When no `globalThis` override is set, the same `HAXCMS_RUNTIME_USERNAME` /
`HAXCMS_RUNTIME_PASSWORD` / `HAXCMS_RUNTIME_EMAIL` values are also read from
`process.env`, so they can be supplied as plain environment variables (e.g. Replit Secrets, Docker/host
env vars) instead of JS globals. `globalThis` values always take precedence
over the environment when both are present.

### Current coverage snapshot

Current automated test coverage in this repository is the API conformance suite:

- Suite file: `test/api-conformance/site-spec.conformance.test.cjs`
- Script: `npm run test:api-conformance`
- Additional test scripts/suites are not currently wired in `package.json`

The suite currently validates:

- Discovery/spec endpoints:
  - `getSiteApiDiscovery`, `getSiteOpenApi`, `getSiteOpenApiJson`, `getSiteOpenApiYaml`, `getApiCatalog`
- Site/content graph endpoints:
  - `getSiteSummary`, `listEntityDescriptors`, `listEntityRecords`, `getEntityRecord`, `listSchemas`, `listItems`, `getItemByIdOrSlug`, `listContent`, `getContentByIdOrSlug`, `listTags`, `searchContent`
- Component and metadata endpoints:
  - `listCustomElements`, `getCustomElementByName`, `listBlocks`, `getBlockByName`, `getBlockUsage`
- Theme/report/analytics endpoints:
  - `listThemes`, `getActiveTheme`, `getThemeByName`, `listReports`, `getReportByName`, `getAnalyticsCapabilities`
- Secured file and revision endpoints:
  - `listFiles`, `createFile`, `getFileByUuid`, `updateFileByUuid`, `replaceFileContent`, `deleteFileByUuid`, `listItemRevisions`

Behavior coverage in the same suite includes:

- OpenAPI response/schema conformance checks
- Auth matrix checks for secured routes (no auth, bearer-only, invalid site token, valid site token)
- Boundary/error checks (missing required params, invalid ids/slugs, pagination/query bounds)
- Representation/header checks (`json`, `yaml`, `xml`, `md`, `html` where supported)
- End-to-end file lifecycle checks (create → list/find → get → update → delete)

Temporary known skip in the suite:

- `getApiCatalog returns linkset payload`
  - Reason: runtime `/.well-known/api-catalog` fixture behavior is still being finalized

## Fault injection testing

The critical write paths (the outline designer's bulk save `PATCH /x/api/v1/site/outline`, page content save, page create/delete, site settings save, file upload) are tested with faults injected at the filesystem boundary: `fs-extra` methods are mocked with `node:test` mocks so a write, copy or move throws `ENOSPC`, `EACCES` or `EXDEV`, or writes half a file and then fails. Malformed outline payloads (not an array, partial outline, missing ids, duplicate ids, missing parent, parent cycles) are covered too. No production code seam is used.

- `test/unit/fault-injection-save-outline.test.cjs`: the saveOutline handler against a real site on disk
- `test/unit/fault-injection-critical-writes-http.test.cjs`: the real server in-process, over HTTP

Both run in `npm test` (blocking). To run only these:

```bash
node --test test/unit/fault-injection-*.test.cjs
```

The invariants they protect, for every fault:

- the client gets a non-2xx response with the OpenAPI `ApiError` envelope (`{ status, data: { message } }`) the UI can show
- what was on disk before (`site.json`, the page file) is unchanged, and nothing is left on disk that `site.json` does not list
- the server keeps answering requests

The write invariants behind them, kept the same in haxcms-php:

- every `site.json` write is atomic: a temp file in the same directory is written, flushed and renamed over it (`JSONOutlineSchema.writeFileAtomic`), so a failed write leaves the previous `site.json` as it was
- an outline that cannot be encoded as JSON is an error, never a silent no-op: `JSONOutlineSchema.save()` throws and `site.json` is left as it was
- a `site.json` that does not parse to an outline is refused on load, never treated as an empty outline that a save could write over it
- an invalid outline payload (items that are not objects, an item without an id, a new page id sent twice, a parent cycle) is rejected with a 400 before anything is written
- a page folder exists only for a page `site.json` lists: a request that created page folders removes them again when the `site.json` write that would list them fails
- an error thrown inside any API route answers the 500 `ApiError` envelope (`src/lib/routeHandlerError.js`); it never leaves the request hanging or stops the server
- listing themes or skeletons never fails because the enabled-map housekeeping save under `<configDirectory>/settings/` failed: the list is answered from memory and the failed save is logged (`persistDetectedThemeDefaults`, `persistDetectedSkeletonDefaults`); the save routes for those maps still report a failed write

saveOutline is checkpointed, not atomic as a whole: the new structure is written to `site.json` once after the structure pass, so a failure in the later content or delete phase leaves that structure saved.

Each scenario has an id (`FI-OUT-*`, `FI-PAY-*`, `FI-NODE-*`, `FI-SITE-*`, `FI-UP-*`, `FI-HTTP-*`, `FI-SET-*`) shared with haxcms-php, which mirrors these tests; keep both backends' scenarios in step. A scenario whose invariant does not hold yet is a `test.todo` whose name says what is wrong. When the product fix lands, turn it into a plain `test` in the same PR. To add a scenario, inject the fault with `t.mock.method(fs, ...)` (restore with `t.mock.restoreAll()` before checking the server still serves), give it the next free id, and add the same id to the PHP suite.

## MCP and deployment profiles

- MCP policy defaults are controlled via `_config/config.json`.
- New installs include:
  - `deploymentProfile`: `single-site`, `self-hosted-multi-site`, or `haxiam-managed`
  - `mcp.enabled`: global MCP toggle
  - `mcp.readOnly`: write-protection toggle for future MCP write tools
- Default behavior:
  - MCP is disabled on every profile unless `mcp.enabled` is explicitly `true`.
  - Once enabled, MCP stays read-only unless `mcp.readOnly` is explicitly `false`.

# Get Help / Issues / Support

- Discord Channel - https://discord.gg/aCGxmRHEJP
- Unified issue queue - https://github.com/haxtheweb/issues/issues
- Using Merlin directly in any HAX spaces and type "Issue" to jump start a report!

## Watch and Learn more about HAX here:

- Try Hax: https://hax.cloud
- HAXCellence https://haxtheweb.org/what-is-hax
- Youtube channel - https://www.youtube.com/@haxtheweb

# Related links and tech

- [NPM Package list](https://www.npmjs.com/org/haxtheweb)
- [HAXcms (NodeJS)](https://github.com/haxtheweb/haxcms-nodejs)
- [HAXcms (PHP)](https://github.com/haxtheweb/haxcms-php)
- [Storybook docs](https://open-apis.hax.cloud/)
- [HAX [dot] PSU](https://hax.psu.edu)
- [HAX doc site](https://haxtheweb.org/)
- [HAX + 11ty](https://github.com/haxtheweb/hax11ty)

![HAX Future Traveler](https://raw.githubusercontent.com/haxtheweb/art/refs/heads/main/haxtheweb/hax-future-traveler.jpg)
