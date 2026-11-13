const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const store = require("./customCodeStore.js");
const { siteOwner } = require("./customCodeOwnership.js");
const { pathWithinBase } = require("./pathConfinement.js");

const START = "<!-- haxcms:global-code:start -->";
const END = "<!-- haxcms:global-code:end -->";

async function markup(haxcms, site, snapshotDirectory = null) {
  const user = await siteOwner(haxcms, site);
  if (!user) return "";
  const state = await store.readState(haxcms, user);
  const tags = [];
  for (const language of store.LANGUAGES) {
    const code = state.languages[language].code;
    if (!code) continue;
    const extension = language === "javascript" ? "js" : "css";
    let url = `${haxcms.basePath}system/custom-code/accounts/${store.accountId(user)}/global.${extension}`;
    if (snapshotDirectory) {
      const root = await fs.realpath(snapshotDirectory);
      const assetRoot = path.join(root, "assets", "haxcms-global-code");
      let parent = root;
      for (const segment of ["assets", "haxcms-global-code"]) {
        parent = path.join(parent, segment);
        try {
          const stat = await fs.lstat(parent);
          if (!stat.isDirectory() || stat.isSymbolicLink())
            throw new Error("Invalid global-code snapshot directory");
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          await fs.mkdir(parent);
        }
      }
      if (!pathWithinBase(await fs.realpath(assetRoot), root))
        throw new Error("Invalid global-code snapshot directory");
      const name =
        crypto.createHash("sha256").update(code).digest("hex") +
        "." +
        extension;
      const filename = path.join(assetRoot, name);
      const temporary = filename + "." + crypto.randomUUID() + ".tmp";
      try {
        await fs.writeFile(temporary, code, { flag: "wx", mode: 0o644 });
        await fs.rename(temporary, filename);
      } finally {
        await fs.unlink(temporary).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
      url = "./assets/haxcms-global-code/" + name;
    }
    // URLs are server generated; source never enters the HTML parser.
    url = url
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;");
    tags.push(
      language === "javascript"
        ? `<script type="module" src="${url}"></script>`
        : `<link rel="stylesheet" href="${url}">`,
    );
  }
  return tags.length ? `\n${START}\n${tags.join("\n")}\n${END}\n` : "";
}

function strip(html) {
  const start = html.indexOf(START);
  const end = html.indexOf(END, start);
  if (start !== -1 && end !== -1)
    html = html.slice(0, start) + html.slice(end + END.length);
  return html;
}

async function inject(haxcms, html, site) {
  html = strip(html);
  return html.replace("</head>", (await markup(haxcms, site)) + "</head>");
}

async function asset(haxcms, req, res) {
  res.set("Cache-Control", "no-cache");
  res.set("X-Content-Type-Options", "nosniff");
  try {
    const state = await store.readStateById(haxcms, req.params.accountId);
    const language = req.params.extension === "js" ? "javascript" : "css";
    res.type(language === "javascript" ? "application/javascript" : "text/css");
    res.send(state.languages[language].code);
  } catch {
    res.status(503).type("text/plain").send("Global code unavailable.");
  }
}

module.exports = { markup, strip, inject, asset };
