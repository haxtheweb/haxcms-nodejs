# JavaScript and CSS across an account's sites

System Settings → Advanced → JS/CSS saves one JavaScript source and one CSS source
for the authenticated HAX account. All sites owned by that account use those sources.
Other accounts' sites and histories stay separate. The scope selector can instead
manage one verified-owned site; neither scope is installation-wide.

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

1. Choose **All my sites** and **Continue** in the opening scope dialog. Then type
   CSS such as `p { outline: 3px solid magenta; }`.
   The isolated sample updates before saving. Actual sites remain unchanged. Use a
   visible content element for this check: a loaded theme can cover an outline on `html`.
2. Save and confirm the same HAX account's password. Refresh an owned site: it
   should show the border. Create another site with this account: it should too.
3. Save again within 60 seconds: the nonce is reused without extending its deadline.
   After the original deadline, Save requests the password again. Cancel and check
   that both editor drafts remain. Make unsaved changes in both languages, refresh,
   reopen JS/CSS, and select the same scope again. Both editors should load the last saved server versions, with
   no recovered-draft notice. Unsaved changes must not affect actual sites or history.
   Closing the panel also discards unsaved drafts after the existing leave confirmation.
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

Unsaved drafts stay in memory for the current target. A dirty switch asks for
**Save**, **Discard**, or **Stay**. Failed or canceled saves and newer unsaved
typing keep the current target open. A successful save of one language remains
saved if another language fails. Refreshing or closing the panel clears unsaved
drafts. Opening a workspace removes legacy custom-code draft records from both
browser stores and preserves unrelated settings.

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

## Scope selector and site replacements

System Settings → Advanced → JS/CSS now offers **All my sites** (user-wide) and
**One site** (site-wide). Neither means installation-wide. The selector lists only
sites with verified ownership for the authenticated account. Ordinary HAX's general
shared editing access, a public author field, a supplied ID, or a HAXiam shared alias
alone never grants custom-code management. Delegated-manager grants are not introduced.
Older unassigned sites still need the operator ownership assignment described above.

Replacement is **per language**. A site with a CSS replacement loads its site CSS
instead of account CSS; its JavaScript continues to inherit until it has a JavaScript
replacement. An empty site save is an active replacement that intentionally loads no
code for that language. API saves with `override: false` remove the replacement by
appending an `inherit` revision. It retains all preceding history and does not change account code.
Loading any historical revision remains inert; saving it appends a new revision,
including its replacement/inheritance choice.

The replacement warning confirms that the site will use the replacement code.
Saving it stops future account-wide updates from applying to that language.
**Copy account code** asks before replacing the current site draft with saved
account source. The copied code stays in the draft until you save it.
**Start with an empty draft**
explicitly clears only the selected language in the site editor; it does not save.
Cancel preserves drafts.

### API contract

Existing account endpoints, operation IDs, source/history files and recovery keys are
backward compatible. Account requests accept omitted scope or `scope=user`.

- `GET /system/api/v1/configuration/custom-code/sites` (`@system/getCustomCodeSites`)
  returns authorized site entries with `id`, `name`, `title`, `key` and a
  same-origin visitor `url`.
  On authenticated loopback Node development servers, multisite entries also
  include a `previewUrl` that embeds the saved homepage from the alternate
  loopback origin. Valid CSS edits are sent automatically over a browser message
  channel to that homepage frame and replace its saved stylesheet in memory.
  The draft is applied after page load. The isolated sample preview runs both drafts.
  `operations` contains the three site operation URLs derived from `site-spec.yaml`.
- `GET /x/api/v1/configuration/custom-code` (`@site/getSiteCustomCode`) reads a target.
  Query: `scope=site&siteName=NAME&siteId=ID`. Its data includes the site's own
  `javascript`/`css`, `overrides: { javascript, css }`, saved account sources in
  `account: { javascript, css }`, `scope`, `siteId`, and account cooldown status.
- `PATCH` at the same URL (`@site/saveSiteCustomCode`) takes `{ language, code }`.
  Optional `override: false` restores inheritance and requires `code: ""`.
  Omitted/true enables replacement. Empty replacement code is valid.
- `GET /x/api/v1/configuration/custom-code/history` (`@site/getSiteCustomCodeHistory`)
  takes the same target query, `language`, and optional revision `id`. Site revisions
  additionally expose `override`; kinds are `preserved`, `save`, or `inherit`.
- Password confirmation remains `POST /system/api/v1/session/reauthenticate` with
  the password-only JSON body. Site requests add the target query above; account
  requests omit it or use `scope=user`. All deployment base paths are preserved.

Every management request uses the existing Bearer JWT and
`X-HAXCMS-User-Token`; writes additionally require `X-HAXCMS-Reauthentication`.
No site token replaces the user token. The encrypted password-proof nonce is
unchanged: random IV, dedicated server-only key, authenticated account/installation
context, reusable for its original 60 seconds across authorized targets, never
payload-bound and never renewed by a save or scope change. It proves recent password
confirmation, not site permission. Scope, exact site identity, canonical ownership
and tenant alignment are checked independently on reads/history/reauthentication,
after waiting for the save lock, and immediately before commit. Password cooldown
and password-check limits remain shared across scopes for the account.

### Storage, delivery and lifecycle

Site files live at
`settings/custom-code/accounts/<account-hash>/sites/<site-key>/code.json`.
The site key hashes the canonical site directory together with its manifest ID.
Current sources, per-language replacement flags and append-only history commit
atomically in one private document. The existing account lock serializes account and
site writes across processes. Each document has the existing 64 MiB limit; failure
rejects the save without pruning history. Unreadable state fails closed.

Actual live pages use either the existing account asset URLs or, for replacements,
`/system/custom-code/sites/<name>/<manifest-id>/current.js` and `.css`. Site assets
resolve current canonical ownership, so the visitor's login never selects sources.
Only public current code is delivered; no management history or credentials are public.
Managed exports snapshot the effective per-language sources using content-addressed
assets. Existing external/static deployments need republishing.

- **Clone:** new manifest identity, creator ownership, no copied site replacement or
  private history. It inherits its creator's account code until saved separately.
- **Export/import:** exports include effective public source snapshots, never private
  override history, cooldown files or keys. An imported site gets the normal new-site
  identity/ownership and inherits its creator's account settings; importing does not
  grant access to the source site's private state.
- **Archive/delete:** an inactive/missing site is no longer selectable or managed;
  its old live site asset URL stops resolving. Private history remains retained in
  configuration for operator retention/backups; no automatic destructive cleanup runs.
  Already-exported static files remain independent snapshots.
- **Reassignment:** private records remain under the previous owner's account, are
  inaccessible to the new owner and are not applied to that owner's site. A new
  owner starts with their own account defaults. If an operator later restores the
  same owner, canonical directory and manifest identity, retained overrides resume.

The opening dialog requires a confirmed scope before you can use the editor.
The account-wide editor and preview load behind the dialog. Both dropdowns
in the editor reflect the confirmed editing target.
Pending empty replacements and inheritance choices are part of the current
draft. The sample preview uses inherited account code until that language has
a replacement draft.

### Manual testing with linked assets

1. In `haxcms-nodejs`, run `npm run dev:linked-assets`; open its printed URL and sign
   in with a real HAX account. Use the sibling webcomponents checkout with dependencies
   installed. No root webcomponents build is needed.
2. Open **System Settings → Advanced → JS/CSS**. Verify that the account-wide
   editor and preview load behind the scope popup and that **Continue** starts
   disabled. The background editor stays inactive while the popup is open.
   Test **Cancel** and Escape, then reopen, select **All my sites**, and continue.
   In the **CSS** tab save `body { --scope-account: 1; }`, confirming your real account password. Inspect
   existing owned sites and a newly created site: computed body styles should contain
   `--scope-account: 1`. Unassigned older sites require the operator assignment command.
3. Choose **One site** in the editor. A clean editor opens the site picker directly.
   If there are unsaved changes, choose **Save** or **Discard** in the HAX
   confirmation to reach the picker. Check that no site is preselected, select
   Site A, and continue. Check both confirmed dropdown values, open **Create site
   replacement** to read its warning, then cancel. Use the separate **Copy account code**
   button and confirm the copy. Add `body { --scope-site: 2; }`, then Save and
   confirm **Save site replacement**. Site A has both variables because you copied
   the account rule. Site B continues to have only the account variable.
4. Change account CSS to `body { --scope-account: 3; }`. Site B updates on reload;
   Site A retains its copied value `1`, demonstrating replacement. Save an empty CSS
   replacement for Site A: neither variable should apply there. JavaScript inheritance
   remains independent. To verify historical inheritance restoration, load the original
   history revision marked **Uses account code** and save it. Site A should show `3`.
5. Repeat with JavaScript: account code `globalThis.scopeAccount = 1;` and a site
   replacement `globalThis.scopeSite = 2;`. Reload Site A: only `scopeSite` is defined;
   another owned site still defines `scopeAccount`. The settings dashboard runs neither.
6. Edit both languages and try switching from Site A to Site B and from a site to
   **All my sites**. **Stay** restores the confirmed dropdowns and preserves both
   drafts. **Save** uses the normal replacement and password prompts. Cancel a
   password or replacement prompt and check that the switch stops. Retry and verify
   that both languages save before a successful switch. Try **Discard** and revisit
   the old target to verify it loads saved source. Test the settings close prompt and
   the browser refresh warning with an unsaved draft. After refreshing, select the
   same target and check that it loads saved code and that neither browser store
   contains custom-code drafts. Inspect history, then load a revision to verify that
   it changes only the draft until you save.
7. Sign in as another account in a separate browser profile. Its selector must exclude
   your sites, and direct requests using your site's name/ID must fail. In HAXiam,
   repeat with another tenant and a shared alias. A fresh nonce must not bypass this.
8. Confirm the reusable nonce expires at its original deadline; three wrong passwords
   still cause a server cooldown that survives refresh/restart. Restart Node and check
   both scopes and history. Clone Site A and confirm its new site inherits account code.
   Export Site A and inspect the exported page's effective sources. Restore your test
   sources afterward; exported copies require republishing to update.

PHP parity remains a separate coordinated task: mirror both OpenAPI contracts only
when equivalent PHP routes exist; implement verified-owner site discovery, exact
scope/tenant checks at every authorization checkpoint, separate atomic override/history
storage, reusable account password proofs, lifecycle rules, effective delivery/exports,
and the same HTTP/browser coverage. No PHP implementation is included here.
