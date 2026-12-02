const path = require("node:path");
const { MAX_CODE_BYTES } = require("./customCodeStore.js");

const flag = "haxcms-custom-code-preview";

function origins(req, haxcms) {
  const security = haxcms.config && haxcms.config.security;
  if (
    process.env.NODE_ENV !== "development" ||
    haxcms.HAXCMS_DISABLE_JWT_CHECKS ||
    (security && security.frameAncestors && security.frameAncestors.length) ||
    req.secure ||
    !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)
  )
    return null;
  const port = req.socket.localPort;
  const hosts = ["localhost", "127.0.0.1"];
  const host = hosts.find((name) => req.headers.host === `${name}:${port}`);
  if (!host) return null;
  const other = hosts.find((name) => name !== host);
  return `http://${other}:${port}`;
}

function siteUrl(haxcms, site) {
  return site.siteDirectory === path.resolve(haxcms.HAXCMS_ROOT)
    ? haxcms.basePath
    : site.getDefaultSiteBasePath();
}

function available(req, haxcms, site) {
  return !!origins(req, haxcms) && siteUrl(haxcms, site) !== haxcms.basePath;
}

function frameParent(req, haxcms) {
  const sitePrefix = `${haxcms.basePath}${haxcms.sitesDirectory}/`;
  const site =
    req.path.startsWith(sitePrefix) && req.path.slice(sitePrefix.length);
  if (
    req.method !== "GET" ||
    req.headers["sec-fetch-dest"] !== "iframe" ||
    req.query[flag] !== "1" ||
    !site ||
    !/^[a-zA-Z0-9_-]+\/$/.test(site)
  )
    return null;
  return origins(req, haxcms);
}

function wrapper(haxcms, req, res) {
  const alternate = origins(req, haxcms);
  if (!alternate) return res.sendStatus(404);
  const sitePrefix = `${haxcms.basePath}${haxcms.sitesDirectory}/`;
  const url = new URL(`${sitePrefix}${req.params.siteName}/`, alternate);
  url.searchParams.set(flag, "1");
  // Keep frame navigation on the alternate origin even if a site script
  // redirects the iframe. The wrapper itself executes no scripts.
  res.set({
    "Cache-Control": "no-store",
    "Content-Security-Policy": `default-src 'none'; frame-src ${alternate}; frame-ancestors 'self'; style-src 'unsafe-inline'; base-uri 'none'`,
  });
  return res
    .type("html")
    .send(
      `<!doctype html><html lang="en"><meta charset="utf-8"><title>Saved site preview</title><style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}</style><iframe title="Saved site homepage" name="haxcms-preview-frame" sandbox="allow-scripts allow-same-origin" credentialless src="${url.href}"></iframe></html>`,
    );
}

// Runs only inside the alternate-origin homepage frame. The port belongs to
// this document, so a later iframe navigation cannot receive its drafts.
function receiveCSSDraft(editorOrigin, maxBytes) {
  const { document, parent } = globalThis;
  const editor = parent.parent;
  if (editor === globalThis || editor === parent) return;
  const script = document.currentScript;
  const previous = script.previousElementSibling;
  // Delivery puts its generated CSS link last in the managed head markup.
  const savedCSS =
    previous &&
    previous.matches('link[rel="stylesheet"]') &&
    /\/system\/custom-code\/(?:accounts\/[a-f0-9]{64}\/global|sites\/[^/]+\/[^/]+\/current)\.css$/.test(
      previous.getAttribute("href"),
    )
      ? previous
      : null;
  const draft = document.createElement("style");
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = ({ data }) => {
    if (data === null) {
      draft.remove();
      if (savedCSS) savedCSS.disabled = false;
    } else if (
      typeof data === "string" &&
      data.length <= maxBytes &&
      new TextEncoder().encode(data).byteLength <= maxBytes
    ) {
      draft.textContent = data;
      if (!draft.isConnected) script.before(draft);
      if (savedCSS) savedCSS.disabled = true;
    }
  };
  editor.postMessage({ type: "haxcms-draft-css-ready" }, editorOrigin, [port2]);
}

function draftCSSBridge(editorOrigin) {
  if (!editorOrigin) return "";
  return `\n<script>(${receiveCSSDraft.toString()})(${JSON.stringify(editorOrigin)}, ${MAX_CODE_BYTES});</script>\n`;
}

module.exports = { available, draftCSSBridge, frameParent, siteUrl, wrapper };
