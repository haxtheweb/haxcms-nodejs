const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const lockfile = require("proper-lockfile");
const {
  isUnsafeRelativePath,
  pathWithinBase,
} = require("./pathConfinement.js");

const LANGUAGES = ["javascript", "css"];
const MAX_CODE_BYTES = 256 * 1024;
const MAX_STATE_BYTES = 64 * 1024 * 1024;

function failure(code, message, status = 500) {
  return Object.assign(new Error(message), { code, status });
}

// Configuration is operator-owned, never taken from a request or tenant path.
function configuration(haxcms) {
  const base =
    process.env.HAXCMS_CUSTOM_CODE_CONFIG_DIRECTORY || haxcms.configDirectory;
  if (typeof base !== "string" || !path.isAbsolute(base)) {
    throw failure(
      "CUSTOM_CODE_UNAVAILABLE",
      "Invalid custom-code configuration directory.",
      503,
    );
  }
  return {
    base: path.resolve(base),
    directory: path.join(base, "settings", "custom-code"),
  };
}

function accountId(user) {
  if (typeof user !== "string" || !user || user.length > 1024)
    throw failure(
      "SESSION_INVALID",
      "A verified HAX account is required.",
      401,
    );
  return crypto.createHash("sha256").update(user).digest("hex");
}

async function privateDirectory(haxcms, segments, create) {
  const base = await fs.realpath(configuration(haxcms).base);
  let target = base;
  for (const segment of ["settings", "custom-code", ...segments]) {
    if (
      isUnsafeRelativePath(segment) ||
      segment === "" ||
      segment === "." ||
      segment.includes("/") ||
      segment.includes("\\")
    ) {
      throw failure("CUSTOM_CODE_UNAVAILABLE", "Invalid custom-code storage.");
    }
    target = path.join(target, segment);
    try {
      const stat = await fs.lstat(target);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw failure(
          "CUSTOM_CODE_UNAVAILABLE",
          "Invalid custom-code storage.",
        );
      if (segment !== "settings" && (stat.mode & 0o077) !== 0)
        throw failure(
          "CUSTOM_CODE_UNAVAILABLE",
          "Custom-code storage must have private (0700) permissions.",
        );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (!create) return null;
      await fs.mkdir(target, { mode: 0o700 }).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
      const stat = await fs.lstat(target);
      if (
        stat.isSymbolicLink() ||
        !stat.isDirectory() ||
        (segment !== "settings" && (stat.mode & 0o077) !== 0)
      )
        throw failure(
          "CUSTOM_CODE_UNAVAILABLE",
          "Invalid custom-code storage.",
        );
    }
    if (!pathWithinBase(await fs.realpath(target), base))
      throw failure("CUSTOM_CODE_UNAVAILABLE", "Invalid custom-code storage.");
  }
  return target;
}

async function baseDirectory(haxcms, create = false) {
  return privateDirectory(haxcms, [], create);
}

async function directoryById(haxcms, id, create = false) {
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))
    throw failure(
      "CODE_INPUT_INVALID",
      "Invalid custom-code account identifier.",
      400,
    );
  return privateDirectory(haxcms, ["accounts", id], create);
}

async function directory(haxcms, user, create = false) {
  return directoryById(haxcms, accountId(user), create);
}

async function siteDirectory(haxcms, user, key, create = false) {
  if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key))
    throw failure(
      "CODE_INPUT_INVALID",
      "Invalid custom-code site identifier.",
      400,
    );
  return privateDirectory(
    haxcms,
    ["accounts", accountId(user), "sites", key],
    create,
  );
}

async function readSiteState(haxcms, user, key) {
  return readStateAt(await siteDirectory(haxcms, user, key));
}

async function readJson(filename, fallback) {
  try {
    const handle = await fs.open(
      filename,
      require("node:fs").constants.O_RDONLY |
        require("node:fs").constants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_STATE_BYTES)
        throw failure(
          "CUSTOM_CODE_STORAGE_INVALID",
          "Custom-code storage is unreadable; nothing was overwritten.",
        );
      return JSON.parse(await handle.readFile("utf8"));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw failure(
      "CUSTOM_CODE_STORAGE_INVALID",
      "Custom-code storage is unreadable; nothing was overwritten.",
    );
  }
}

async function atomicJson(filename, value, beforeWrite = async () => {}) {
  const content = JSON.stringify(value, null, 2) + "\n";
  if (Buffer.byteLength(content) > MAX_STATE_BYTES)
    throw failure(
      "CUSTOM_CODE_STORAGE_FULL",
      "Custom-code history has reached its storage limit.",
      507,
    );
  const temporary = filename + "." + crypto.randomUUID() + ".tmp";
  try {
    await beforeWrite();
    const handle = await fs.open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Recheck after serialization and disk I/O too. A rejection here removes
    // the private temporary file and leaves the committed state unchanged.
    await beforeWrite();
    await fs.rename(temporary, filename);
  } finally {
    await fs.unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

async function lockDirectory(root, operation) {
  let compromised = false;
  const release = await lockfile.lock(root, {
    stale: 10000,
    update: 2000,
    retries: { retries: 100, factor: 1, minTimeout: 50, maxTimeout: 50 },
    onCompromised() {
      compromised = true;
    },
  });
  const assertLock = () => {
    if (compromised)
      throw failure(
        "CUSTOM_CODE_BUSY",
        "Custom-code storage lock was lost; retry after checking the saved version.",
        503,
      );
  };
  try {
    return await operation(root, assertLock);
  } finally {
    await release();
  }
}

async function withLock(haxcms, user, operation) {
  return lockDirectory(await directory(haxcms, user, true), operation);
}

function emptyState() {
  return {
    version: 1,
    languages: {
      javascript: { code: "", revisions: [] },
      css: { code: "", revisions: [] },
    },
  };
}

async function readState(haxcms, user, root = null) {
  root = root || (await directory(haxcms, user));
  return readStateAt(root);
}

async function readStateById(haxcms, id) {
  return readStateAt(await directoryById(haxcms, id));
}

async function readStateAt(root) {
  if (!root) return emptyState();
  const state = await readJson(path.join(root, "code.json"), emptyState());
  const valid =
    state &&
    state.version === 1 &&
    state.languages &&
    LANGUAGES.every((language) => {
      const entry = state.languages[language];
      return (
        entry &&
        typeof entry.code === "string" &&
        (entry.override === undefined || typeof entry.override === "boolean") &&
        Array.isArray(entry.revisions) &&
        entry.revisions.every(
          (revision) =>
            revision &&
            typeof revision.id === "string" &&
            /^[a-f0-9-]{36}$/.test(revision.id) &&
            typeof revision.code === "string" &&
            Number.isFinite(Date.parse(revision.createdAt)) &&
            ["save", "preserved", "inherit"].includes(revision.kind) &&
            (revision.override === undefined ||
              typeof revision.override === "boolean"),
        ) &&
        (!entry.revisions.length ||
          entry.revisions[entry.revisions.length - 1].code === entry.code)
      );
    });
  if (!valid)
    throw failure(
      "CUSTOM_CODE_STORAGE_INVALID",
      "Custom-code storage is unreadable; nothing was overwritten.",
    );
  return state;
}

function metadata(revision, currentId) {
  return {
    id: revision.id,
    createdAt: revision.createdAt,
    kind: revision.kind,
    isCurrent: revision.id === currentId,
    ...(revision.override === undefined ? {} : { override: revision.override }),
  };
}

async function save(
  haxcms,
  user,
  language,
  code,
  authorize,
  target = null,
  override = true,
) {
  // Keep the account lock as the common queue for source, site overrides and
  // reauthentication. Site histories live in independent atomic documents.
  return withLock(haxcms, user, async (accountRoot, assertLock) => {
    await authorize();
    const root = target
      ? await siteDirectory(haxcms, user, target, true)
      : accountRoot;
    const state = await readStateAt(root);
    const previous = state.languages[language];
    if (!previous.revisions.length) {
      previous.revisions.push({
        id: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
        kind: "preserved",
        code: previous.code,
        ...(target ? { override: previous.override === true } : {}),
      });
    }
    const revision = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      kind: target && !override ? "inherit" : "save",
      code,
      ...(target ? { override } : {}),
    };
    state.languages[language].code = code;
    if (target) state.languages[language].override = override;
    state.languages[language].revisions.push(revision);
    // The callback revalidates identity, permission and the nonce AFTER queueing
    // and reads. No history/code mutation happens before this check.
    await atomicJson(path.join(root, "code.json"), state, async () => {
      await authorize();
      assertLock();
    });
    return metadata(revision, revision.id);
  });
}

module.exports = {
  LANGUAGES,
  siteDirectory,
  readSiteState,
  MAX_CODE_BYTES,
  failure,
  configuration,
  directory,
  directoryById,
  baseDirectory,
  accountId,
  lockDirectory,
  readStateById,
  readJson,
  atomicJson,
  withLock,
  readState,
  metadata,
  save,
};
