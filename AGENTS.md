# AGENTS.md

This file provides comprehensive instructions for AI coding agents working within the HAX ecosystem. HAX (Headless Authoring eXperience) is a comprehensive web development ecosystem that enables rapid creation of accessible, performant web components and static sites. Follow these guidelines to set up, develop, test, and contribute effectively to HAX projects.

## Ecosystem context (maintained in PRAW)

Shared HAX ecosystem guidance (repo map, pillars, rules, scoped rules, skills) lives in one place,
https://github.com/haxtheweb/praw, and is read from there instead of being copied into each repo:

- Always-on rules and ecosystem index: <https://github.com/haxtheweb/praw/blob/main/WARP.md>
- Rule registry, by Rule ID: <https://github.com/haxtheweb/praw/blob/main/RULES.md>
- Scoped rules: [webcomponents](https://github.com/haxtheweb/praw/blob/main/webcomponents/WARP.md), [HAXcms backends](https://github.com/haxtheweb/praw/blob/main/haxcms/WARP.md), [DDD design system](https://github.com/haxtheweb/praw/blob/main/design-system/WARP.md)
- What HAX is, pillars, and the repo map: <https://github.com/haxtheweb/praw/blob/main/what-is-hax.md>
- Workflow skills: <https://github.com/haxtheweb/praw/tree/main/skills>; interface skills: <https://github.com/haxtheweb/create/tree/main/src/skills>
- Machine-readable index: <https://raw.githubusercontent.com/haxtheweb/praw/main/llms.txt>
- Decision records (each decision, why, and the options rejected): <https://github.com/haxtheweb/praw/blob/main/KNOWLEDGE.md>. This backend implements the [HAXcms records](https://github.com/haxtheweb/praw/blob/main/KNOWLEDGE.md#haxcms) (page locks, the canonical slug rule, the trash folder, what the page body may hold, the site menu depth cap) the same as haxcms-php, and the [evergreen support policy](https://github.com/haxtheweb/praw/blob/main/KNOWLEDGE.md#strategic-direction--adoption); read them before changing that behavior
- Work queue: <https://github.com/haxtheweb/issues> (`gh issue list --repo haxtheweb/issues`)
- Prototyping HAXcms itself (whole sites, top bar, edit mode, admin, multipage flows): build on the real system with the [`haxcms-prototype`](https://github.com/haxtheweb/praw/tree/main/skills/haxcms-prototype) skill, using this repo's generated UI inventory (`npm run ui:inventory`) as ground truth instead of describing the UI from memory
- CLI options: `hax help`, `hax <command> --help`, or `man hax`

## Development Environment Setup

### Issue Management

Before starting any work, check the unified issue queue:

- All HAX ecosystem issues are tracked at `haxtheweb/issues`
- Use GitHub CLI to check issues: `gh issue list`
- Reference existing issues when making contributions

## Setup Commands

- **Install HAX CLI globally**:
  ```bash
  npm install @haxtheweb/create --global
  ```
- **Install project dependencies** (run from the project root):
  ```bash
  npm install
  ```
- **Start interactive CLI** (for web components or HAXsites):
  ```bash
  hax start
  ```
  - Launches an interactive CLI with ASCII art (via Clack).
- **Start development server** (for HAXsites):
  ```bash
  hax serve
  ```
  - Launches the site in development mode at `http://localhost`.
- **Create a new web component**:
  ```bash
  hax webcomponent my-element --y
  ```
  - Creates a LitElement-based web component with DDD design system and i18n support.
  - In a monorepo, places the component in the correct location and inherits settings.
- **Create a new HAXsite**:
  ```bash
  hax site mysite --y
  ```
  - Generates a HAXcms-based static site with templated files.
- **Update HAX CLI**:
  ```bash
  hax update
  ```
- **Alternative usage** (one-time execution without global install):
  ```bash
  npx @haxtheweb/create
  ```
  or
  ```bash
  npm init @haxtheweb
  ```
- **Windows-specific setup**:
  - If issues occur, set a custom npm cache path:
    ```bash
    npm config set cache C:\tmp\nodejs\npm-cache --global
    ```
  - For PowerShell, check execution policy to allow scripts:
    ```bash
    Get-ExecutionPolicy
    ```
    Adjust if needed using `Set-ExecutionPolicy` (see [Microsoft documentation](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.security/set-executionpolicy?view=powershell-7.4)).

## Build System & Testing

- **Build**: `npm run build` compiles `src/` to `dist/` with Babel (see `package.json`).
- **Pre-submission check**: `npm run precheck` (Prettier and ESLint on the files you changed).

### Testing Instructions

This repository has four test tiers. Run the one(s) relevant to the area you changed.

- **E2E UI workflow tests** (drive the real app-hax dashboard + site editor through a headless browser; validates login, create/archive/export site, edit & save content, and page management):

  ```bash
  npm run test:e2e
  ```

  - Requires Chrome/Chromium on the host (auto-detected at `/usr/bin/google-chrome`; override with `PUPPETEER_EXECUTABLE_PATH` for CI).
  - Each test boots an isolated haxcms-nodejs server in a temp dir on an ephemeral port with JWT auth enabled, then drives the UI via puppeteer-core + system Chrome.
  - Visual diffs WARN but do not fail; review `[visual] potential visual regression` notices. Regenerate baselines after intentional UI changes: `npm run test:e2e:update`.
  - Full details, prerequisites, and debugging instructions: `test/e2e/README.md`.

- **Screen reader tasks** (Orca on Ubuntu signs in, opens a site, adds a page and adds an image by keyboard, and reports what was spoken; report only):

  ```bash
  npm run test:screen-reader
  ```

  - Linux only, needs a few packages. Run it after changing focus, labels or live regions. Details: `test/screen-reader/README.md`.

- **API conformance tests** (validate the v1 system + site API routes against the OpenAPI specs):

  ```bash
  npm run test:api-conformance
  ```

- **Generic tests** (if any are added outside the two suites above):

  ```bash
  npm test
  ```

- **Monorepo testing** (for the `webcomponents` repo, not this one):
  ```bash
  npm run test --filter <component_name>
  ```
  - Tests specific component in monorepo
  - Use Lerna for more complex filtering

## Pull Request Instructions

- **PR Title Format**: `[<project_name>] <Descriptive Title>`
  - Example: `[my-element] Add dynamic property binding`
- **Pre-commit checks**:
  - Run `npm run precheck` before every push or PR. It runs this repo's ESLint and Prettier checks on the files you changed. Fix everything it reports and re-run until it passes (`npm run precheck:fix` auto-fixes formatting and fixable lint). A Claude Code hook in `.claude/` blocks `git push` and `gh pr create` until it passes.
  - Run `npm run test:e2e` before and after changes that touch the app-hax dashboard, the site editor, or system/site API routes. If UI rendering changed intentionally, regenerate baselines with `npm run test:e2e:update`.
  - Run `npm run test:api-conformance` if you changed system (`/system/api/v1/*`) or site (`/x/api/v1/*`) API routes.
  - Run `npm test` to ensure any generic tests pass.
  - Run `npm run lint` to verify code style. CI fails on any ESLint error (warnings do not fail it).
  - Run `hax audit` for web components to confirm DDD compliance.
- **Commit Guidelines**:
  - Use clear, descriptive commit messages (e.g., "Add i18n support to my-element").
  - Include relevant changes to tests or documentation.
- **HAXsite PRs**:
  - Test locally with `hax serve` to verify page rendering.
  - Ensure new pages or content updates align with `site.json` and JSON Outline Schema.

## Security Considerations

- **Security Audits**: For recurring security audits of this repo, start with `SECURITY-AUDIT.md` — it defines the read order, scope, commands, regression guards, and reporting convention
- **Dependencies**: Keep dependencies updated before running `npm install`
- **Sensitive Data**: Avoid committing API keys or sensitive data to `package.json`, `site.json`, or public files
- **Site Imports**: Validate source URLs when using `--import-site` to prevent malicious content
- **File Permissions**: Ensure scripts have correct execution permissions (`chmod +x script.sh`)
- **Component Security**: Sanitize user inputs in custom components
- **Schema Validation**: Validate against JSON schemas before processing content
- **Library Security**: Only import from trusted, well-maintained JavaScript distributions

## Troubleshooting Common Issues

### Build Failures

- **Missing custom-elements.json**: Run `yarn run build` from component root
- **DDD Audit Failures**: Check `.dddignore` and fix CSS token usage
- **Lerna Issues**: Run `lerna clean && lerna bootstrap`

### Development Environment

- **CLI Not Found**: Ensure `@haxtheweb/create` is globally installed
- **Permission Errors**: Check file permissions and ownership

### Component Issues

- **Theme Not Loading**: Verify HAXCMSLitElement inheritance and build process
- **DDD Tokens Missing**: Import DDD properly and use CSS custom properties
- **HAX Integration**: Ensure `haxProperties` are defined correctly
- **Library Import Errors**: Verify you're importing JavaScript distributions, not TypeScript sources

### Performance Issues

- **Slow Loading**: Check for unnecessary dependencies or large imports
- **Bundle Size**: HAX's unbundled approach should keep individual files small
- **Memory Usage**: Monitor component lifecycle and cleanup

---

_This AGENTS.md file is maintained across all HAX ecosystem repositories to ensure consistent development experience regardless of entry point._

## Community & Support

- **HAX Community**: Run `hax party` for involvement opportunities
- **Discord**: https://discord.gg/aCGxmRHEJP
- **Issue Reporting**: Use `haxtheweb/issues` or GitHub interface
- **Merlin Integration**: Use "Issue" command in HAX spaces for automated reporting
- **Documentation**: Run `man hax` (Linux/macOS) for comprehensive CLI docs
- **Educational Resources**: Complete documentation at https://haxtheweb.org/
