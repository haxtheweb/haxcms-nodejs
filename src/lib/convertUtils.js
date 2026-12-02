const { parse } = require("node-html-parser");
const {
  sanitizeHTMLForStorage,
  escapeHTMLAttribute,
} = require("./sanitizeContent.js");
// html-to-docx loads on first use, not at startup
const { urlHostMatches } = require("./urlHost.js");
const {
  resolveExportImages,
  finalizeExportHtml,
  installPdfRequestFilter,
} = require("./exportImageResolver.js");

/**
 * Convert HTML string to a DOCX Buffer.
 * Shared between the system route handler and site export.
 *
 * imageOptions is passed to resolveExportImages (siteDir / siteBasePath /
 * selfBaseUrl for site exports; omitted for the system convert route, where
 * only remote http(s) images are fetched and relative ones are dropped).
 */
async function convertHtmlToDocxBuffer(html, imageOptions) {
  let sanitized = sanitizeUntrustedHtml(String(html || ""));

  if (!sanitized) {
    sanitized = "<p>No content available</p>";
  }

  // Security (SEC-SSRF): html-to-docx downloads every http(s) <img src> with
  // its own unguarded client (no SSRF check, redirects followed, no size
  // cap). Resolve every image first (local site file / safeFetch with a byte
  // cap / dropped) and hand html-to-docx only data: URIs. This also keeps the
  // old behaviour of dropping images that do not resolve to real image bytes
  // so one broken reference cannot abort the whole conversion. Fail closed:
  // if the pass itself throws, strip all images rather than pass them on.
  try {
    sanitized = await resolveExportImages(
      sanitized,
      Object.assign({}, imageOptions || {}, {
        output: "data-uri",
        allowSvg: false,
      }),
    );
  } catch {
    sanitized = sanitized.replace(/<img(?![a-z0-9_:.-])[^>]*(?:>|$)/gi, "");
  }
  // Security (SEC-SSRF): fail-closed final pass on the exact string handed to
  // html-to-docx, parsed with html-to-vdom's own htmlparser2 build.
  sanitized = finalizeExportHtml(sanitized, { consumer: "docx" });

  const HTMLtoDOCX = require("html-to-docx");
  const options = {
    table: { row: { cantSplit: true } },
    footer: true,
    pageNumber: true,
  };

  try {
    return await HTMLtoDOCX(sanitized, null, options);
  } catch (error) {
    console.error("HTMLtoDOCX conversion error:", error.message);
    const fallbackHtml =
      "<div><h1>Document Export</h1><p>The original document could not be fully converted. Please try exporting individual pages instead of the entire site.</p></div>";
    return await HTMLtoDOCX(fallbackHtml, null, {
      table: { row: { cantSplit: true } },
    });
  }
}

/**
 * Security (SEC-DOS): remove every non-overlapping `open ... close` span
 * (shortest match, like a lazy regex) in linear time. When an opener has no
 * closer after it, no later opener can have one either, so scanning stops and
 * the remainder is kept verbatim (same result as the regex, which leaves
 * unterminated openers untouched).
 */
function stripDelimitedSpans(input, open, close) {
  let result = "";
  let pos = 0;
  while (pos < input.length) {
    const start = input.indexOf(open, pos);
    if (start === -1) {
      break;
    }
    const end = input.indexOf(close, start + open.length);
    if (end === -1) {
      break;
    }
    result += input.substring(pos, start);
    pos = end + close.length;
  }
  return result + input.substring(pos);
}

/**
 * Security (SEC-DOS): linear-time equivalent of a global lazy regex shaped
 *   OPEN gap1 TOKEN1 gap2 TOKEN2 ...
 * where every gap is a lazy "anything" (`(\s|.)*?` / `[\s\S]*?` / `[^>]*`
 * before `>`), or a lazy `.*?` that cannot cross a line terminator
 * (lineBounded). Backtracking regexes of that shape are O(n^2) when many
 * openers have no closing token; here each step keeps a forward-only cache of
 * its next token occurrence so the whole scan is linear.
 *
 * Semantics match String.prototype.replace with the original regex: the
 * leftmost opener whose tokens can all be found wins, each token is its first
 * occurrence after the previous one (lazy), scanning resumes after the match,
 * and once any token has no further occurrence at all, no later opener can
 * match either, so the rest is copied verbatim.
 *
 * @param {string} input
 * @param {RegExp} openRe global regex for the opener (no unbounded parts; an
 *   occurrence must not start inside another one, which holds for every
 *   opener used here since each has a single leading anchor character/word)
 * @param {Array<{re: RegExp, lineBounded?: boolean}>} steps global regexes
 * @param {function(string, Array<{start:number,end:number}>): string} replacer
 *   receives the input and the [opener, ...tokens] spans
 */
function lazySequenceReplace(input, openRe, steps, replacer) {
  const lineTerminator = /[\n\r\u2028\u2029]/g;
  // forward-only caches: { from, start, end } is the first occurrence at or
  // after `from`; it answers any later query whose origin lies in
  // [from, start] (start === Infinity means no occurrence after `from`).
  const cache = steps.map(function () {
    return null;
  });
  let terminatorCache = null;
  function cachedFor(entry, from) {
    return entry !== null && entry.from <= from && entry.start >= from;
  }
  function nextOccurrence(i, from) {
    if (cachedFor(cache[i], from)) {
      return cache[i];
    }
    const re = steps[i].re;
    re.lastIndex = from;
    const m = re.exec(input);
    cache[i] = m
      ? { from: from, start: m.index, end: m.index + m[0].length }
      : { from: from, start: Infinity, end: Infinity };
    return cache[i];
  }
  function nextTerminator(from) {
    if (cachedFor(terminatorCache, from)) {
      return terminatorCache.start;
    }
    lineTerminator.lastIndex = from;
    const m = lineTerminator.exec(input);
    terminatorCache = { from: from, start: m ? m.index : Infinity };
    return terminatorCache.start;
  }
  let result = "";
  let copied = 0;
  let searchFrom = 0;
  while (searchFrom <= input.length) {
    openRe.lastIndex = searchFrom;
    const open = openRe.exec(input);
    if (!open) {
      break;
    }
    const spans = [{ start: open.index, end: open.index + open[0].length }];
    let cur = spans[0].end;
    let exhausted = false;
    let failed = false;
    for (let i = 0; i < steps.length; i++) {
      const hit = nextOccurrence(i, cur);
      if (hit.start === Infinity) {
        exhausted = true;
        break;
      }
      if (steps[i].lineBounded && nextTerminator(cur) < hit.start) {
        failed = true;
        break;
      }
      spans.push(hit);
      cur = hit.end;
    }
    if (exhausted) {
      break;
    }
    if (failed) {
      searchFrom = open.index + 1;
      continue;
    }
    result += input.substring(copied, open.index) + replacer(input, spans);
    copied = cur;
    // an empty match cannot happen (openers are non-empty), so always advance
    searchFrom = cur;
  }
  return result + input.substring(copied);
}

/**
 * Strip Microsoft Word generated HTML artifacts.
 * Based on the open-apis htmlScrubbers.js utility.
 */
function dropMatch() {
  return "";
}
function keepQuote() {
  return '"';
}
function stripMSWord(input) {
  if (typeof input !== "string") {
    return "";
  }
  let output = input
    .split("\n\r")
    .join("\n")
    .split("\r")
    .join("\n")
    .split("\n\n")
    .join("\n")
    .split("\n\n")
    .join("\n")
    .split("\n\n")
    .join("\n")
    .split("\n")
    .join(" ")
    .replace(/( class=")?Mso[a-zA-Z]+(")?/g, "");
  // Security (SEC-DOS): lazy regexes like /<!--(\s|.)*?-->/ and /<!\?(\s|.)*?>/
  // are O(n^2) on many unterminated openers (180 KB of `<!--` took
  // ~60 s, blocking the event loop). Same semantics, linear time.
  output = stripDelimitedSpans(output, "<!--", "-->");
  output = stripDelimitedSpans(output, "<!?", ">");
  // Security (SEC-DOS): every lazy "opener ... closer" pattern below that can
  // see many openers without a closer is routed through lazySequenceReplace
  // (linear) instead of a backtracking regex. Comments name the original.
  // was: /<(\/)*(meta|link|...|v:)(\s|.)*?>/gim -> ''
  output = lazySequenceReplace(
    output,
    /<(\/)*(meta|link|title|html|head|body|font|br|\\\\?xml:|xml|st1:|o:|w:|m:|v:)/gi,
    [{ re: />/g }],
    dropMatch,
  );
  // was: /<span[^>]*>([\s\S]*?)<\/span>/gim -> '$1'
  output = lazySequenceReplace(
    output,
    /<span/gi,
    [{ re: />/g }, { re: /<\/span>/gi }],
    function (str, spans) {
      return str.substring(spans[1].end, spans[2].start);
    },
  );
  const badTags = [
    "style",
    "script",
    "applet",
    "embed",
    "noframes",
    "noscript",
  ];
  for (let i in badTags) {
    // was: new RegExp('<' + tag + '(s|.)*?' + tag + '(.*?)>', 'gim') -> ''
    // ((s|.) and . both stop at line terminators)
    output = lazySequenceReplace(
      output,
      new RegExp("<" + badTags[i], "gi"),
      [
        { re: new RegExp(badTags[i], "gi"), lineBounded: true },
        { re: />/g, lineBounded: true },
      ],
      dropMatch,
    );
  }
  output = output.replace(/ style='[^']*'/gim, "");
  output = output.replace(/ style="[^"]*"/gim, "");
  output = output.replace(/ face="[^"]*"/gim, "");
  output = output.replace(/ align=.*? /g, "");
  output = output.replace(/ start='.*?'/g, "");
  // was: /line-height:.*?\"/g -> '"' and /line-height:.*?;/g -> ''
  output = lazySequenceReplace(
    output,
    /line-height:/g,
    [{ re: /"/g, lineBounded: true }],
    keepQuote,
  );
  output = lazySequenceReplace(
    output,
    /line-height:/g,
    [{ re: /;/g, lineBounded: true }],
    dropMatch,
  );
  output = output.replace(/font-weight:normal;/g, "");
  output = output.replace(/text-decoration:none;/g, "");
  // was: /margin-.*?:.*?\"/g -> '"' and /margin-.*?:.*?;/g -> ''
  output = lazySequenceReplace(
    output,
    /margin-/g,
    [
      { re: /:/g, lineBounded: true },
      { re: /"/g, lineBounded: true },
    ],
    keepQuote,
  );
  output = lazySequenceReplace(
    output,
    /margin-/g,
    [
      { re: /:/g, lineBounded: true },
      { re: /;/g, lineBounded: true },
    ],
    dropMatch,
  );
  output = output.replace(/ style=""/g, "");
  output = output.replace(/ id="[^"]*"/gim, "");
  output = output.replace(/ dir="[^"]*"/gim, "");
  output = output.replace(/ role="[^"]*"/gim, "");
  output = output.replace(/ contenteditable="[^"]*"/gim, "");
  // was: / data-(\s|.)*?\"(\s|.)*?\"/gim -> ''
  output = lazySequenceReplace(
    output,
    / data-/gi,
    [{ re: /"/g }, { re: /"/g }],
    dropMatch,
  );
  output = output.replace(/ class="[^"]*"/gim, "");
  output = output.replace(/<pstyle/gm, "<p style");
  output = output.replace(/<a name="_GoBack"><\/a>/gm, "");
  output = output.replace(/&nbsp;/gm, " ");
  output = output.replace(/<section>/gm, "<p>");
  output = output.replace(/<\/section>/gm, "</p>");
  output = output.replace(/<p><p>/gm, "<p>");
  output = output.replace(/<p><p>/gm, "<p>");
  output = output.replace(/<\/p><\/p>/gm, "</p>");
  output = output.replace(/<\/p><\/p>/gm, "</p>");
  output = output.replace(/<br \/>/gm, "<br/>");
  output = output.replace(/<p><br \/><b>/gm, "<p><b>");
  output = output.replace(/<\/p><br \/><\/b>/gm, "</p></b>");
  output = output.replace(/<b><p>/gm, "<p>");
  output = output.replace(/<\/p><\/b>/gm, "</p>");
  output = output.replace(/<b>/gm, "<strong>");
  output = output.replace(/<\/b>/gm, "</strong>");
  output = lazySequenceReplace(
    output,
    /<p style="/g,
    [{ re: /">/g, lineBounded: true }],
    function () {
      return "<p>";
    },
  );
  output = lazySequenceReplace(
    output,
    /<ul style="/g,
    [{ re: /">/g, lineBounded: true }],
    function () {
      return "<ul>";
    },
  );
  output = lazySequenceReplace(
    output,
    /<ol style="/g,
    [{ re: /">/g, lineBounded: true }],
    function () {
      return "<ol>";
    },
  );
  output = lazySequenceReplace(
    output,
    /<li style="/g,
    [{ re: /">/g, lineBounded: true }],
    function () {
      return "<li>";
    },
  );
  output = lazySequenceReplace(
    output,
    /<td style="/g,
    [{ re: /">/g, lineBounded: true }],
    function () {
      return "<td>";
    },
  );
  output = lazySequenceReplace(
    output,
    /<tr style="/g,
    [{ re: /">/g, lineBounded: true }],
    function () {
      return "<tr>";
    },
  );
  output = output.replace(/<li><p>/gm, "<li>");
  output = output.replace(/<\/p><\/li>/gm, "</li>");
  output = output.replace(/<b><ul>/gm, "<ul>");
  output = output.replace(/<\/ul><\/b>/gm, "</ul>");
  output = output.replace(/<b><ol>/gm, "<ol>");
  output = output.replace(/<\/ol><\/b>/gm, "</ol>");
  output = output.replace(/<span><p>/gm, "<p>");
  output = output.replace(/<\/p><\/span>/gm, "</p>");
  output = output.replace(/<p>(\s*)<\/p>/gm, " ");
  output = output.replace(/<p><\/p>/gm, "");
  output = output.replace(/<p>&nbsp;<\/p>/gm, " ");
  output = output.replace(/<p><br\/><\/p>/gm, "");
  output = output.replace(/<p><br><\/p>/gm, "");
  output = output.replace(/<\/p>(\s*)<p>/gm, "</p><p>");
  output = output.replace(/ data-hax-ray="[^"]*"/gim, "");
  output = output.replace(/ class=""/gim, "");
  output = output.replace(/ class="hax-active"/gim, "");
  output = output.replace(/ contenteditable="[^"]*"/gim, "");
  output = output.replace(/ t="[^"]*"/gim, "");
  for (let j in badTags) {
    let emptyTagRemove = new RegExp(
      "<" + badTags[j] + "></" + badTags[j] + ">",
      "gi",
    );
    output = output.replace(emptyTagRemove, "");
  }
  output = output.trim();
  return output;
}

/**
 * Validate that a string is a valid URL.
 */
function validURL(str) {
  let url;
  try {
    url = new URL(str);
  } catch {
    return false;
  }
  return url.protocol === "http:" || url.protocol === "https:";
}

// hosts whose links become <video-player> elements
const VIDEO_HOSTS = [
  "youtube.com",
  "youtu.be",
  "youtube-nocookie.com",
  "vimeo.com",
];

const CUSTOM_ELEMENT_NAME_RE = /^[a-z][a-z0-9._-]*-[a-z0-9._-]*$/;

function escapeHTMLText(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Convert an element from parsed mammoth HTML into a single HTML string.
 * This replaces tabs, supports single-line video player calls, and handles
 * placeholder conventions.
 */
function htmlFromEl(el) {
  let textValue = el.innerText.trim();
  if (
    validURL(textValue) &&
    (urlHostMatches(textValue, VIDEO_HOSTS) ||
      textValue.toLowerCase().includes(".mp4"))
  ) {
    return `<video-player source="${escapeHTMLAttribute(textValue)}"></video-player>`;
  } else if (
    validURL(textValue) &&
    (textValue.toLowerCase().includes(".jpg") ||
      textValue.toLowerCase().includes(".jpeg") ||
      textValue.toLowerCase().includes(".png") ||
      textValue.toLowerCase().includes(".webp"))
  ) {
    return `<img src="${escapeHTMLAttribute(textValue)}" loading="lazy" decoding="async" fetchpriority="high" alt="" />`;
  } else if (validURL(textValue) && textValue.toLowerCase().includes(".gif")) {
    return `<a11y-gif-player src="${escapeHTMLAttribute(textValue)}" style="width: 300px;">
      <simple-img width="300" src="${escapeHTMLAttribute(textValue)}"></simple-img>
    </a11y-gif-player>`;
  }
  // audio (mp3 / wav / ogg / m4a / flac / aac / mid / midi)
  else if (
    validURL(textValue) &&
    (textValue.toLowerCase().includes(".mp3") ||
      textValue.toLowerCase().includes(".wav") ||
      textValue.toLowerCase().includes(".ogg") ||
      textValue.toLowerCase().includes(".m4a") ||
      textValue.toLowerCase().includes(".flac") ||
      textValue.toLowerCase().includes(".aac") ||
      textValue.toLowerCase().includes(".mid") ||
      textValue.toLowerCase().includes(".midi"))
  ) {
    return `<audio-player source="${escapeHTMLAttribute(textValue)}"></audio-player>`;
  }
  // pdf
  else if (validURL(textValue) && textValue.toLowerCase().includes(".pdf")) {
    return `<pdf-browser-viewer file="${escapeHTMLAttribute(textValue)}" width="100%"></pdf-browser-viewer>`;
  } else if (textValue.startsWith("[") && textValue.endsWith("]")) {
    let tmp = textValue.split(":");
    if (tmp.length > 1) {
      let type = tmp.shift().replace(/^\[/, "");
      let text = tmp.join(":").replace(/\]$/, "").trim();
      switch (type) {
        case "math":
        case "mathjax":
          return `<lrn-math>${escapeHTMLText(text)}</lrn-math>`;
        case "video":
        case "audio":
        case "document":
        case "text":
        case "image":
          return `<place-holder type="${type}" text="${escapeHTMLAttribute(text)}"></place-holder>`;
      }
    }
    textValue = textValue.replace(/[[\]]/g, "").trim();
    if (
      validURL(textValue) &&
      (urlHostMatches(textValue, VIDEO_HOSTS.concat(["twitch.tv"])) ||
        textValue.toLowerCase().includes(".mp4"))
    ) {
      return `<video-player source="${escapeHTMLAttribute(textValue)}"></video-player>`;
    } else if (
      validURL(textValue) &&
      (textValue.toLowerCase().includes(".jpg") ||
        textValue.toLowerCase().includes(".jpeg") ||
        textValue.toLowerCase().includes(".png") ||
        textValue.toLowerCase().includes(".webp"))
    ) {
      return `<img src="${escapeHTMLAttribute(textValue)}" loading="lazy" decoding="async" fetchpriority="high" alt="" />`;
    } else if (
      validURL(textValue) &&
      textValue.toLowerCase().includes(".gif")
    ) {
      return `<a11y-gif-player src="${escapeHTMLAttribute(textValue)}" style="width: 300px;">
        <simple-img width="300" src="${escapeHTMLAttribute(textValue)}"></simple-img>
      </a11y-gif-player>`;
    }
    // audio (mp3 / wav / ogg / m4a / flac / aac / mid / midi)
    else if (
      validURL(textValue) &&
      (textValue.toLowerCase().includes(".mp3") ||
        textValue.toLowerCase().includes(".wav") ||
        textValue.toLowerCase().includes(".ogg") ||
        textValue.toLowerCase().includes(".m4a") ||
        textValue.toLowerCase().includes(".flac") ||
        textValue.toLowerCase().includes(".aac") ||
        textValue.toLowerCase().includes(".mid") ||
        textValue.toLowerCase().includes(".midi"))
    ) {
      return `<audio-player source="${escapeHTMLAttribute(textValue)}"></audio-player>`;
    }
    // pdf
    else if (validURL(textValue) && textValue.toLowerCase().includes(".pdf")) {
      return `<pdf-browser-viewer file="${escapeHTMLAttribute(textValue)}" width="100%"></pdf-browser-viewer>`;
    } else {
      return `<place-holder type="text" text="${escapeHTMLAttribute(textValue)}"></place-holder>`;
    }
  } else if (textValue.startsWith("!") && textValue.includes("-")) {
    let tag = textValue.replace("!", "").trim();
    // only emit well-formed custom element names; anything else could inject
    // attributes or markup into the generated page
    if (CUSTOM_ELEMENT_NAME_RE.test(tag)) {
      return `<${tag}></${tag}>`;
    }
  }
  let content = el.outerHTML
    .replace(/\t/g, "")
    .trim()
    .replace(/\[math:(.*?)\]/g, "<lrn-math>$1</lrn-math>");
  return content;
}

/**
 * Process the raw HTML from mammoth, walking the wrapper children and
 * converting each element into an HTML string.
 */
function processDocxHtml(html) {
  const doc = parse(`<div id="docx-import-wrapper">${html}</div>`);
  const wrapper = doc.querySelector("#docx-import-wrapper");
  if (!wrapper) {
    return html;
  }
  let content = "";
  for (const child of wrapper.childNodes) {
    if (child && child.tagName) {
      content += htmlFromEl(child);
    }
  }
  return content !== "" ? content : html;
}

const fs = require("fs");

function findChromeExecutable() {
  const envPath = process.env.PUPPETEER_EXECUTABLE_PATH;
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }
  const candidates = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Convert HTML string to a PDF Buffer using puppeteer-core.
 * Requires Chrome/Chromium to be installed on the host.
 */
// Print stylesheet for PDF exports. The export HTML is sanitized (no <style>,
// no theme web components, JS disabled), so without this Chrome falls back to
// ~8pt Times and prints images at their natural size. A tall photo then
// overflows the page and Chrome repeats the same image object on two pages,
// which a later PDF import extracts as two images. Injected after sanitizing
// because it is ours, not user content.
const PDF_EXPORT_PRINT_CSS = [
  "@page { size: A4; margin: 18mm 16mm; }",
  "html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }",
  "body { margin: 0; color: #1f2328; font-family: 'Helvetica Neue', Helvetica, Arial, 'Liberation Sans', 'Nimbus Sans', 'DejaVu Sans', sans-serif; font-size: 11.5pt; line-height: 1.55; }",
  "h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 1.2em 0 0.45em; break-after: avoid; page-break-after: avoid; }",
  "h1 { font-size: 22pt; } h2 { font-size: 17pt; } h3 { font-size: 14pt; } h4 { font-size: 12.5pt; } h5, h6 { font-size: 11.5pt; }",
  "body > :first-child, h1:first-child { margin-top: 0; }",
  "p, ul, ol, dl, blockquote, pre, table, figure { margin: 0 0 0.8em; }",
  "p, li { orphans: 3; widows: 3; }",
  "ul, ol { padding-left: 1.4em; } li { margin: 0.2em 0; }",
  "a { color: #0b5cad; text-decoration: underline; }",
  // keep every image on one page: never wider than the column, never taller
  // than half an A4 content area, scaled proportionally and centred
  "img, svg, video, canvas { display: block; max-width: 100%; max-height: 130mm; width: auto; height: auto; object-fit: contain; margin: 0.6em auto; break-inside: avoid; page-break-inside: avoid; }",
  "figure { break-inside: avoid; page-break-inside: avoid; text-align: center; } figcaption { font-size: 9.5pt; color: #57606a; margin-top: 0.3em; }",
  "blockquote { margin-left: 0; padding: 0.2em 0 0.2em 1em; border-left: 3px solid #d0d7de; color: #424a53; }",
  "pre, code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace; font-size: 9.5pt; }",
  "pre { white-space: pre-wrap; padding: 0.6em 0.8em; background: #f6f8fa; border-radius: 4px; break-inside: avoid; }",
  "table { border-collapse: collapse; width: 100%; font-size: 10pt; } th, td { border: 1px solid #d0d7de; padding: 4px 8px; text-align: left; vertical-align: top; } thead { display: table-header-group; } tr { break-inside: avoid; }",
  "hr { border: 0; border-top: 1px solid #d0d7de; margin: 1.2em 0; }",
].join("\n");

/**
 * Put the export print stylesheet in the document head (creating one when
 * the sanitized markup has none).
 */
function withPdfExportStyles(html) {
  const styleTag = `<style>${PDF_EXPORT_PRINT_CSS}</style>`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => `${m}${styleTag}`);
  }
  return `<head>${styleTag}</head>${html}`;
}

async function htmlToPdfBuffer(html, base = "/", imageOptions) {
  const puppeteer = require("puppeteer-core");
  const executablePath = findChromeExecutable();
  if (!executablePath) {
    throw new Error(
      "No Chrome/Chromium executable found. Install Chrome or set PUPPETEER_EXECUTABLE_PATH.",
    );
  }
  let sanitized = sanitizeUntrustedHtml(String(html || ""));
  if (!sanitized) {
    sanitized = "<p>No content available</p>";
  }
  // Security (SEC-SSRF): inline every image before Chrome sees the document
  // (local site files / safeFetch with a byte cap / dropped). Without site
  // context (system convert route) relative srcs resolve against an absolute
  // http(s) base and go through safeFetch too.
  const resolvedImageOptions = imageOptions
    ? Object.assign({}, imageOptions)
    : {
        remoteBaseUrl: /^https?:\/\//i.test(String(base || ""))
          ? String(base)
          : null,
      };
  resolvedImageOptions.output = "data-uri";
  // Chrome renders <img> SVG without script execution; DOCX/EPUB drop SVG
  resolvedImageOptions.allowSvg = true;
  try {
    sanitized = await resolveExportImages(sanitized, resolvedImageOptions);
  } catch {
    sanitized = sanitized.replace(/<img(?![a-z0-9_:.-])[^>]*(?:>|$)/gi, "");
  }
  let browser = null;
  try {
    // Security (SEC-EXEC): enable Chromium's OS-level sandbox when not running as
    // root. --no-sandbox is only required for containerized/CI runs as root
    // where the setuid sandbox cannot engage; production should run Chrome as
    // a non-root user so the sandbox is active. Keeping the root branch
    // preserves existing CI/E2E behavior unchanged.
    var launchArgs = [];
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      launchArgs.push("--no-sandbox", "--disable-setuid-sandbox");
    }
    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      args: launchArgs,
    });
    const page = await browser.newPage();
    // Security: the sanitized markup never needs script; belt and braces
    // against anything the sanitizer could miss.
    await page.setJavaScriptEnabled(false);
    // Security (SEC-SSRF): belt and braces — images are already inlined, so
    // abort every request that is not data:/about: (CSS url(), <link>,
    // <object>, fonts, anything the inlining pass did not cover).
    await installPdfRequestFilter(page);
    if (base && base !== "/") {
      // Security (SEC-SANITIZE): full HTML-attribute escape as defense-in-depth even
      // though the route validates base as a URL. Escaping &, ", <, > ensures
      // the value can never break out of the double-quoted href attribute.
      var escapedBase = base
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      const baseTag = `<base href="${escapedBase}" />`;
      sanitized = sanitized.replace(/<head>/i, `<head>${baseTag}`);
      if (!sanitized.includes("<head>")) {
        sanitized = `<head>${baseTag}</head>${sanitized}`;
      }
    }
    sanitized = withPdfExportStyles(sanitized);
    // Wait for network to be idle (inlined images decoded) before printing.
    await page.setContent(sanitized, {
      waitUntil: "networkidle0",
      timeout: 30000,
    });
    const pdfBuffer = await page.pdf({
      format: "A4",
      printBackground: true,
      // margins come from the @page rule in PDF_EXPORT_PRINT_CSS
      preferCSSPageSize: true,
    });
    return Buffer.from(pdfBuffer);
  } finally {
    if (browser) {
      await browser.close();
    }
  }
}

/**
 * Sanitize untrusted HTML (uploaded files, remote URLs) before it is parsed
 * into page content. Delegates to the shared DOMPurify-based allowlist
 * sanitizer used for stored content (nested tags, event handlers and
 * script-capable URL schemes are all handled there); a regex blacklist cannot
 * do this safely.
 */
function sanitizeUntrustedHtml(html) {
  if (typeof html !== "string") {
    return "";
  }
  // imports never need embedded frames or comments (an exported document
  // can carry hidden notes in comments), so drop them on top of the storage
  // policy. Mirrors haxcms-php SanitizeContent::sanitizeUntrustedHTML.
  return sanitizeHTMLForStorage(html.replace(/\x00/g, ""), {
    forbidTags: ["iframe"],
    dropComments: true,
  }).trim();
}

module.exports = {
  PDF_EXPORT_PRINT_CSS,
  withPdfExportStyles,
  stripMSWord,
  stripDelimitedSpans,
  lazySequenceReplace,
  validURL,
  htmlFromEl,
  processDocxHtml,
  convertHtmlToDocxBuffer,
  htmlToPdfBuffer,
  findChromeExecutable,
  sanitizeUntrustedHtml,
};
