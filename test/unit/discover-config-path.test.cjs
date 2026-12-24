'use strict'

// discoverConfigPath() on a machine with no HAXcms config yet. It used to copy
// `systemsetup/user-files-htaccess`, but the boilerplate ships the file as
// `.user-files-htaccess`. The ENOENT dropped into the fallback branch, which
// pointed the config (and the seeded admin credentials) at the installed
// package's own boilerplate folder, so they were lost on every update.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const test = require('node:test')
const assert = require('node:assert/strict')

const DISCOVER = path.resolve(__dirname, '..', '..', 'src', 'lib', 'discoverConfigPath.js')
const BOILERPLATE_SITE = path.resolve(__dirname, '..', '..', 'src', 'boilerplate', 'site')

function discoverIn(home) {
  const res = spawnSync(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(DISCOVER)}).discoverConfigPath)`], {
    cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home, VERCEL_ENV: '' },
    encoding: 'utf8',
    timeout: 15000,
  })
  assert.equal(res.status, 0, res.stderr)
  return res.stdout
}

test('a fresh home directory gets a complete ~/.haxcmsconfig', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'haxcms-discover-'))
  try {
    const found = discoverIn(home)
    const expected = path.join(home, '.haxcmsconfig')
    assert.equal(found, expected, 'config must live in the home directory, not inside the package')
    for (const file of ['.isHAXcmsConfig', 'config.json', 'userData.json', 'config.php', '.htaccess', 'user/files/.htaccess']) {
      assert.ok(fs.existsSync(path.join(expected, file)), `${file} created`)
    }
    // a second run finds the same folder
    assert.equal(discoverIn(home), expected)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('the site boilerplate no longer ships an empty file named "false"', () => {
  assert.equal(fs.existsSync(path.join(BOILERPLATE_SITE, 'false')), false)
})

// Security (SEC-DEPLOY): the Docker image declares an (empty, node-owned)
// VOLUME at ~/.haxcmsconfig; an empty pre-created directory must be
// initialised in place rather than falling back to the package boilerplate.
test('an empty pre-created ~/.haxcmsconfig (Docker volume) is initialised in place', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'haxcms-discover-vol-'))
  try {
    const expected = path.join(home, '.haxcmsconfig')
    fs.mkdirSync(expected)
    assert.equal(discoverIn(home), expected)
    for (const file of ['.isHAXcmsConfig', 'config.json', 'userData.json', 'user/files/.htaccess']) {
      assert.ok(fs.existsSync(path.join(expected, file)), `${file} created`)
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

// With no _config anywhere up the tree and a home directory that does not
// exist, loading fails with a message that says what to fix, instead of a
// TypeError from path.join(null, ...).
test('a missing home directory fails with a clear message', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'haxcms-discover-nohome-'))
  const home = path.join(cwd, 'does-not-exist')
  try {
    const res = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(DISCOVER)})`], {
      cwd,
      env: { ...process.env, HOME: home, USERPROFILE: home, VERCEL_ENV: '' },
      encoding: 'utf8',
      timeout: 15000,
    })
    assert.notEqual(res.status, 0)
    assert.match(res.stderr, /could not find or create a config directory/)
    assert.match(res.stderr, /does not exist/)
    assert.doesNotMatch(res.stderr, /TypeError/)
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

function discoverFrom(cwd, home) {
  const res = spawnSync(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(DISCOVER)}).discoverConfigPath)`], {
    cwd,
    env: { ...process.env, HOME: home, USERPROFILE: home, VERCEL_ENV: '' },
    encoding: 'utf8',
    timeout: 15000,
  })
  assert.equal(res.status, 0, res.stderr)
  return res.stdout
}

// Security (haxtheweb/issues#3447): a site's own _config is public (committed,
// cloned, published). Even when it carries .isHAXcmsConfig, as a cloned or
// imported site can, it is never adopted as the HAXcms-level config, so the
// seeded admin credentials and the private scopes never land in the site.
test("a standalone site's own _config is never the system config, marker or not", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haxcms-discover-site-'))
  try {
    const home = path.join(root, 'home')
    const site = path.join(root, 'mysite')
    fs.mkdirSync(home)
    fs.mkdirSync(path.join(site, '_config'), { recursive: true })
    fs.writeFileSync(path.join(site, 'site.json'), '{}')
    fs.writeFileSync(path.join(site, '_config', '.isHAXcmsConfig'), '')
    assert.equal(discoverFrom(site, home), path.join(home, '.haxcmsconfig'))
    assert.deepEqual(fs.readdirSync(path.join(site, '_config')), ['.isHAXcmsConfig'], 'nothing written into the site')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('from inside a multi-site site folder, the HAXcms root _config is still found', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haxcms-discover-multi-'))
  try {
    const home = path.join(root, 'home')
    const site = path.join(root, '_sites', 'mysite')
    fs.mkdirSync(home)
    fs.mkdirSync(path.join(root, '_config'))
    fs.writeFileSync(path.join(root, '_config', '.isHAXcmsConfig'), '')
    fs.mkdirSync(path.join(site, '_config'), { recursive: true })
    fs.writeFileSync(path.join(site, 'site.json'), '{}')
    fs.writeFileSync(path.join(site, '_config', '.isHAXcmsConfig'), '')
    assert.equal(discoverFrom(site, home), path.join(root, '_config'))
    assert.equal(fs.existsSync(path.join(home, '.haxcmsconfig')), false, 'home is not touched when the root config is found')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// haxtheweb/issues#3535: a fresh CLI run (a static host's build, where the
// home config never exists yet) is a single-site deployment, so the site's
// own plugin list (_config/plugins/enabled.json) is read. The config.json
// discoverConfigPath copies in that run is the server-setup boilerplate and
// must not turn it into self-hosted-multi-site. A config.json someone edited
// keeps its profile, and a server keeps the setup profile.
const HAXCMS_LIB = path.resolve(__dirname, '..', '..', 'src', 'lib', 'HAXCMS.js')

function profileIn(home, cli, cwd = home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, VERCEL_ENV: '' }
  if (cli) {
    env.haxcms_middleware = 'node-cli'
  } else {
    delete env.haxcms_middleware
  }
  const res = spawnSync(
    process.execPath,
    [
      '-e',
      `const d=require(${JSON.stringify(DISCOVER)});const {HAXCMS}=require(${JSON.stringify(HAXCMS_LIB)});process.stdout.write(JSON.stringify({fresh:d.createdOnTheFly,profile:HAXCMS.config.deploymentProfile}));process.exit(0)`,
    ],
    { cwd, env, encoding: 'utf8', timeout: 60000 },
  )
  assert.equal(res.status, 0, res.stderr)
  return JSON.parse(res.stdout.slice(res.stdout.lastIndexOf('{')))
}

// haxtheweb/issues#3568: the file an earlier run wrote is still nobody's setup
test('every CLI run on the starter config is single-site, not only the first', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'haxcms-discover-cli-'))
  try {
    const file = path.join(home, '.haxcmsconfig', 'config.json')
    assert.deepEqual(profileIn(home, true), { fresh: true, profile: 'single-site' })
    const written = fs.readFileSync(file, 'utf8')
    assert.deepEqual(profileIn(home, true), { fresh: false, profile: 'single-site' })
    assert.equal(fs.readFileSync(file, 'utf8'), written, 'the file is left as it was')
    // a server on the same config keeps the setup profile
    assert.deepEqual(profileIn(home, false), { fresh: false, profile: 'self-hosted-multi-site' })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('a config.json someone edited keeps its profile', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'haxcms-discover-own-'))
  try {
    profileIn(home, true)
    const file = path.join(home, '.haxcmsconfig', 'config.json')
    const config = JSON.parse(fs.readFileSync(file, 'utf8'))
    config.mcp.enabled = true
    fs.writeFileSync(file, JSON.stringify(config))
    assert.equal(profileIn(home, true).profile, 'self-hosted-multi-site')
    config.deploymentProfile = 'haxiam-managed'
    fs.writeFileSync(file, JSON.stringify(config))
    assert.equal(profileIn(home, true).profile, 'haxiam-managed')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('the CLI inside a multi-site install keeps the setup profile', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haxcms-discover-ms-'))
  try {
    const home = path.join(root, 'home')
    const install = path.join(root, 'install')
    const site = path.join(install, '_sites', 'mysite')
    const standalone = path.join(root, 'mysite')
    for (const dir of [home, site, standalone]) {
      fs.mkdirSync(dir, { recursive: true })
    }
    for (const dir of [site, standalone]) {
      fs.writeFileSync(path.join(dir, 'site.json'), '{}')
    }
    profileIn(home, true)
    // the server's config is the home folder's: its root and its sites
    assert.equal(profileIn(home, true, install).profile, 'self-hosted-multi-site')
    assert.equal(profileIn(home, true, site).profile, 'self-hosted-multi-site')
    // a site in a folder of its own
    assert.equal(profileIn(home, true, standalone).profile, 'single-site')
    // an install with its own _config, even an unedited starter one
    fs.renameSync(path.join(home, '.haxcmsconfig'), path.join(root, '_config'))
    assert.equal(profileIn(home, true, standalone).profile, 'self-hosted-multi-site')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('the shipped starter config is one of the known ones', () => {
  const { STARTER_CONFIG_DIGESTS, configDigest } = require('../../src/lib/starterConfig.js')
  const digest = configDigest(
    fs.readFileSync(path.resolve(__dirname, '../../src/boilerplate/systemsetup/config.json'), 'utf8'),
  )
  assert.ok(
    STARTER_CONFIG_DIGESTS.includes(digest),
    `boilerplate/systemsetup/config.json changed: add "${digest}" to the end of STARTER_CONFIG_DIGESTS in src/lib/starterConfig.js`,
  )
  assert.equal(configDigest('{ not json'), '')
})

test('a fresh server run keeps the server-setup profile', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'haxcms-discover-srv-'))
  try {
    assert.deepEqual(profileIn(home, false), { fresh: true, profile: 'self-hosted-multi-site' })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
