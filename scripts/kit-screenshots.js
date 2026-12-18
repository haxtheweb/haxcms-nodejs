#!/usr/bin/env node
/**
 * Kit screenshots (haxtheweb/issues#3546 C11): each Kit's card and dialog
 * show the Kit as it looks once made, not its theme's demo.
 *
 * Boots the same isolated runtime as the e2e tests, makes a site from every
 * Kit in src/coreConfig/skeletons, opens its home page as a visitor at
 * 1280x1800 (light, reduced motion) and writes a 290x408 JPEG per Kit:
 *
 *   <webcomponents>/elements/haxcms-elements/lib/kit-screenshots/kit-<name>-thumb.jpg
 *
 * Each Kit's meta.useCaseImage (here and in haxcms-php) names that file as
 * @haxtheweb/haxcms-elements/lib/kit-screenshots/kit-<name>-thumb.jpg.
 *
 * Run it against a webcomponents checkout, so new Kits and theme changes
 * show up, and commit the pictures there:
 *
 *   NODE_ENV=development HAXCMS_WEBCOMPONENTS_ROOT=<webcomponents> \
 *     npm run kit:screenshots -- <webcomponents> [kit-name ...]
 *
 * Pictures on cdn.hax.cloud and webcomponents.hax.cloud are read from that
 * checkout; every other outside request is answered empty, so a shot never
 * depends on the network.
 */
const fs = require("fs");
const path = require("path");
const sharp = require("sharp");
const {
  setupE2ERuntime,
  teardownE2ERuntime,
  launchBrowser,
} = require("../test/e2e/helpers/index.cjs");

const SKELETONS = path.join(__dirname, "..", "src", "coreConfig", "skeletons");
const TYPES = {
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".mp3": "audio/mpeg",
};

async function main() {
  const [webcomponents, ...only] = process.argv.slice(2);
  if (!webcomponents || !fs.existsSync(path.join(webcomponents, "elements"))) {
    console.error(
      "usage: kit-screenshots.js <webcomponents checkout> [kit ...]",
    );
    process.exit(1);
  }
  const elements = path.join(webcomponents, "elements");
  const outDir = path.join(
    elements,
    "haxcms-elements",
    "lib",
    "kit-screenshots",
  );
  fs.mkdirSync(outDir, { recursive: true });
  const kits = fs
    .readdirSync(SKELETONS)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(/\.json$/, ""))
    .filter((name) => only.length === 0 || only.includes(name));

  const runtime = await setupE2ERuntime();
  const browser = await launchBrowser();
  try {
    const auth = {
      Authorization: "Bearer " + runtime.jwt,
      "Content-Type": "application/json",
      [runtime.userTokenHeader]: runtime.userToken,
    };
    for (const name of kits) {
      const kit = JSON.parse(
        fs.readFileSync(path.join(SKELETONS, name + ".json"), "utf8"),
      );
      const site = "kit-shot-" + name;
      const made = await fetch(runtime.baseUrl + "/system/api/v1/sites", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          site: {
            name: site,
            title:
              (kit.site && kit.site.title) || kit.meta.useCaseTitle || name,
            description: kit.meta.description || "",
            theme: (kit.site && kit.site.theme) || "clean-one",
          },
          build: kit.build,
          theme: kit.theme || {},
        }),
      });
      if (made.status !== 200) {
        console.error(`${name}: could not make a site (${made.status})`);
        continue;
      }
      // a visitor: no sign-in, so no editor chrome in the picture
      const context = await browser.createBrowserContext();
      const page = await context.newPage();
      await page.setViewport({ width: 1280, height: 1800 });
      await page.emulateMediaFeatures([
        { name: "prefers-color-scheme", value: "light" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ]);
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.origin === new URL(runtime.baseUrl).origin) {
          return request.continue();
        }
        const local =
          url.hostname === "cdn.hax.cloud"
            ? url.pathname.replace(
                /^\/cdn\/build\/es6\/node_modules\/@haxtheweb\//,
                "",
              )
            : url.hostname === "webcomponents.hax.cloud"
              ? url.pathname.replace(/^\/elements\//, "")
              : null;
        const file = local ? path.join(elements, local) : null;
        if (file && file.startsWith(elements) && fs.existsSync(file)) {
          return request.respond({
            status: 200,
            contentType:
              TYPES[path.extname(file)] || "application/octet-stream",
            body: fs.readFileSync(file),
          });
        }
        return request.respond({ status: 204, body: "" });
      });
      await page.goto(`${runtime.baseUrl}/_sites/${site}/`, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });
      await page
        .waitForFunction(() => !globalThis.document.querySelector("#loading"), {
          timeout: 60000,
        })
        .catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 4000));
      const shot = await page.screenshot({ type: "png" });
      const file = path.join(outDir, `kit-${name}-thumb.jpg`);
      await sharp(shot)
        .resize(290, 408, { fit: "fill", kernel: "lanczos3" })
        .jpeg({ quality: 82 })
        .toFile(file);
      console.log(`${name}: ${path.relative(webcomponents, file)}`);
      await context.close();
    }
  } finally {
    await browser.close();
    await teardownE2ERuntime(runtime);
  }
}

main()
  // dev mode (linked assets) keeps a file watcher open after teardown
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
