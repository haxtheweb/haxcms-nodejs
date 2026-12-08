"use strict";

// The Future Traveler frame around a tutorial clip (haxtheweb/issues#3474):
// a title card in the era's palette, then a caption bar along the bottom
// that says what is happening. Both are drawn over the page, outside the
// editor, so the editor itself stays the real, unstyled system. Nothing is
// spoken: captions are written, and the same text ships as WebVTT.

// Put the frame into the page. Runs in the browser; `frame` is plain data.
function installFrame(frame) {
  const old = document.getElementById("hax-tutorial-frame");
  if (old) {
    old.remove();
  }
  const root = document.createElement("div");
  root.id = "hax-tutorial-frame";
  // the recording sees it, assistive technology and clicks don't
  root.setAttribute("aria-hidden", "true");
  root.style.cssText =
    "position:fixed;inset:0;pointer-events:none;z-index:2147483647;" +
    "font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;";

  const p = frame.palette;
  const card = document.createElement("div");
  card.id = "hax-tutorial-card";
  card.style.cssText =
    "position:absolute;inset:0;display:flex;flex-direction:column;" +
    "justify-content:center;align-items:flex-start;gap:16px;padding:0 10%;" +
    "background:" +
    p.bg +
    ";color:" +
    p.ink +
    ";" +
    "border:12px solid " +
    p.accent +
    ";box-sizing:border-box;" +
    "transition:opacity 400ms ease;";
  const era = document.createElement("div");
  era.textContent = frame.eraLabel + " · " + frame.eraWhen;
  era.style.cssText =
    "font-size:22px;letter-spacing:0.08em;text-transform:uppercase;" +
    "font-weight:600;color:" +
    p.accent +
    ";";
  const title = document.createElement("div");
  title.textContent = frame.title;
  title.style.cssText = "font-size:56px;font-weight:800;line-height:1.1;";
  const phrase = document.createElement("div");
  phrase.textContent = frame.phrase;
  phrase.style.cssText = "font-size:26px;font-style:italic;max-width:40ch;";
  const mark = document.createElement("div");
  mark.textContent = "HAX · Future Traveler";
  mark.style.cssText =
    "position:absolute;bottom:28px;right:40px;font-size:18px;" +
    "font-weight:700;color:" +
    p.glow +
    ";";
  card.append(era, title, phrase, mark);

  const bar = document.createElement("div");
  bar.id = "hax-tutorial-caption";
  bar.style.cssText =
    "position:absolute;left:50%;bottom:24px;transform:translateX(-50%);" +
    "max-width:80%;padding:10px 20px;border-radius:6px;" +
    "background:" +
    p.ink +
    ";color:" +
    p.bg +
    ";" +
    "border-left:8px solid " +
    p.accent +
    ";" +
    "font-size:24px;font-weight:600;line-height:1.3;" +
    "box-shadow:0 4px 16px rgba(0,0,0,0.35);opacity:0;" +
    "transition:opacity 200ms ease;";

  root.append(card, bar);
  document.documentElement.appendChild(root);
}

function hideCard() {
  const card = document.getElementById("hax-tutorial-card");
  if (card) {
    card.style.opacity = "0";
  }
}

function showCaption(text) {
  const bar = document.getElementById("hax-tutorial-caption");
  if (bar) {
    bar.textContent = text;
    bar.style.opacity = text ? "1" : "0";
  }
}

module.exports = { installFrame, hideCard, showCaption };
