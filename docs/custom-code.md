# JavaScript and CSS across an account's sites

System Settings → Advanced → JS/CSS saves one JavaScript source and one CSS source
for the authenticated HAX account. All sites owned by that account use those sources.
Other accounts' sites and histories stay separate. There is no installation-wide
mode or scope toggle.

The operation IDs remain `reauthenticate`, `getCustomCode`, `saveCustomCode`, and
`getCustomCodeHistory`; schemas are in `src/openapi/system-spec.yaml`. The frontend
discovers them through `@system/`. Existing fields and headers are unchanged. The source
response optionally includes `reauthentication: { retryUntil, serverTime }` in server epoch
milliseconds. It restores the visible countdown after refresh without storing authorization
in the browser or extending the server deadline.

## Run and test the complete flow

From this repository, run `npm run dev:linked-assets` and open the printed URL.
Sign in with an actual HAX account, then open System Settings → Advanced → JS/CSS.
The sibling webcomponents checkout must contain `custom-code`. No shared code-editor
changes or root webcomponents build are needed.

1. Type CSS such as `p { outline: 3px solid magenta; }`.
   The isolated sample updates before saving. Actual sites remain unchanged. Use a
   visible content element for this check: a loaded theme can cover an outline on `html`.
2. Save and confirm the same HAX account's password. Refresh an owned site: it
   should show the border. Create another site with this account: it should too.
3. Save again within 60 seconds: the nonce is reused without extending its deadline.
   After the original deadline, Save requests the password again. Cancel and check
   that both editor drafts remain. Make unsaved changes in both languages, refresh,
   and reopen JS/CSS: both drafts should recover with an unsaved-draft notice. They
   should not affect actual sites or history until saved. Save/discard clears each
   pending draft. If the saved version changed elsewhere, recovery displays a review notice.
4. Use a second account in another browser profile. Its editor/history should be
   separate. Save different code and verify that each account's sites keep their
   own styles. A site always uses its owner's code, regardless of the visitor's login.
5. Inspect History without changing the draft. Load an old revision, then Save:
   this creates a new revision and retains later history. Empty saves clear only
   the selected account/language. Restore the original code after testing.
6. After nonce expiry, make three incorrect password attempts. Expect a server-enforced
   60-second cooldown that survives refresh and server restart. Correct authentication
   works after the cooldown ends. Reopen the save prompt after refreshing: it should show
   the remaining time, not a fresh minute. There is also a ceiling of 20 password checks/minute.
7. Restart Node and reload the panel and sites: saved code and histories should persist.

The dashboard does not execute account custom code. The preview is advisory: syntax
errors block the selected language's save, while sample runtime errors do not. The
server parses source with Acorn (module syntax, no imports/exports) and CSSTree
without executing it. Parsing does not establish runtime safety. The limit is
256 KiB UTF-8 per language.

Draft recovery is browser-side `sessionStorage`, scoped by installation and account and restored
only after an authenticated source read. It stores code and saved-source baselines, never JWTs,
passwords or nonces. It survives refresh in that tab; it is not cross-device storage. Clearing
browser tab data removes it. Blocked/full storage shows a warning while editing and saving remain
available. There are no new backend endpoints or authorization changes for draft recovery.

## Storage

Default root: `<discovered HAX config directory>/settings/custom-code/`.
HAX discovers the nearest `_config` with `.isHAXcmsConfig`, falling back to
`~/.haxcmsconfig`. Optional `HAXCMS_CUSTOM_CODE_CONFIG_DIRECTORY` selects an existing
absolute configuration directory; `settings/custom-code/` is appended. Workers
serving the same accounts must share this storage. HAXiam deployments with multiple
processes/config roots must explicitly use the same account-storage root if code
needs to follow canonical shared-site ownership between those processes.

Each exact HAX account name has a SHA-256 directory identifier:

```text
settings/custom-code/
  site-owners.json
  accounts/
    <sha256-of-account-name>/
      code.json
      attempts.json
      .reauthentication-key
```

- `code.json` stores that account's current sources and append-only revision history.
  Code and history commit together using a private temporary file and atomic rename,
  protected by an interprocess account lock.
- `attempts.json` stores that account's password-failure/cooldown counters persistently.
- `.reauthentication-key` is a random, server-only 32-byte encryption key, generated
  automatically for the account. An optional `HAXCMS_REAUTHENTICATION_SECRET` can
  supply a dedicated 32-byte secret encoded as exactly 64 hex characters, shared
  across workers. Never reuse the JWT key. Account/installation context still
  separates nonces even when a configured key is shared.
- `site-owners.json` is a private server-side registry for ordinary installations.
  Entries bind a canonical site directory and manifest ID to a verified creator.
  Editable public `site.json` author/owner fields never authorize ownership.

Custom-code directories are 0700; state/key files are 0600. Back up this tree as
private configuration, never as public site assets. Corrupt state fails closed.
Failed writes leave the previous committed code/history intact. History is not
silently pruned: the 64 MiB per-account state limit returns HTTP 507. Resolve
ambiguous network/post-commit failures by reading the saved version before retrying.

## Ownership and existing sites

New HTTP-created sites and clones record the verified creator automatically. A clone
belongs to its creator, even when copied from another account's site. HAXiam resolves
ownership from canonical `users/<account>/<sites-directory>/<site>` directories;
shared symlinks resolve to the source tenant, never the visitor. Existing site-router
path restrictions remain in force: a symlink the router refuses is not made public
by this feature.

Older ordinary sites have no trusted ownership record and receive no account code
until an operator explicitly assigns one. From the actual installation working
directory, using its existing HAX configuration and `HAXCMS_ROOT` when needed:

```sh
node /path/to/haxcms-nodejs/scripts/assign-custom-code-owner.cjs --site SITE --user ACCOUNT
```

This local operator command has no HTTP equivalent. It refuses an existing ownership
record for a different account. Repeat it for each existing site owned by the account.
It rebuilds managed files so exports also contain the owner's code. Imported sites
created through the normal create-site flow get the same creator assignment; sites
copied directly into the filesystem need explicit assignment.

Legacy installation-wide `code.json`, history, cooldown data and keys remain untouched
at the old root. They are no longer read for account saves or site delivery. Legacy
nonces become invalid. No account automatically inherits installation-wide source.
To preserve that source and its full history for one explicitly chosen account, add
`--import-legacy` to one assignment command. It refuses to overwrite an account that
already has `code.json`; the original legacy file remains untouched. Previous
`HAXCMS_GLOBAL_CODE_ADMINS` and `HAXCMS_GLOBAL_CODE_CONFIG_DIRECTORY` settings no longer
authorize/select this feature; use the account configuration described above.

This feature isolates custom-code settings; it does not redesign other HAX site-editing
permissions. Ordinary HAX installations otherwise retain their existing shared site
access model. Account creation and tenant provisioning stay with actual HAX identity
infrastructure.

## Authentication and delivery

Every management call requires a real Bearer JWT and matching `X-HAXCMS-User-Token`.
The server derives account storage from verified identity, never a client-supplied
account field. HAXiam also requires strict account/tenant/path alignment. CLI/dev JWT
bypass flags and Basic authentication cannot authorize custom-code operations.

Password verification uses HAX's existing account handling. AES-256-GCM nonces have
random IVs, authenticated installation/account/user-token/purpose context and a fixed
60-second lifetime. They are reusable and not payload-bound. Saves revalidate identity,
tenant authorization and nonce after acquiring the lock and again before commit.

Live site HTML loads public current source at:

```text
/system/custom-code/accounts/<account-id>/global.js
/system/custom-code/accounts/<account-id>/global.css
```

Deployment base paths are preserved. These URLs expose only source that runs publicly
on the owner's sites, never history, credentials or keys. They are not management
APIs. The retired `/system/custom-code/global.js` and `.css` return HTTP 410.
Existing/new owned live sites update on their next load. Managed rebuilds/downloads
write content-addressed owner snapshots under `assets/haxcms-global-code/`. Already
exported or externally hosted sites need republishing; live saves cannot update remote
static deployments.

## Verification and PHP coordination

```sh
TMPDIR=/private/tmp npm test
TMPDIR=/private/tmp node --test test/api-conformance/custom-code.integration.test.cjs
TMPDIR=/private/tmp PUPPETEER_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node --test test/e2e/custom-code.e2e.test.cjs
npm run precheck
npm run lint
```

The macOS TMPDIR override avoids existing `/var` versus `/private/var` path comparisons.
HTTP tests use real HAX account hashes/logins and real servers, including two accounts,
multiple processes, restarts, tenant isolation and failed writes. Tests cover malformed,
tampered, future, expired and wrong-account nonces, queue-time expiry, invalid/empty
source, inert history/restore, forged scope fields and unauthorized requests.

This work remains NodeJS only. PRAW requires PHP behavior and OpenAPI parity before a
coordinated release. PHP needs equivalent account storage, trusted site ownership,
nonce/cooldown enforcement, validation, atomic history, owner-based delivery and tests.
Coordinate older-site ownership assignment with deployment operators. Mirror the spec
with PHP's sync tooling when its routes exist; do not advertise unimplemented routes.
The shared feature message codes also need PHP/frontend catalog coordination. The
login correction that returns the password-verified account's own request tokens must
be mirrored in PHP too.
