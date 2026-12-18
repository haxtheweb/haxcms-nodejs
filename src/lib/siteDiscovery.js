// What a site tells search engines and agents about itself beyond its pages
// (haxtheweb/issues#3550): its keywords, and the MCP servers it says agents
// can use with it.
//
// Keywords (metadata.site.keywords) are the site's main subjects in the
// owner's words. They are written as <meta name="keywords">, as the
// WebSite's schema.org keywords and as the Organization's knowsAbout, which
// is where search engines and agent scanners read a site's product terms.
//
// MCP servers (metadata.site.mcp) are an opt in: a site lists the Streamable
// HTTP endpoints of MCP servers it wants agents to find, such as a public
// server its network runs. A plugin opts a site in the same way, by adding
// its server to the list in its manifest hooks. Each listed server gets a
// server card on the site's own address (.well-known/mcp/server-card.json
// for the first, server-card-2.json and on for the rest), an entry in the
// agent discovery catalog (ard.json) and a line in llms.txt. Nothing is
// listed unless the site's settings say so.
//
// Invariants: keywords are plain text (no markup characters or controls), at
// most KEYWORD_MAX_LENGTH characters each, KEYWORDS_MAX_COUNT of them,
// deduplicated without regard to case, in the order given. MCP servers are
// absolute https URLs kept by the same rules as sameAs (sameAs.js), at most
// MCP_SERVERS_MAX_COUNT. Anything else is dropped, never an error. The same
// normalizers run on save and when output is written, so a hand-edited
// site.json can't put markup or another scheme into it.
// Mirrored by HAXCMSSiteDiscovery in haxcms-php, byte for byte.

const { normalizeSameAsList } = require("./sameAs.js");

const KEYWORDS_MAX_COUNT = 12;
const KEYWORD_MAX_LENGTH = 64;
const MCP_SERVERS_MAX_COUNT = 4;
const SERVER_CARD_SCHEMA =
  "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";

/**
 * The site's keywords from an array or a comma or line separated string.
 * @param {*} input
 * @returns {string[]}
 */
function normalizeKeywords(input) {
  let candidates = [];
  if (Array.isArray(input)) {
    candidates = input;
  } else if (typeof input === "string") {
    candidates = input.split(/[,\r\n]+/);
  } else {
    return [];
  }
  const seen = new Set();
  const list = [];
  for (let i = 0; i < candidates.length; i++) {
    if (list.length >= KEYWORDS_MAX_COUNT) {
      break;
    }
    if (typeof candidates[i] !== "string") {
      continue;
    }
    let value = candidates[i]

      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f<>"`\\{}]/g, "")
      .replace(/[\t\n\v\f\r ]+/g, " ");
    // only plain spaces are trimmed, as PHP's trim($value, ' ') does
    let start = 0;
    let end = value.length;
    while (start < end && value.charAt(start) === " ") {
      start++;
    }
    while (end > start && value.charAt(end - 1) === " ") {
      end--;
    }
    value = value.substring(start, end);
    // counted in characters (code points), as PHP's mb_strlen counts them
    if (value === "" || Array.from(value).length > KEYWORD_MAX_LENGTH) {
      continue;
    }
    const key = value.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    list.push(value);
  }
  return list;
}

/**
 * The MCP servers a site lists: absolute https URLs only.
 * @param {*} input an array or one URL per line
 * @returns {string[]}
 */
function normalizeMcpServers(input) {
  return normalizeSameAsList(input)
    .filter((url) => url.startsWith("https://"))
    .slice(0, MCP_SERVERS_MAX_COUNT);
}

/** the site's keywords as they are stored (site.json) */
function siteKeywords(manifest) {
  return normalizeKeywords(
    manifest && manifest.metadata && manifest.metadata.site
      ? manifest.metadata.site.keywords
      : null,
  );
}

/** the MCP servers the site lists, as they are stored (site.json) */
function siteMcpServers(manifest) {
  return normalizeMcpServers(
    manifest && manifest.metadata && manifest.metadata.site
      ? manifest.metadata.site.mcp
      : null,
  );
}

/** where the server card for the listed server at index lives on the site */
function serverCardPath(index) {
  return index === 0
    ? ".well-known/mcp/server-card.json"
    : ".well-known/mcp/server-card-" + (index + 1) + ".json";
}

/**
 * A server card for a listed server: who runs it and how to reach it. The
 * name is the server's host, reversed, then "/mcp" (mcp.hax.cloud ->
 * cloud.hax.mcp/mcp), the way registry names are written.
 * @param {string} url the server's Streamable HTTP endpoint
 * @param {string} siteTitle
 * @returns {Object}
 */
function serverCard(url, siteTitle) {
  const host = new URL(url).hostname;
  return {
    $schema: SERVER_CARD_SCHEMA,
    name: host.split(".").reverse().join(".") + "/mcp",
    title: host,
    description:
      "An MCP server agents can use with " +
      siteTitle +
      ". Listed by the site; run by " +
      host +
      ".",
    remotes: [{ type: "streamable-http", url }],
  };
}

// the end of the description serverCard writes ("... run by <host>."): a
// card that has it was written by HAXcms; any other card is the site's own
const WRITTEN_CARD_MARK = ". Listed by the site; run by ";

/** whether a parsed card is one serverCard wrote (never a site's own) */
function isWrittenCard(card) {
  if (
    !card ||
    typeof card !== "object" ||
    card.$schema !== SERVER_CARD_SCHEMA ||
    typeof card.description !== "string"
  ) {
    return false;
  }
  const text = card.description;
  const at = text.lastIndexOf(WRITTEN_CARD_MARK);
  if (at === -1 || !text.endsWith(".")) {
    return false;
  }
  const host = text.substring(at + WRITTEN_CARD_MARK.length, text.length - 1);
  return /^[a-z0-9.-]+$/.test(host);
}

module.exports = {
  isWrittenCard,
  KEYWORDS_MAX_COUNT,
  KEYWORD_MAX_LENGTH,
  MCP_SERVERS_MAX_COUNT,
  normalizeKeywords,
  normalizeMcpServers,
  siteKeywords,
  siteMcpServers,
  serverCardPath,
  serverCard,
};
