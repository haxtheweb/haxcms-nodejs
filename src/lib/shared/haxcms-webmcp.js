/**
 * Copyright 2026 The Pennsylvania State University
 * @license Apache-2.0, see LICENSE for full text.
 */
/*
 * haxcms-webmcp.js: the public, read-only WebMCP tools of a statically
 * published HAX site, served from the site itself (haxtheweb/issues#3131).
 *
 * renderStaticPages (staticPages.js) writes this file at the site's root,
 * with the site's remix terms filled in where CONFIG is, and every page
 * loads it with <script defer>. The tools are registered with
 * document.modelContext.registerTool() (navigator.modelContext as a
 * fallback), so a browser agent can use them before HAX's front end loads,
 * and a scanner that only reads the site's own scripts finds them: the
 * front end's copy (webcomponents haxcms-elements
 * lib/core/utils/HAXCMSWebMCP.js, the source of truth for these tools)
 * comes from the CDN, another origin.
 *
 * Invariants:
 * - read-only: every tool sets readOnlyHint; nothing is written anywhere;
 *   remix_site and go_to_page only navigate the visitor's own tab
 * - only what an anonymous visitor may open: published pages that are not
 *   hidden from the menu and not theme-region content (the same rule as the
 *   site API and HAXCMSWebMCP.js)
 * - page content is author-written, so content tools set
 *   untrustedContentHint
 * - the front end takes over: when it registers its own tools it marks
 *   <html data-haxcms-webmcp> and dispatches "haxcms-webmcp-takeover" on the
 *   document; these tools are then withdrawn, or never registered, so a
 *   name is only ever registered once
 * - feature-detected: nothing happens in a browser without modelContext
 */
(function () {
  "use strict";
  // filled in by renderStaticPages: { remix: { allowed, link, license,
  // conditions } }
  const CONFIG = /* haxcms-webmcp-config */ {};
  const doc = globalThis.document;
  if (!doc) {
    return;
  }
  const modelContext =
    doc.modelContext && typeof doc.modelContext.registerTool === "function"
      ? doc.modelContext
      : globalThis.navigator &&
          globalThis.navigator.modelContext &&
          typeof globalThis.navigator.modelContext.registerTool === "function"
        ? globalThis.navigator.modelContext
        : null;
  if (!modelContext) {
    return;
  }
  const html = doc.documentElement;
  if (html && html.hasAttribute("data-haxcms-webmcp")) {
    return;
  }
  // this file sits at the site's root
  const script = doc.currentScript;
  let siteRoot = "";
  try {
    siteRoot = new URL(".", script && script.src ? script.src : doc.baseURI)
      .href;
  } catch {
    return;
  }
  const resolve = (location) => {
    try {
      return new URL(String(location || ""), siteRoot).href;
    } catch {
      return siteRoot;
    }
  };
  const remix =
    CONFIG && CONFIG.remix && typeof CONFIG.remix === "object"
      ? CONFIG.remix
      : { allowed: false, link: "", license: null, conditions: [] };
  const SEARCH_LIMIT_DEFAULT = 10;
  const SEARCH_LIMIT_MAX = 25;

  const isFalseLike = (value) =>
    value === false ||
    value === 0 ||
    (typeof value === "string" &&
      ["0", "false", "no", "off"].includes(value.trim().toLowerCase()));
  const isTrueLike = (value) =>
    value === true ||
    value === 1 ||
    (typeof value === "string" &&
      ["1", "true", "yes", "on"].includes(value.trim().toLowerCase()));

  let manifestPromise = null;
  const loadManifest = () => {
    if (!manifestPromise) {
      manifestPromise = globalThis
        .fetch(resolve("site.json"))
        .then((response) => (response && response.ok ? response.json() : {}))
        .catch(() => ({}));
    }
    return manifestPromise;
  };
  let searchIndexPromise = null;
  const loadSearchIndex = () => {
    if (!searchIndexPromise) {
      searchIndexPromise = globalThis
        .fetch(resolve("lunrSearchIndex.json"))
        .then((response) => (response && response.ok ? response.json() : []))
        .catch(() => []);
    }
    return searchIndexPromise;
  };

  const regionIds = (manifest) => {
    const ids = new Set();
    const regions =
      manifest && manifest.metadata && manifest.metadata.theme
        ? manifest.metadata.theme.regions
        : null;
    if (!regions || typeof regions !== "object") {
      return ids;
    }
    Object.values(regions).forEach((value) => {
      if (typeof value === "string" && value !== "") {
        ids.add(value);
      } else if (value && typeof value === "object") {
        Object.values(value).forEach((id) => {
          if (typeof id === "string" && id !== "") {
            ids.add(id);
          }
        });
      }
    });
    return ids;
  };
  const visibleItems = (manifest) => {
    if (!manifest || !Array.isArray(manifest.items)) {
      return [];
    }
    const regions = regionIds(manifest);
    return manifest.items.filter((item) => {
      if (!item || !item.id) {
        return false;
      }
      const metadata =
        item.metadata && typeof item.metadata === "object" ? item.metadata : {};
      if ("published" in metadata && isFalseLike(metadata.published)) {
        return false;
      }
      if ("hideInMenu" in metadata && isTrueLike(metadata.hideInMenu)) {
        return false;
      }
      return !regions.has(String(item.id));
    });
  };
  const summarize = (item) => ({
    id: item.id,
    title: item.title || item.slug || item.id,
    slug: item.slug || "",
    parent: item.parent || null,
    description: item.description || "",
    url: resolve(item.slug || ""),
  });
  const findItem = (manifest, slugOrId) => {
    const needle = String(slugOrId || "")
      .trim()
      .split("/")
      .filter((part) => part !== "")
      .join("/");
    if (needle === "") {
      return null;
    }
    return (
      visibleItems(manifest).find(
        (item) => item.slug === needle || item.id === needle,
      ) || null
    );
  };
  const markdownLocation = (item) => {
    const location = String(item.location || "");
    if (location === "" || location.includes("..")) {
      return "";
    }
    return /\.html?$/i.test(location)
      ? location.replace(/\.html?$/i, ".md")
      : location + ".md";
  };
  const searchTerms = (query) =>
    String(query || "")
      .toLowerCase()
      .split(/\s+/)
      .map((term) => term.trim())
      .filter((term) => term.length > 1);
  const snippet = (entry, terms) => {
    const text = String(entry.text || entry.description || "");
    const lower = text.toLowerCase();
    const term = terms.find((t) => lower.includes(t));
    if (!term) {
      return text.slice(0, 200);
    }
    const at = lower.indexOf(term);
    const start = Math.max(0, at - 80);
    return (start > 0 ? "…" : "") + text.slice(start, at + 120).trim() + "…";
  };

  const tools = [
    {
      name: "search_site",
      description:
        "Search this site's pages by keyword. Returns matching pages with their title, URL and a short snippet. Use get_page to read one in full.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Words to search for." },
          limit: {
            type: "integer",
            description:
              "Maximum results (1-" +
              SEARCH_LIMIT_MAX +
              ", default " +
              SEARCH_LIMIT_DEFAULT +
              ").",
          },
        },
        required: ["query"],
      },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      execute: async (input) => {
        const query = input && input.query ? String(input.query) : "";
        const max = Math.min(
          SEARCH_LIMIT_MAX,
          Math.max(
            1,
            parseInt(input && input.limit, 10) || SEARCH_LIMIT_DEFAULT,
          ),
        );
        const terms = searchTerms(query);
        const manifest = await loadManifest();
        const bySlug = new Map(
          visibleItems(manifest).map((item) => [item.slug, item]),
        );
        const index = await loadSearchIndex();
        const scored = [];
        (Array.isArray(index) ? index : []).forEach((entry) => {
          if (!entry || !bySlug.has(entry.location)) {
            return;
          }
          const title = String(entry.title || "").toLowerCase();
          const description = String(entry.description || "").toLowerCase();
          const text = String(entry.text || "").toLowerCase();
          let score = 0;
          terms.forEach((term) => {
            if (title.includes(term)) score += 5;
            if (description.includes(term)) score += 3;
            if (text.includes(term)) score += 1;
          });
          if (score > 0) {
            scored.push({ entry, score });
          }
        });
        scored.sort((a, b) => b.score - a.score);
        const results = scored.slice(0, max).map(({ entry }) =>
          Object.assign(summarize(bySlug.get(entry.location)), {
            snippet: snippet(entry, terms),
          }),
        );
        return JSON.stringify({ query, results });
      },
    },
    {
      name: "get_page",
      description:
        "Read one page of this site as markdown, by its slug or id (from search_site or get_site_outline).",
      inputSchema: {
        type: "object",
        properties: {
          page: {
            type: "string",
            description: "The page slug (e.g. 'getting-started') or id.",
          },
        },
        required: ["page"],
      },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      execute: async (input) => {
        const page = input && input.page ? String(input.page) : "";
        const item = findItem(await loadManifest(), page);
        if (!item) {
          return JSON.stringify({ error: 'No page found for "' + page + '".' });
        }
        let markdown = "";
        const location = markdownLocation(item);
        if (location !== "") {
          try {
            const response = await globalThis.fetch(resolve(location));
            if (response && response.ok) {
              markdown = await response.text();
            }
          } catch {
            // no markdown copy
          }
        }
        return JSON.stringify(Object.assign(summarize(item), { markdown }));
      },
    },
    {
      name: "get_site_outline",
      description:
        "List every page of this site in outline order with its title, slug, parent and URL.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      execute: async () => {
        const manifest = await loadManifest();
        return JSON.stringify({
          title: (manifest && manifest.title) || "",
          description: (manifest && manifest.description) || "",
          pages: visibleItems(manifest).map(summarize),
        });
      },
    },
    {
      name: "go_to_page",
      description:
        "Show a page of this site in the visitor's tab, by its slug or id. Navigation only; changes nothing.",
      inputSchema: {
        type: "object",
        properties: {
          page: {
            type: "string",
            description: "The page slug or id to open.",
          },
        },
        required: ["page"],
      },
      annotations: { readOnlyHint: true },
      execute: async (input) => {
        const page = input && input.page ? String(input.page) : "";
        const item = findItem(await loadManifest(), page);
        if (!item) {
          return JSON.stringify({ error: 'No page found for "' + page + '".' });
        }
        const opened = summarize(item);
        globalThis.location.assign(opened.url);
        return JSON.stringify({ opened });
      },
    },
    {
      name: "get_remix_options",
      description:
        "What a person or agent may do with this site's content: its license and conditions, whether it can be remixed into a new site in HAX, and the files to read it in bulk (llms.txt, llms-full.txt, each page as markdown).",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      execute: async () => {
        const manifest = await loadManifest();
        const author =
          manifest &&
          manifest.metadata &&
          manifest.metadata.author &&
          typeof manifest.metadata.author.name === "string"
            ? manifest.metadata.author.name
            : "";
        return JSON.stringify({
          title: (manifest && manifest.title) || "",
          url: siteRoot,
          author,
          license: remix.license || null,
          conditions: Array.isArray(remix.conditions) ? remix.conditions : [],
          remix: {
            allowed: !!remix.allowed && !!remix.link,
            // the copy is made only after the person confirms there
            openInHax: remix.allowed ? remix.link || "" : "",
          },
          formats: {
            llms: resolve("llms.txt"),
            llmsFull: resolve("llms-full.txt"),
            pageMarkdown:
              "Each page as markdown: get_page, or <page url>.md on a published site.",
          },
        });
      },
    },
    {
      name: "remix_site",
      description:
        "Open a copy of this site in Make, HAX in the browser (browser.hax.cloud), in the visitor's tab to remix it. Navigation only: nothing is made until the person confirms there, and only when the site's license allows derivatives (see get_remix_options).",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
      execute: async () => {
        if (!remix.allowed || !remix.link) {
          return JSON.stringify({
            error: remix.license
              ? "This site's license (" +
                remix.license.name +
                ") does not allow derivatives."
              : "This site does not state a license that allows remixing.",
          });
        }
        globalThis.location.assign(remix.link);
        return JSON.stringify({ opened: remix.link });
      },
    },
  ];

  const controller = new AbortController();
  doc.addEventListener("haxcms-webmcp-takeover", () => controller.abort(), {
    once: true,
  });
  tools.forEach((tool) => {
    try {
      modelContext.registerTool(tool, { signal: controller.signal });
    } catch {
      // an agent-side failure must never break the site
    }
  });
})();
