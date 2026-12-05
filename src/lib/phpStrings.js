// PHP string behavior the HAXcms backends share, without a PHP shim library.
//
// stripTags() is PHP's strip_tags(): a port of php_strip_tags_ex() from
// php-src ext/standard/string.c (the same logic in PHP 8.3 and php-src
// master), so haxcms-nodejs strips exactly what haxcms-php strips.
// test/unit/php-strings-parity.test.cjs checks it against vectors recorded
// from PHP 8.3, and against a local php binary when one is installed.
//
// decodeNamedEntity() keeps the output haxcms-nodejs had with locutus'
// html_entity_decode: the HTML 4 entity table, from locutus (MIT,
// Copyright Kevin van Zonneveld and contributors, https://locutus.io).
//
// stripTags() is derived from php-src, used under its license:
//
//   Copyright (c) 1999-2026, The PHP Group and Contributors.
//   Copyright (c) 1999-2026, Zend Technologies Ltd., a subsidiary company of
//   Perforce Software, Inc.
//
//   Redistribution and use in source and binary forms, with or without
//   modification, are permitted provided that the following conditions are
//   met:
//   1. Redistributions of source code must retain the above copyright
//      notice, this list of conditions and the following disclaimer.
//   2. Redistributions in binary form must reproduce the above copyright
//      notice, this list of conditions and the following disclaimer in the
//      documentation and/or other materials provided with the distribution.
//   3. Neither the name of the copyright holder nor the names of its
//      contributors may be used to endorse or promote products derived from
//      this software without specific prior written permission.
//
//   THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS
//   IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO,
//   THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR
//   PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR
//   CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL,
//   EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
//   PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
//   PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
//   LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
//   NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
//   SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

/**
 * PHP's string cast for the values a request body can carry, so stripTags
 * gives the same result for a boolean, number, array or object as it did:
 * true -> "1", false/null/undefined -> "", NaN -> "NAN", [] -> "Array".
 */
function phpCastString(value) {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "boolean") {
    return value ? "1" : "";
  }
  if (typeof value === "number") {
    if (Number.isNaN(value)) {
      return "NAN";
    }
    if (!Number.isFinite(value)) {
      return (value < 0 ? "-" : "") + "INF";
    }
    return String(value);
  }
  if (value === undefined || value === null) {
    return "";
  }
  if (Array.isArray(value)) {
    return "Array";
  }
  if (typeof value === "object") {
    return "Object";
  }
  return String(value);
}

// the whitespace C's isspace() matches in the "C" locale
function isCSpace(ch) {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\v" ||
    ch === "\f" ||
    ch === "\r"
  );
}

const TEXT = 0; // copying text out
const TAG = 1; // inside <tag ...>
const PHP_TAG = 2; // inside <? ... ?>
const DECLARATION = 3; // inside <! ... > (DOCTYPE, CDATA, a comment start)
const COMMENT = 4; // inside <!-- ... -->

/**
 * PHP strip_tags($value) with no allowed tags. A state machine, not a
 * regex, the same as PHP's: everything from a "<" that starts a tag up to
 * the ">" that ends it is dropped (a ">" inside quotes does not end it), as
 * are <!-- comments -->, <!DOCTYPE ...> and <?php ... ?>, and an unclosed
 * one drops the rest of the string. "<" followed by whitespace is text, so
 * "1 < 5" is kept. NUL characters are dropped. Non-string values are cast
 * as PHP casts them ("Array", "1", "").
 *
 * Every character the machine tests is ASCII, so walking UTF-16 code units
 * gives the same result PHP gets walking UTF-8 bytes.
 */
function stripTags(value) {
  const buf = phpCastString(value);
  const end = buf.length;
  let out = "";
  let state = TEXT;
  let depth = 0; // "<" seen inside a tag, each one eats a later ">"
  let parens = 0; // ( ) balance inside <? ?>
  let inQuote = ""; // the quote character we are inside, or ""
  let last = ""; // PHP's lc: the last significant character
  let isXml = false; // <?xml ...> is a tag, not PHP code
  for (let p = 0; p < end; p++) {
    const c = buf[p];
    const prev = p > 0 ? buf[p - 1] : "";
    if (state === TEXT) {
      if (c === "<") {
        if (inQuote) {
          continue;
        }
        if (p + 1 < end && isCSpace(buf[p + 1])) {
          out += c;
          continue;
        }
        last = "<";
        state = TAG;
      } else if (c === ">") {
        if (depth) {
          depth--;
        } else if (!inQuote) {
          out += c;
        }
      } else if (c !== "\0") {
        out += c;
      }
    } else if (state === TAG) {
      switch (c) {
        case "<":
          if (!inQuote && !(p + 1 < end && isCSpace(buf[p + 1]))) {
            depth++;
          }
          break;
        case ">":
          if (depth) {
            depth--;
          } else if (!inQuote) {
            last = ">";
            // <?xml ...>: "->" does not close it
            if (!(isXml && prev === "-")) {
              inQuote = "";
              state = TEXT;
              isXml = false;
            }
          }
          break;
        case '"':
        case "'":
          if (p !== 0 && (!inQuote || c === inQuote)) {
            inQuote = inQuote ? "" : c;
          }
          break;
        case "!":
          if (prev === "<") {
            state = DECLARATION;
            last = c;
          }
          break;
        case "?":
          if (prev === "<") {
            parens = 0;
            state = PHP_TAG;
          }
          break;
      }
    } else if (state === PHP_TAG) {
      switch (c) {
        case "(":
          if (last !== '"' && last !== "'") {
            last = "(";
            parens++;
          }
          break;
        case ")":
          if (last !== '"' && last !== "'") {
            last = ")";
            parens--;
          }
          break;
        case ">":
          if (depth) {
            depth--;
          } else if (!inQuote && !parens && last !== '"' && prev === "?") {
            inQuote = "";
            state = TEXT;
          }
          break;
        case '"':
        case "'":
          if (p !== 0 && prev !== "\\") {
            if (last === c) {
              last = "";
            } else if (last !== "\\") {
              last = c;
            }
            if (!inQuote || c === inQuote) {
              inQuote = inQuote ? "" : c;
            }
          }
          break;
        case "l":
        case "L":
          // "<?xml": back to an ordinary tag
          if (p > 4 && /^<\?xm$/i.test(buf.slice(p - 4, p))) {
            state = TAG;
            isXml = true;
          }
          break;
      }
    } else if (state === DECLARATION) {
      switch (c) {
        case ">":
          if (depth) {
            depth--;
          } else if (!inQuote) {
            state = TEXT;
          }
          break;
        case '"':
        case "'":
          if (p !== 0 && prev !== "\\" && (!inQuote || c === inQuote)) {
            inQuote = inQuote ? "" : c;
          }
          break;
        case "-":
          if (p >= 2 && buf.slice(p - 2, p) === "!-") {
            state = COMMENT;
          }
          break;
        case "E":
        case "e":
          // "<!DOCTYPE": an ordinary tag from here
          if (p > 6 && /^doctyp$/i.test(buf.slice(p - 6, p))) {
            state = TAG;
          }
          break;
      }
    } else if (
      c === ">" &&
      !inQuote &&
      p >= 2 &&
      buf.slice(p - 2, p) === "--"
    ) {
      // COMMENT ends at "-->"
      state = TEXT;
    }
  }
  return out;
}

// The HTML 4 named entities (Latin-1, symbols and the markup characters)
// that locutus' html_entity_decode knew. Not the full HTML5 set: adding
// entities would change what is stored for titles that contain them.
const NAMED_ENTITIES = Object.freeze({
  "&quot;": "\u0022",
  "&amp;": "\u0026",
  "&lt;": "\u003c",
  "&gt;": "\u003e",
  "&nbsp;": "\u00a0",
  "&iexcl;": "\u00a1",
  "&cent;": "\u00a2",
  "&pound;": "\u00a3",
  "&curren;": "\u00a4",
  "&yen;": "\u00a5",
  "&brvbar;": "\u00a6",
  "&sect;": "\u00a7",
  "&uml;": "\u00a8",
  "&copy;": "\u00a9",
  "&ordf;": "\u00aa",
  "&laquo;": "\u00ab",
  "&not;": "\u00ac",
  "&shy;": "\u00ad",
  "&reg;": "\u00ae",
  "&macr;": "\u00af",
  "&deg;": "\u00b0",
  "&plusmn;": "\u00b1",
  "&sup2;": "\u00b2",
  "&sup3;": "\u00b3",
  "&acute;": "\u00b4",
  "&micro;": "\u00b5",
  "&para;": "\u00b6",
  "&middot;": "\u00b7",
  "&cedil;": "\u00b8",
  "&sup1;": "\u00b9",
  "&ordm;": "\u00ba",
  "&raquo;": "\u00bb",
  "&frac14;": "\u00bc",
  "&frac12;": "\u00bd",
  "&frac34;": "\u00be",
  "&iquest;": "\u00bf",
  "&Agrave;": "\u00c0",
  "&Aacute;": "\u00c1",
  "&Acirc;": "\u00c2",
  "&Atilde;": "\u00c3",
  "&Auml;": "\u00c4",
  "&Aring;": "\u00c5",
  "&AElig;": "\u00c6",
  "&Ccedil;": "\u00c7",
  "&Egrave;": "\u00c8",
  "&Eacute;": "\u00c9",
  "&Ecirc;": "\u00ca",
  "&Euml;": "\u00cb",
  "&Igrave;": "\u00cc",
  "&Iacute;": "\u00cd",
  "&Icirc;": "\u00ce",
  "&Iuml;": "\u00cf",
  "&ETH;": "\u00d0",
  "&Ntilde;": "\u00d1",
  "&Ograve;": "\u00d2",
  "&Oacute;": "\u00d3",
  "&Ocirc;": "\u00d4",
  "&Otilde;": "\u00d5",
  "&Ouml;": "\u00d6",
  "&times;": "\u00d7",
  "&Oslash;": "\u00d8",
  "&Ugrave;": "\u00d9",
  "&Uacute;": "\u00da",
  "&Ucirc;": "\u00db",
  "&Uuml;": "\u00dc",
  "&Yacute;": "\u00dd",
  "&THORN;": "\u00de",
  "&szlig;": "\u00df",
  "&agrave;": "\u00e0",
  "&aacute;": "\u00e1",
  "&acirc;": "\u00e2",
  "&atilde;": "\u00e3",
  "&auml;": "\u00e4",
  "&aring;": "\u00e5",
  "&aelig;": "\u00e6",
  "&ccedil;": "\u00e7",
  "&egrave;": "\u00e8",
  "&eacute;": "\u00e9",
  "&ecirc;": "\u00ea",
  "&euml;": "\u00eb",
  "&igrave;": "\u00ec",
  "&iacute;": "\u00ed",
  "&icirc;": "\u00ee",
  "&iuml;": "\u00ef",
  "&eth;": "\u00f0",
  "&ntilde;": "\u00f1",
  "&ograve;": "\u00f2",
  "&oacute;": "\u00f3",
  "&ocirc;": "\u00f4",
  "&otilde;": "\u00f5",
  "&ouml;": "\u00f6",
  "&divide;": "\u00f7",
  "&oslash;": "\u00f8",
  "&ugrave;": "\u00f9",
  "&uacute;": "\u00fa",
  "&ucirc;": "\u00fb",
  "&uuml;": "\u00fc",
  "&yacute;": "\u00fd",
  "&thorn;": "\u00fe",
  "&yuml;": "\u00ff",
});

/**
 * Decode one named entity such as "&amp;" or "&eacute;". An entity not in
 * the table is returned unchanged. Matching is case-sensitive, as in PHP.
 */
function decodeNamedEntity(entity) {
  return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, entity)
    ? NAMED_ENTITIES[entity]
    : entity;
}

module.exports = { stripTags, decodeNamedEntity, phpCastString };
