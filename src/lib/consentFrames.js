// Third-party frames in page HTML the server writes wait for consent.
//
// Invariant: page HTML a HAX server renders into the shell (the live page
// route and static pages) has no <iframe> that loads another site before
// the visitor's choice is known. An <iframe> whose src is not a plain
// relative path gets its address in data-hax-consent-src instead of src.
// The front end (hax-consent-embeds.js, adoptHeldIframes) then loads it or
// puts the consent panel in front of it, the same way it gates content it
// inserts itself (haxtheweb/issues#3431).
//
// - only the opening tags of <iframe> elements change; everything else is
//   copied as it is. An <iframe> tag that never closes becomes text: in the
//   shell it would take its attributes from the markup after it
// - markup inside comments, <template>, <script>, <style>, <textarea> and
//   <xmp> is text to the page (code samples show it), so it is left alone
// - a src is kept only when it is a plain relative path: no scheme, no
//   "//", no character reference or backslash that could spell one; only
//   the first src counts, as in the browser, so every other one is held too
// - a frame that already has data-hax-consent-src keeps it and loses any
//   other src; srcdoc (inline HTML that runs as this site) is dropped, as
//   the front end drops it from content it inserts
// - the content stored in the site never changes: this runs on the HTML
//   being sent, not on what the editor loads or saves
//
// haxcms-php keeps the same rule (ConsentFrames.php); both are tested with
// the same cases.

// elements whose contents are not markup the page acts on
const TEXT_ELEMENTS = ["script", "style", "textarea", "xmp", "template"];
const TAG_NAME = /^<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/;
const SPACE = " \t\n\r\f";

/**
 * Where a comment that starts just before `start` (after its "<!--") ends,
 * the way browsers end it: "<!-->" and "<!--->" are whole (empty) comments,
 * and "--!>" closes one as well as "-->". Ending it anywhere later would
 * treat a live <iframe> after it as comment text.
 * @param {string} text
 * @param {number} start index just past "<!--"
 * @returns {number} index just past the comment, or text.length
 */
function commentEnd(text, start) {
  if (text[start] === ">") {
    return start + 1;
  }
  if (text.startsWith("->", start)) {
    return start + 2;
  }
  const dashes = text.indexOf("-->", start);
  const bang = text.indexOf("--!>", start);
  if (dashes === -1 && bang === -1) {
    return text.length;
  }
  if (bang === -1 || (dashes !== -1 && dashes < bang)) {
    return dashes + 3;
  }
  return bang + 4;
}

/**
 * The attributes of an opening tag, read one character at a time:
 * [{ name, start, end, value }] where start/end cover the whole attribute
 * (name, "=" and value) and value is its text without quotes ("" for none).
 */
function readAttributes(tag) {
  const attributes = [];
  // past "<name"
  let i = 1;
  while (
    i < tag.length &&
    SPACE.indexOf(tag[i]) === -1 &&
    tag[i] !== ">" &&
    tag[i] !== "/"
  ) {
    i++;
  }
  while (i < tag.length) {
    while (i < tag.length && (SPACE.indexOf(tag[i]) !== -1 || tag[i] === "/")) {
      i++;
    }
    if (i >= tag.length || tag[i] === ">") {
      break;
    }
    const start = i;
    while (
      i < tag.length &&
      SPACE.indexOf(tag[i]) === -1 &&
      tag[i] !== "=" &&
      tag[i] !== ">" &&
      tag[i] !== "/"
    ) {
      i++;
    }
    const name = tag.slice(start, i).toLowerCase();
    let j = i;
    while (j < tag.length && SPACE.indexOf(tag[j]) !== -1) {
      j++;
    }
    let value = "";
    if (tag[j] === "=") {
      j++;
      while (j < tag.length && SPACE.indexOf(tag[j]) !== -1) {
        j++;
      }
      const quote = tag[j];
      if (quote === '"' || quote === "'") {
        const close = tag.indexOf(quote, j + 1);
        const stop = close === -1 ? tag.length : close;
        value = tag.slice(j + 1, stop);
        i = close === -1 ? tag.length : close + 1;
      } else {
        const begin = j;
        while (
          j < tag.length &&
          SPACE.indexOf(tag[j]) === -1 &&
          tag[j] !== ">"
        ) {
          j++;
        }
        value = tag.slice(begin, j);
        i = j;
      }
    }
    if (name !== "") {
      attributes.push({ name, start, end: i, value });
    } else {
      i++;
    }
  }
  return attributes;
}

// index of the ">" that closes the tag starting at `from`, outside quotes
function tagEnd(text, from) {
  let quote = "";
  for (let i = from + 1; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) {
        quote = "";
      }
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === ">") {
      return i;
    }
  }
  return -1;
}

// where the content of a text element that opened before `from` ends:
// the start of its closing tag (templates can nest), or the end of the text
function textElementEnd(lower, tag, from) {
  const close = "</" + tag;
  if (tag !== "template") {
    const end = lower.indexOf(close, from);
    return end === -1 ? lower.length : end;
  }
  let depth = 1;
  let at = from;
  while (at < lower.length) {
    const nextOpen = lower.indexOf("<template", at);
    const nextClose = lower.indexOf(close, at);
    if (nextClose === -1) {
      return lower.length;
    }
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth++;
      at = nextOpen + 9;
    } else {
      depth--;
      if (depth === 0) {
        return nextClose;
      }
      at = nextClose + close.length;
    }
  }
  return lower.length;
}

// whether a frame src is a plain relative path (the site's own file)
function isPlainRelative(src) {
  // the white space a browser strips from a URL (not every Unicode space)
  const value = src.replace(/^[ \t\n\r\f]+|[ \t\n\r\f]+$/g, "");
  return value.indexOf("//") !== 0 && !/[:&\\]/.test(value);
}

/**
 * One <iframe ...> opening tag with a src that is not a plain relative
 * path moved to data-hax-consent-src.
 * @param {string} tag the opening tag, "<iframe" to ">"
 * @returns {string}
 */
function holdBackFrameTag(tag) {
  const attributes = readAttributes(tag);
  const held = attributes.some((a) => a.name === "data-hax-consent-src");
  // rewritten from the last attribute back, so earlier positions hold
  let out = tag;
  for (let i = attributes.length - 1; i >= 0; i--) {
    const a = attributes[i];
    if (a.name === "srcdoc") {
      // inline HTML in a frame runs as this site; the front end drops it too
      out = out.slice(0, a.start) + out.slice(a.end);
    } else if (a.name === "src" && !isPlainRelative(a.value)) {
      // the name changes; the "=" and the value stay exactly as written.
      // A frame already held keeps its address there and loses this one.
      out = held
        ? out.slice(0, a.start) + out.slice(a.end)
        : out.slice(0, a.start) +
          "data-hax-consent-src" +
          out.slice(a.start + 3);
    }
  }
  return out;
}

/**
 * Page HTML with every <iframe> that would load another site holding its
 * address in data-hax-consent-src until the front end checks consent.
 * @param {string} html page content
 * @returns {string}
 */
function holdBackFrames(html) {
  const text = typeof html === "string" ? html : String(html || "");
  if (text.toLowerCase().indexOf("<iframe") === -1) {
    return text;
  }
  const lower = text.toLowerCase();
  let out = "";
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, lt);
    if (lower.startsWith("<!--", lt)) {
      const stop = commentEnd(text, lt + 4);
      out += text.slice(lt, stop);
      i = stop;
      continue;
    }
    const name = TAG_NAME.exec(text.slice(lt, lt + 64));
    if (!name) {
      out += "<";
      i = lt + 1;
      continue;
    }
    const tag = name[1].toLowerCase();
    const end = tagEnd(text, lt);
    if (end === -1) {
      // an <iframe> tag that never closes would take its attributes from
      // whatever the page puts after this content: it stays text instead
      out += tag === "iframe" ? "&lt;" + text.slice(lt + 1) : text.slice(lt);
      break;
    }
    const open = text.slice(lt, end + 1);
    if (TEXT_ELEMENTS.includes(tag)) {
      const stop = textElementEnd(lower, tag, end + 1);
      out += open + text.slice(end + 1, stop);
      i = stop;
      // the closing tag is copied by the next turn of the loop
      if (stop < text.length) {
        const closeEnd = text.indexOf(">", stop);
        const closeStop = closeEnd === -1 ? text.length : closeEnd + 1;
        out += text.slice(stop, closeStop);
        i = closeStop;
      }
      continue;
    }
    out += tag === "iframe" ? holdBackFrameTag(open) : open;
    i = end + 1;
  }
  return out;
}

module.exports = { holdBackFrames };
