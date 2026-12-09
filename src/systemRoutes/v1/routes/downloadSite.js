const { HAXCMS } = require("../../../lib/HAXCMS.js");
const fs = require("fs-extra");
const path = require("path");
const crypto = require("crypto");
// archiver loads on first use, not at startup
// Security: published download archives get an unguessable name
// (<site>-<32 hex>.zip) so a third party who knows a site name cannot fetch
// its full export (pages, files, site.json) from the static _published/
// mount. The sweeper in lib/uploadSecurity.js removes them after
// PUBLISHED_ARCHIVE_MAX_AGE_MS.
function buildPublishedArchiveName(siteName = "") {
  return `${siteName}-${crypto.randomBytes(16).toString("hex")}.zip`;
}
function createArchiver(format, options = {}) {
  const archiverModule = require("archiver");
  const normalizedFormat = String(format || "")
    .trim()
    .toLowerCase();
  if (typeof archiverModule === "function") {
    return archiverModule(format, options);
  }
  if (archiverModule && typeof archiverModule.default === "function") {
    return archiverModule.default(format, options);
  }
  if (archiverModule && typeof archiverModule.create === "function") {
    return archiverModule.create(format, options);
  }
  if (
    archiverModule &&
    typeof archiverModule === "object" &&
    normalizedFormat === "zip" &&
    typeof archiverModule.ZipArchive === "function"
  ) {
    return new archiverModule.ZipArchive(options);
  }
  if (
    archiverModule &&
    typeof archiverModule === "object" &&
    normalizedFormat === "tar" &&
    typeof archiverModule.TarArchive === "function"
  ) {
    return new archiverModule.TarArchive(options);
  }
  if (
    archiverModule &&
    typeof archiverModule === "object" &&
    normalizedFormat === "json" &&
    typeof archiverModule.JsonArchive === "function"
  ) {
    return new archiverModule.JsonArchive(options);
  }
  throw new Error("archiver module does not expose a compatible factory");
}
/**
 * @OA\Post(
 *    path="/downloadSite",
 *    tags={"cms","authenticated","site","meta"},
 *    @OA\Parameter(
 *         name="jwt",
 *         description="JSON Web token, obtain by using  /login",
 *         in="query",
 *         required=true,
 *         @OA\Schema(type="string")
 *    ),
 *    @OA\RequestBody(
 *        @OA\MediaType(
 *             mediaType="application/json",
 *             @OA\Schema(
 *                 @OA\Property(
 *                     property="site",
 *                     type="object"
 *                 ),
 *                 required={"site"},
 *                 example={
 *                    "site": {
 *                      "name": "mynewsite"
 *                    },
 *                 }
 *             )
 *         )
 *    ),
 *    @OA\Response(
 *        response="200",
 *        description="Download the site folder as a zip file"
 *   )
 * )
 */
async function downloadSite(req, res) {
  // load site
  let site = await HAXCMS.loadSite(req.body["site"]["name"]);
  // DRAFT plugin platform: site.before.export / site.after.export (spec/06), format zip
  const pluginSystem = require("../../../lib/plugins/pluginSystem.js");
  const pluginOpts = {
    user: pluginSystem.userRecord(HAXCMS.getActiveUserName()),
    extra: { format: "zip" },
  };
  const pre = await pluginSystem.event(
    site,
    "site.before.export",
    pluginSystem.siteSummary(site),
    pluginOpts,
  );
  if (pre.veto) {
    const status = pre.veto.status || 409;
    return res.status(status).json({
      status: status,
      data: { message: pre.veto.message, plugin: pre.veto.plugin },
    });
  }
  // haxtheweb/issues#3460: a client that asks for a job ({ "job": true })
  // gets the job at once and polls GET /jobs/{jobId}; the zip is built by the
  // site-download job kind (lib/jobKinds.js). Without it the answer is the
  // zip link, as before, for the CLI, MCP and older front ends.
  if (req.body && req.body.job === true) {
    const jobsModule = require("../../../lib/jobs.js");
    require("../../../lib/jobKinds.js");
    const job = await jobsModule.startJob(
      HAXCMS,
      "site-download",
      { siteName: site.name },
      jobsModule.ownerOf(req),
    );
    return res.send({ status: 200, data: { job } });
  }
  const archive = await buildSiteArchive(site);
  await pluginSystem.event(
    site,
    "site.after.export",
    pluginSystem.siteSummary(site),
    pluginOpts,
  );
  res.send({
    status: 200,
    data: { link: archive.link, name: archive.name },
  });
}

/**
 * Zip a loaded site into the published directory.
 * @returns {Promise<{ link, name, file }>} the URL the client follows, the
 *   name the browser saves it as (<site>.zip) and the archive's file name
 */
async function buildSiteArchive(site) {
  // create archived directory in this tree if it doesn't exist already
  if (!fs.existsSync(HAXCMS.HAXCMS_ROOT + HAXCMS.publishedDirectory)) {
    fs.mkdirSync(HAXCMS.HAXCMS_ROOT + HAXCMS.publishedDirectory);
  }
  let dir = HAXCMS.HAXCMS_ROOT + HAXCMS.sitesDirectory + "/" + site.name;
  // Security: random, single-use archive file name (see
  // buildPublishedArchiveName); the download name the browser sees stays
  // <site>.zip so the UI is unchanged.
  const archiveFileName = buildPublishedArchiveName(site.name);
  let zip_file =
    HAXCMS.HAXCMS_ROOT + HAXCMS.publishedDirectory + "/" + archiveFileName;
  let rootPath = await fs.realpath(dir);
  await zipDirectory(rootPath, zip_file);
  return {
    link: HAXCMS.basePath + HAXCMS.publishedDirectory + "/" + archiveFileName,
    name: site.name + ".zip",
    file: archiveFileName,
  };
}

/**
 * Relative paths (forward slashes) of every symlink under sourceDir. Links
 * are never followed, and node_modules / .git are not walked since the
 * archive ignores them anyway.
 * @param {String} sourceDir: folder to scan
 * @param {String} relDir: sub folder being scanned, relative to sourceDir
 * @returns {Promise<String[]>}
 */
async function findSymlinks(sourceDir, relDir = "") {
  const found = [];
  let entries = [];
  try {
    entries = await fs.readdir(path.join(sourceDir, relDir), {
      withFileTypes: true,
    });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const relPath = relDir ? relDir + "/" + entry.name : entry.name;
    if (entry.isSymbolicLink()) {
      found.push(relPath);
    } else if (
      entry.isDirectory() &&
      entry.name !== "node_modules" &&
      entry.name !== ".git"
    ) {
      found.push(...(await findSymlinks(sourceDir, relPath)));
    }
  }
  return found;
}

// a name with glob characters in it still has to match literally in `ignore`
function escapeGlob(value) {
  return value.replace(/[\\*?[\]{}()!+@|]/g, "\\$&");
}

/**
 * Zip a site folder. Symlinks are left out: a scaffolded site links build,
 * dist and wc-registry.json (and, on older sites, the retired babel shims) to
 * the multi-site root, and those targets don't exist once the zip is unpacked anywhere else (a dangling link
 * that some unzip tools warn about). They are multi-site plumbing rather than
 * site content, so nothing is lost by leaving them out.
 * @param {String} sourceDir: /some/folder/to/compress
 * @param {String} outPath: /path/to/created.zip
 * @returns {Promise}
 */
async function zipDirectory(sourceDir, outPath) {
  const symlinks = await findSymlinks(sourceDir);
  const archive = createArchiver("zip", { zlib: { level: 9 } });
  const stream = fs.createWriteStream(outPath);

  return new Promise((resolve, reject) => {
    archive
      .glob("**/*", {
        cwd: sourceDir,
        // the site's dotfiles (.htaccess, .nojekyll, .github/workflows/...)
        // are part of a deployable site; haxcms-php's export has them too
        dot: true,
        ignore: [
          "node_modules/**",
          "node_modules",
          ".git/**",
          ".git",
          ...symlinks.map(escapeGlob),
        ],
      })
      .on("error", (err) => reject(err))
      .pipe(stream);

    stream.on("close", () => resolve());
    archive.finalize();
  });
}
module.exports = downloadSite;
module.exports.buildPublishedArchiveName = buildPublishedArchiveName;
module.exports.zipDirectory = zipDirectory;
module.exports.buildSiteArchive = buildSiteArchive;
