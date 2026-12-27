"use strict";
// haxtheweb/issues#3560: each repeated stylesheet of a drawn page once.
const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const {
  SHARED_STYLE_SCRIPT,
  SHARED_STYLE_TAG,
  shareDrawnStyles,
} = require("../../src/lib/sharedStyles.js");

const CSS = ":host{color:red}" + "/*" + "c".repeat(1200) + "*/";
const STYLE = "<style>" + CSS + "</style>";
const root = (inner) =>
  '<x-a><template shadowroot="open" shadowrootmode="open">' +
  inner +
  "</template>light</x-a>";
const unchanged = (html) => {
  const shared = shareDrawnStyles(html, "/");
  assert.equal(shared.html, html);
  assert.equal(shared.files.length, 0);
};
// the page as it was: placeholders back to the style they stand for
const restored = (html) =>
  html
    .replace(
      /<haxcms-ssr-style hidden n="0">(<style>[^<]*<\/style>)<\/haxcms-ssr-style>/g,
      "$1",
    )
    .replace(
      /<haxcms-ssr-style hidden n="0"><noscript><link [^>]*><\/noscript><\/haxcms-ssr-style>/g,
      STYLE,
    );

test("the first copy keeps the sheet, later ones a placeholder; the rest is byte for byte", () => {
  const html =
    root("<p>one</p>" + STYLE) +
    root(STYLE + "<p a='>'>two</p>") +
    root(
      "<x-b><template shadowrootmode=open><!--lit-->" +
        STYLE +
        "</template></x-b>",
    );
  const shared = shareDrawnStyles(html, "../");
  assert.equal(shared.html.split(CSS).length - 1, 1);
  assert.equal(shared.html.split("<" + SHARED_STYLE_TAG).length - 1, 3);
  assert.equal(restored(shared.html), html);
  assert.equal(shared.files.length, 1);
  assert.equal(shared.files[0].html, CSS);
  assert.deepEqual(shared.links, ["../" + shared.files[0].path]);
});

test("sheets that are small, single or have attributes stay", () => {
  unchanged(root(STYLE));
  unchanged(root("<style>a{}</style>") + root("<style>a{}</style>"));
  const attr = '<style media="print">' + CSS + "</style>";
  unchanged(root(attr) + root(attr));
});

test("a style outside a shadow root, or in an inert template, stays", () => {
  unchanged(STYLE + STYLE);
  const inert = "<template>" + STYLE + "</template>";
  unchanged(inert + inert);
  unchanged(root(inert) + root(inert));
  const nested =
    '<template><x-c><template shadowrootmode="open">' +
    STYLE +
    "</template></x-c></template>";
  unchanged(nested + nested);
});

test("a style in the middle of a root (an svg, a table) stays", () => {
  const svg = "<svg>" + STYLE + "</svg>";
  unchanged(root(svg) + root(svg));
  const mid = "<b>a</b>" + STYLE + "<b>b</b>";
  unchanged(root(mid) + root(mid));
});

test("a sheet whose addresses would change in a file stays inline", () => {
  for (const rule of [
    "a{background:url(./x.png)}",
    "a{background:url( 'x.png' )}",
    "a{filter:url(#f)}",
    "@import 'x.css';",
  ]) {
    const style = "<style>" + rule + CSS + "</style>";
    unchanged(root(style) + root(style));
  }
  for (const rule of [
    "a{background:url(https://x.y/z.png)}",
    'a{background:url("data:image/png;base64,AA")}',
  ]) {
    const style = "<style>" + rule + CSS + "</style>";
    assert.equal(shareDrawnStyles(root(style) + root(style)).files.length, 1);
  }
});

test("tags inside scripts, comments and attributes are not read as tags", () => {
  const noise =
    '<script>var t="<template>"</script><!-- <template> --><i title="<template>"></i>';
  const shared = shareDrawnStyles(noise + root(STYLE) + root(STYLE));
  assert.equal(shared.files.length, 1);
  assert.ok(shared.html.startsWith(noise));
});

test("broken markup comes back as it is or shares nothing past the break", () => {
  unchanged('<x-a><template shadowrootmode="open"><style>' + CSS);
  unchanged("<!-- " + root(STYLE) + root(STYLE));
  unchanged("</template></template>");
  assert.equal(shareDrawnStyles(null).html, null);
});

test("the head script puts the first copy's style where each later placeholder is", () => {
  const { window } = new JSDOM(
    "<!doctype html><head>" + SHARED_STYLE_SCRIPT + "</head><body></body>",
    { runScripts: "dangerously" },
  );
  const { document } = window;
  // jsdom's parser doesn't run connectedCallback at each tag as browsers do
  const add = (id, inner) => {
    const div = document.createElement("div");
    div.id = id;
    div.innerHTML = inner;
    document.body.appendChild(div);
  };
  add(
    "a",
    '<haxcms-ssr-style hidden n="0"><style>i{}</style></haxcms-ssr-style>',
  );
  add(
    "b",
    '<b></b><haxcms-ssr-style hidden n="0"><noscript>x</noscript></haxcms-ssr-style><u></u>',
  );
  assert.equal(
    document.getElementById("b").innerHTML,
    "<b></b><style>i{}</style><u></u>",
  );
  assert.ok(document.querySelector("#a haxcms-ssr-style style"));
});
