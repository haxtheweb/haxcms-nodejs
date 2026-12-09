"use strict";

// Text derived from a page file's content (the words the search index keeps,
// the plain text an llms.txt summary is cut from), kept so a rebuild does not
// derive it again for every page on every save (haxtheweb/issues#3293).
//
// Invariants:
// - a value is reused only for byte-identical input: the key is the SHA-256
//   of the content plus the kind of value, so what the rebuild writes is the
//   same as computing it fresh, whatever happened to the file in between;
// - the cache lives as long as the process (the code that computes a value
//   cannot change under it) and is bounded by the total length of what it
//   keeps; the least recently used values go first;
// - only strings are kept; anything else is computed every time.
// Mirrors lib/ContentDerivedCache.php in haxcms-php, which keeps the same
// values per request and in APCu.

const crypto = require("crypto");

// total characters kept, across every site this process serves
const BUDGET_CHARS = 32 * 1024 * 1024;

const entries = new Map();
let keptChars = 0;

function keyFor(kind, content) {
  return (
    kind +
    ":" +
    crypto.createHash("sha256").update(String(content)).digest("hex")
  );
}

/**
 * The value compute(content) gives, from the cache when this kind of value
 * was already derived from the same content.
 */
function derive(kind, content, compute) {
  const key = keyFor(kind, content);
  const hit = entries.get(key);
  if (hit !== undefined) {
    // most recently used goes to the end
    entries.delete(key);
    entries.set(key, hit);
    return hit;
  }
  const value = compute(content);
  if (typeof value === "string" && value.length <= BUDGET_CHARS) {
    entries.set(key, value);
    keptChars += value.length;
    while (keptChars > BUDGET_CHARS && entries.size > 0) {
      const oldest = entries.keys().next().value;
      keptChars -= entries.get(oldest).length;
      entries.delete(oldest);
    }
  }
  return value;
}

/** Forget everything (tests). */
function clear() {
  entries.clear();
  keptChars = 0;
}

/** How many values and characters are kept (tests). */
function stats() {
  return { entries: entries.size, chars: keptChars };
}

module.exports = { derive, clear, stats, BUDGET_CHARS };
