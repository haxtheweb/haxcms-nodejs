const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const store = require("./customCodeStore.js");
const { pathWithinBase } = require("./pathConfinement.js");

async function siteIdentity(haxcms, site) {
  if (!site || !site.siteDirectory || !site.manifest || !site.manifest.id)
    return null;
  let directory;
  const sitesRoots = [];
  try {
    directory = await fs.realpath(site.siteDirectory);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  // HAX currently uses both joined roots and legacy string-concatenated
  // roots. Recognize only those server-configured locations, never a path
  // supplied through metadata or a request.
  for (const candidate of new Set([
    path.join(haxcms.HAXCMS_ROOT, haxcms.sitesDirectory),
    haxcms.HAXCMS_ROOT + haxcms.sitesDirectory,
  ])) {
    try {
      sitesRoots.push(await fs.realpath(candidate));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  // Shared IAM symlinks are resolved to the owning tenant, never the viewer.
  const tenantRoot = path
    .resolve(haxcms.HAXCMS_ROOT)
    .match(/^(.*[/\\]users)[/\\][^/\\]+$/);
  if (haxcms.isIAMEnabled() && tenantRoot) {
    const users = await fs.realpath(tenantRoot[1]);
    const relative = path.relative(users, directory).split(path.sep);
    const siteSegments = String(haxcms.sitesDirectory)
      .split(/[\\/]/)
      .filter(Boolean);
    if (
      pathWithinBase(directory, users) &&
      relative.length === siteSegments.length + 2 &&
      siteSegments.every((segment, index) => relative[index + 1] === segment)
    ) {
      return { directory, id: site.manifest.id, tenant: relative[0] };
    }
    return null;
  }
  // A single-site installation has its site.json directly at HAXCMS_ROOT.
  // It still needs the same explicit, private ownership record.
  const instanceRoot = await fs.realpath(haxcms.HAXCMS_ROOT);
  if (directory === instanceRoot) {
    try {
      const manifest = await fs.realpath(path.join(instanceRoot, "site.json"));
      if (
        path.dirname(manifest) === instanceRoot &&
        (await fs.stat(manifest)).isFile()
      )
        return { directory, id: site.manifest.id, tenant: null };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (
    !sitesRoots.some(
      (sites) =>
        pathWithinBase(directory, sites) && path.dirname(directory) === sites,
    )
  )
    return null;
  return { directory, id: site.manifest.id, tenant: null };
}

function siteKey(identity) {
  return crypto.createHash("sha256").update(identity.directory).digest("hex");
}

async function readOwners(root) {
  const owners = await store.readJson(path.join(root, "site-owners.json"), {});
  if (
    !owners ||
    typeof owners !== "object" ||
    Array.isArray(owners) ||
    Object.entries(owners).some(
      ([key, entry]) =>
        !/^[a-f0-9]{64}$/.test(key) ||
        !entry ||
        typeof entry.user !== "string" ||
        !entry.user ||
        typeof entry.id !== "string" ||
        typeof entry.directory !== "string",
    )
  )
    throw store.failure(
      "CUSTOM_CODE_STORAGE_INVALID",
      "Site ownership storage is unreadable.",
    );
  return owners;
}

async function siteOwner(haxcms, site) {
  const identity = await siteIdentity(haxcms, site);
  if (!identity) return null;
  if (identity.tenant) return identity.tenant;
  const root = await store.baseDirectory(haxcms);
  if (!root) return null;
  const entry = (await readOwners(root))[siteKey(identity)];
  return entry &&
    entry.id === identity.id &&
    entry.directory === identity.directory
    ? entry.user
    : null;
}

// Only server-verified creation or an explicit operator migration calls this.
// Public site.json author/owner fields never select an account's code.
async function assignSiteOwner(haxcms, site, user) {
  store.accountId(user);
  if (!haxcms.validateUser(user))
    throw store.failure(
      "PERMISSION_DENIED",
      "Choose an existing HAX account.",
      403,
    );
  const identity = await siteIdentity(haxcms, site);
  if (!identity || (identity.tenant && identity.tenant !== user))
    throw store.failure(
      "PERMISSION_DENIED",
      "Site is outside the account's ownership boundary.",
      403,
    );
  if (identity.tenant) return;
  const root = await store.baseDirectory(haxcms, true);
  await store.lockDirectory(root, async (_root, assertLock) => {
    const owners = await readOwners(root);
    const key = siteKey(identity);
    const previous = owners[key];
    if (previous && previous.id === identity.id && previous.user !== user)
      throw store.failure(
        "PERMISSION_DENIED",
        "Site already belongs to another account.",
        403,
      );
    owners[key] = { directory: identity.directory, id: identity.id, user };
    await store.atomicJson(
      path.join(root, "site-owners.json"),
      owners,
      assertLock,
    );
  });
}

async function recordCreatedSite(haxcms, site, req) {
  const user =
    haxcms.getRequestAuthenticatedUserName(req) ||
    (haxcms.isCLI() ? haxcms.getActiveUserName() : "");
  if (!user) return false;
  await assignSiteOwner(haxcms, site, user);
  return true;
}

// Storage identity includes both the canonical location and manifest identity.
// A clone or a recreated directory cannot inherit another site's overrides.
async function customCodeSiteKey(haxcms, site) {
  const identity = await siteIdentity(haxcms, site);
  return identity
    ? crypto
        .createHash("sha256")
        .update(JSON.stringify([identity.directory, identity.id]))
        .digest("hex")
    : null;
}

module.exports = {
  siteOwner,
  assignSiteOwner,
  recordCreatedSite,
  customCodeSiteKey,
};
