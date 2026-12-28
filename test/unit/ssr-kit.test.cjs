"use strict";

// Covers src/lib/ssr: the inert browser surface, the skip list, and renderTag
// with injected lit pieces (no lit or @lit-labs/ssr needed).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const kit = () =>
  import(
    pathToFileURL(path.join(__dirname, "../../src/lib/ssr/index.mjs")).href
  );

// a lit stand-in: html() records its strings and values, render() yields them joined
const fakeLit = (chunks) => ({
  html: (strings, ...values) => ({ strings: [...strings], values }),
  render: (template) => (chunks ? chunks : [template.strings.join("|")]),
});

function withElements(map, fn) {
  const saved = globalThis.customElements;
  globalThis.customElements = { get: (tag) => map[tag] };
  return Promise.resolve(fn()).finally(() => {
    globalThis.customElements = saved;
  });
}

test("installInertDom adds the browser surface Lit SSR's shim lacks", async () => {
  const { installInertDom } = await kit();
  class FakeElement {}
  const target = {
    HTMLElement: FakeElement,
    document: { querySelector: () => "kept" },
  };
  installInertDom(target);
  assert.equal(target["window"], target);
  assert.equal(typeof target.addEventListener, "function");
  assert.equal(target.matchMedia("x").matches, false);
  assert.equal(target.document.querySelector(), "kept");
  assert.equal(target.document.body, undefined);
  assert.equal(new FakeElement().querySelector("a"), null);
  // <html> is an element of the inert kind; one already there is kept
  assert.ok(target.document.documentElement instanceof FakeElement);
  assert.equal(target.document.documentElement.closest("x"), null);
  const own = {};
  const withHtml = {
    HTMLElement: FakeElement,
    document: { documentElement: own },
  };
  installInertDom(withHtml);
  assert.equal(withHtml.document.documentElement, own);
});

test("installInertDom gives elements inert children, classes and styles", async () => {
  const { installInertDom } = await kit();
  class FakeElement {}
  installInertDom({ HTMLElement: FakeElement });
  const el = new FakeElement();
  assert.deepEqual([...el.children], []);
  assert.equal(el.firstChild, null);
  el.classList.add("x");
  el.style.setProperty("--a", "b");
  el.style = "ignored";
  assert.equal(el.style.getPropertyValue("--a"), "");
});

test("installInertDom builds registered classes from document.createElement and aliases self", async () => {
  const { installInertDom } = await kit();
  class Registered {}
  const target = {
    HTMLElement: class {},
    customElements: {
      get: (tag) => (tag === "x-known" ? Registered : undefined),
    },
    document: { createElement: (tag) => ({ plain: tag }) },
  };
  installInertDom(target);
  assert.equal(target.self, target);
  assert.ok(target.document.createElement("X-Known") instanceof Registered);
  assert.deepEqual(target.document.createElement("x-other"), {
    plain: "x-other",
  });
});

test("ssrSkipReason covers the known elements and the static opt-out", async () => {
  const { ssrSkipReason, SSR_SKIP } = await kit();
  assert.ok(ssrSkipReason("model-viewer"));
  assert.ok(ssrSkipReason("midi-player"));
  assert.equal(ssrSkipReason("x-plain"), null);
  assert.equal(ssrSkipReason("x-own", { ssr: false }), "marked ssr = false");
  assert.equal(
    ssrSkipReason("x-own", { ssr: false, ssrSkipReason: "needs canvas" }),
    "needs canvas",
  );
  assert.equal(ssrSkipReason("toString"), null);
  assert.ok(Object.keys(SSR_SKIP).length >= 2);
});

test("buildTemplate binds demo properties and content", async () => {
  const { buildTemplate } = await kit();
  const t = buildTemplate(fakeLit().html, "x-a", {
    properties: { a: 1, "bad-key": 2, b: [3] },
    content: "<p>hi</p>",
  });
  assert.deepEqual(t.values, [1, [3]]);
  assert.equal(t.strings.join("|"), "<x-a .a=| .b=|><p>hi</p></x-a>");
});

test("collectCapped stops at the cap and flags it", async () => {
  const { collectCapped } = await kit();
  const small = await collectCapped(["ab", Promise.resolve("cd")], 10);
  assert.deepEqual(small, { html: "abcd", truncated: false });
  const big = await collectCapped(["aaaa", "bbbb", "cccc"], 6);
  assert.equal(big.truncated, true);
  assert.equal(big.html, "aaaabbbb");
});

test("hasContent ignores styles and the shadow-root wrapper", async () => {
  const { hasContent } = await kit();
  const shadow = (inner) =>
    `<x-a><template shadowroot="open"><style>p{}</style>${inner}</template></x-a>`;
  assert.equal(hasContent(shadow("<!--lit-part-->"), "x-a"), false);
  assert.equal(hasContent(shadow("<p>hi</p>"), "x-a"), true);
  assert.equal(hasContent(shadow("<img src=a>"), "x-a"), true);
});

test("hasContent skips comments, style, script and template tags in one pass", async () => {
  const { hasContent } = await kit();
  const shadow = (inner) =>
    `<x-a><template shadowroot="open">${inner}</template></x-a>`;
  assert.equal(hasContent(shadow("<!-- <p>x</p> -->"), "x-a"), false);
  assert.equal(hasContent(shadow("<!-- a --!>"), "x-a"), false);
  assert.equal(hasContent(shadow("<STYLE media=x>p{}</STYLE >"), "x-a"), false);
  assert.equal(hasContent(shadow("<script>if(a<b){}</script>"), "x-a"), false);
  assert.equal(hasContent(shadow("<style>p{}</style><p>hi</p>"), "x-a"), true);
  // text next to a stripped span is not spliced into a stripped construct
  assert.equal(hasContent(shadow("<sty<style></style>le>"), "x-a"), true);
  assert.equal(hasContent(shadow("a < b"), "x-a"), true);
  assert.equal(hasContent("", "x-a"), false);
});

test("fallbackMarkup keeps the host tag and drops the shadow root", async () => {
  const { fallbackMarkup } = await kit();
  const out = fallbackMarkup(
    '<!--lit-part--><x-a size="2"><template shadowroot="open"></template></x-a>',
    "x-a",
    "<p>fallback</p>",
  );
  assert.equal(out, '<x-a size="2"><p>fallback</p></x-a>');
  assert.equal(fallbackMarkup("<div></div>", "x-a", "<p>f</p>"), null);
});

test("renderTag skips known elements without rendering", async () => {
  const { renderTag } = await kit();
  let rendered = false;
  const lit = {
    html: () => ({}),
    render: () => {
      rendered = true;
      return [];
    },
  };
  const r = await withElements({}, () => renderTag(lit, "model-viewer"));
  assert.ok(r.skipped);
  assert.equal(rendered, false);
});

test("renderTag uses the haxHooks fallback only when the render is empty", async () => {
  const { renderTag } = await kit();
  class Hooked {
    haxHooks() {
      return { progressiveEnhancement: "enhance" };
    }
    enhance(el) {
      return `<p>${el.title}</p>`;
    }
  }
  const empty = fakeLit([
    '<x-h><template shadowroot="open"><style>a{}</style></template></x-h>',
  ]);
  const a = await withElements({ "x-h": Hooked }, () =>
    renderTag(empty, "x-h", { properties: { title: "T" } }),
  );
  assert.equal(a.usedFallback, true);
  assert.equal(a.html, "<x-h><p>T</p></x-h>");

  const full = fakeLit([
    '<x-h><template shadowroot="open"><p>real</p></template></x-h>',
  ]);
  const b = await withElements({ "x-h": Hooked }, () =>
    renderTag(full, "x-h", { properties: { title: "T" } }),
  );
  assert.equal(b.usedFallback, false);
  assert.match(b.html, /real/);
  assert.equal(b.progressive, "<p>T</p>");
});

test("renderTag can prepend the primitive stylesheet", async () => {
  const { renderTag, SSR_PRIMITIVE_CSS } = await kit();
  const lit = fakeLit([
    "<x-p><template shadowroot=open><p>x</p></template></x-p>",
  ]);
  const r = await withElements({}, () =>
    renderTag(lit, "x-p", {}, { primitives: true }),
  );
  assert.ok(r.html.startsWith("<style data-ssr-primitives>"));
  assert.ok(r.html.includes(SSR_PRIMITIVE_CSS));
  assert.ok(SSR_PRIMITIVE_CSS.length > 500);
});

test("globalCss puts the primitives first, then the design system's styles", async () => {
  const { globalCss, cssTextOf, SSR_PRIMITIVE_CSS } = await kit();
  // lit CSSResults, strings and nested arrays, the shapes a styles getter returns
  const styles = [
    { cssText: ":root {\n  --x-a: 1px; /* note */\n}\n" },
    [":host { --x-b: 2px }", [{ cssText: "p{margin:0}" }]],
    null,
    42,
  ];
  assert.equal(
    cssTextOf(styles),
    ":root {\n  --x-a: 1px; /* note */\n}\n:host { --x-b: 2px }p{margin:0}",
  );
  const css = globalCss(styles);
  assert.ok(css.startsWith(SSR_PRIMITIVE_CSS));
  assert.equal(
    css.slice(SSR_PRIMITIVE_CSS.length),
    ":root { --x-a: 1px; } :host { --x-b: 2px }p{margin:0}",
  );
  assert.equal(
    globalCss(styles, { primitives: false }).startsWith(":root"),
    true,
  );
  assert.equal(
    globalCss("a { b: c }  /* d */", { primitives: false, compact: false }),
    "a { b: c }  /* d */",
  );
  assert.equal(globalCss(), SSR_PRIMITIVE_CSS);
});

test("compactCss leaves quoted strings alone", async () => {
  const { compactCss } = await kit();
  assert.equal(
    compactCss(
      `a::before { content: "  /* kept */  "; }\n\n/* gone */ b { c: 'd  \\' e' }`,
    ),
    `a::before { content: "  /* kept */  "; } b { c: 'd  \\' e' }`,
  );
  assert.equal(compactCss("a{b:c} /* never closed"), "a{b:c}");
  assert.equal(compactCss('a{b:"never closed'), 'a{b:"never closed');
  assert.equal(compactCss(null), "");
});

test("compactCss keeps what a comment or space holds apart", async () => {
  const { compactCss } = await kit();
  const same = [
    // tokens with only a comment between them
    [".a/* x */.b{c:d}", ".a/**/.b{c:d}"],
    ["a{b:1px/* x */2px}", "a{b:1px/**/2px}"],
    // which also can't join into the end of the style element
    ["a{b:c}</* x */style>", "a{b:c}</**/style>"],
    // a url's text is not a comment, a string or whitespace to collapse
    [
      "a{b:url(//x.y/*.png) /* z */ url( 'c  d' )}",
      "a{b:url(//x.y/*.png) url( 'c  d' )}",
    ],
    // an escaped quote opens no string, a hex escape owns one space
    ['.a\\"b   {c:d}  .e{f:"  "}', '.a\\"b {c:d} .e{f:"  "}'],
    [".\\31   .b{c:d}", ".\\31  .b{c:d}"],
    // an empty custom property
    ["a{--b:/**/;--c: /* d */ ;}", "a{--b:;--c: ;}"],
    ["a{b:c;/* d */e:f}/* g */h{i:j}", "a{b:c;e:f}h{i:j}"],
  ];
  for (const [css, compact] of same) {
    assert.equal(compactCss(css), compact);
    // and it settles in one pass
    assert.equal(compactCss(compact), compact);
  }
  // long values don't run the matcher out of stack
  const data = `a{b:url(data:image/png;base64,${"A".repeat(4e6)})}`;
  assert.equal(compactCss(data), data);
});

test("shellStylesRenderer writes styles without comments and extra whitespace", async () => {
  const { shellStylesRenderer } = await kit();
  const Renderer = shellStylesRenderer(FakeLitElementRenderer);
  class Full {
    static elementStyles = [
      sheet(":host {\n  /* note */\n  color: red;\n}\n"),
      sheet("p::before {\n  content: '  ';\n}"),
    ];
  }
  let shell = [sheet("a {\n  b: c;\n}")];
  class Shelled {
    static elementStyles = [];
    static get ssrStyles() {
      return shell;
    }
  }
  const styleOf = (ctor) => new Renderer(new ctor()).renderShadow({})[2];
  assert.equal(
    styleOf(Full),
    ":host { color: red; } p::before { content: '  '; }",
  );
  assert.equal(styleOf(Shelled), "a { b: c; }");
  assert.equal(styleOf(Shelled), "a { b: c; }");
  // a class whose styles change is written with the new ones
  shell = [sheet("d {\n  e: f;\n}")];
  assert.equal(styleOf(Shelled), "d { e: f; }");
});

test("withGlobalStyles emits one style element that markup cannot close early", async () => {
  const { withGlobalStyles } = await kit();
  assert.equal(
    withGlobalStyles("<x-a></x-a>", ":root{--a:1}"),
    "<style data-ssr-global>:root{--a:1}</style><x-a></x-a>",
  );
  const hostile = withGlobalStyles(
    "",
    'a{content:"</style><script>x</script>"}',
  );
  assert.equal(hostile.match(/<\/style>/g).length, 1);
  assert.ok(hostile.endsWith("</style>"));
  assert.ok(!hostile.includes("</script>"));
});

test("the build ships the kit as plain ESM", () => {
  const fs = require("node:fs");
  const root = path.join(__dirname, "../..");
  const babel = require(path.join(root, "babel.config.js"));
  // not compiled (babel would turn import() into require()) but still copied
  assert.ok(babel.ignore.includes("./src/lib/ssr/**/*"));
  const pkg = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  );
  assert.match(pkg.scripts.build, /babel src --out-dir dist --copy-files/);
  assert.doesNotMatch(pkg.scripts.build, /--no-copy-ignored/);
  assert.ok(pkg.files.includes("dist"));
  // an exports map would hide dist/lib/ssr/index.mjs from the hax CLI
  assert.equal(pkg.exports, undefined);
});

test("publishUrls maps file: URLs into the build to the published path", async () => {
  const { publishUrls, hasLocalPath } = await kit();
  const fs = require("node:fs");
  const os = require("node:os");
  const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), "ssr-build-"));
  const inBuild =
    pathToFileURL(buildDir).href +
    "/@haxtheweb/simple-icon/lib/simple-icons.js/../svgs/code.svg";
  const local = publishUrls(
    `<image href="${inBuild}">`,
    buildDir,
    "./build/es6/node_modules/",
  );
  assert.equal(
    local,
    '<image href="./build/es6/node_modules/@haxtheweb/simple-icon/lib/svgs/code.svg">',
  );
  assert.equal(hasLocalPath(local), false);
  const cdn = publishUrls(
    `<img src='${inBuild}'>`,
    buildDir,
    "https://cdn.example/build/es6/node_modules/",
  );
  assert.equal(
    cdn,
    "<img src='https://cdn.example/build/es6/node_modules/@haxtheweb/simple-icon/lib/svgs/code.svg'>",
  );
  const elsewhere = '<img src="file:///etc/hosts">';
  assert.equal(publishUrls(elsewhere, buildDir, "./"), elsewhere);
  assert.equal(hasLocalPath(elsewhere), true);
});

// haxtheweb/issues#3406, #3431: first-paint styles. A stand-in for
// @lit-labs/ssr's LitElementRenderer that writes the way it does: '<style>',
// each sheet's text, '</style>', then the template.
class FakeLitElementRenderer {
  constructor(element) {
    this.element = element;
  }
  renderShadow() {
    const styles = this.element.constructor.elementStyles || [];
    const out = [];
    if (styles.length) {
      out.push("<style>");
      for (const s of styles) {
        out.push(s.cssText);
      }
      out.push("</style>");
    }
    out.push("<template-part>");
    return out;
  }
}
const sheet = (cssText) => ({ cssText });

test("shellStylesRenderer writes an element's ssrStyles in place of its full styles, after its template", async () => {
  const { shellStylesRenderer } = await kit();
  const Renderer = shellStylesRenderer(FakeLitElementRenderer);
  const reset = sheet(".reset{}");
  const own = sheet(":host{display:block}");
  class Shelled {
    static elementStyles = [reset, own];
    static get ssrStyles() {
      return [own];
    }
  }
  const out = new Renderer(new Shelled()).renderShadow({});
  assert.deepEqual(out, [
    "<template-part>",
    "<style>",
    ":host{display:block}",
    "</style>",
  ]);
});

test("shellStylesRenderer keeps the full styles of elements without ssrStyles", async () => {
  const { shellStylesRenderer } = await kit();
  const Renderer = shellStylesRenderer(FakeLitElementRenderer);
  class Plain {
    static elementStyles = [sheet("a{}"), sheet("b{}")];
  }
  class Broken {
    static elementStyles = [sheet("a{}")];
    static get ssrStyles() {
      throw new Error("no");
    }
  }
  assert.deepEqual(new Renderer(new Plain()).renderShadow({}), [
    "<template-part>",
    "<style>",
    "a{}b{}",
    "</style>",
  ]);
  assert.deepEqual(new Renderer(new Broken()).renderShadow({}), [
    "<template-part>",
    "<style>",
    "a{}",
    "</style>",
  ]);
});

test("shellStylesRenderer drops the style tag for an empty set and adds one when there was none", async () => {
  const { shellStylesRenderer } = await kit();
  const Renderer = shellStylesRenderer(FakeLitElementRenderer);
  class Empty {
    static elementStyles = [sheet("a{}")];
    static get ssrStyles() {
      return [];
    }
  }
  class Added {
    static elementStyles = [];
    static get ssrStyles() {
      return [sheet(":host{display:none}")];
    }
  }
  assert.deepEqual(new Renderer(new Empty()).renderShadow({}), [
    "<template-part>",
  ]);
  assert.deepEqual(new Renderer(new Added()).renderShadow({}), [
    "<template-part>",
    "<style>",
    ":host{display:none}",
    "</style>",
  ]);
});

test("shellCssText flattens nested lists, reads each sheet once and accepts strings and rules", async () => {
  const { shellCssText } = await kit();
  const a = sheet("a{}");
  const constructed = { cssRules: [{ cssText: "c{}" }, { cssText: "d{}" }] };
  assert.equal(
    shellCssText([a, [a, "b{}", [constructed]], null]),
    "a{}b{}c{}d{}",
  );
});

// haxtheweb/issues#3431: an element that renders into its own children
// (createRenderRoot() returns the element) keeps its template there
class FakeLitBase {
  createRenderRoot() {
    return { shadow: true };
  }
}
FakeLitBase._$litElement$ = true;
class ShadowEl extends FakeLitBase {}
ShadowEl.elementStyles = [sheet(":host{display:block}")];
class LightEl extends FakeLitBase {
  createRenderRoot() {
    return this;
  }
}
LightEl.elementStyles = [sheet("h1{color:red}")];
class OverridesButShadow extends FakeLitBase {
  createRenderRoot() {
    return super.createRenderRoot();
  }
}
class ThrowsEl extends FakeLitBase {
  createRenderRoot() {
    throw new Error("no DOM here");
  }
}

test("rendersInLightDom asks only classes that override createRenderRoot", async () => {
  const { rendersInLightDom } = await kit();
  assert.equal(rendersInLightDom(new ShadowEl()), false);
  assert.equal(rendersInLightDom(new LightEl()), true);
  assert.equal(rendersInLightDom(new OverridesButShadow()), false);
  assert.equal(rendersInLightDom(new ThrowsEl()), false);
  assert.equal(rendersInLightDom(null), false);
  assert.equal(rendersInLightDom({}), false);
});

test("shellStylesRenderer marks a light-DOM element's shadow root and drops its styles", async () => {
  const { shellStylesRenderer, LIGHT_DOM_MARKER } = await kit();
  const Renderer = shellStylesRenderer(FakeLitElementRenderer);
  assert.deepEqual(new Renderer(new LightEl()).renderShadow({}), [
    LIGHT_DOM_MARKER,
    "<template-part>",
  ]);
  assert.deepEqual(new Renderer(new ShadowEl()).renderShadow({}), [
    "<template-part>",
    "<style>",
    ":host{display:block}",
    "</style>",
  ]);
});

test("lightDomInPlace puts a marked template's content in place of its shadow root", async () => {
  const { lightDomInPlace, LIGHT_DOM_MARKER } = await kit();
  const html =
    '<x-theme><template shadowroot="open" shadowrootmode="open"><main>' +
    '<site-active-title part="page-title"><template shadowroot="open" shadowrootmode="open">' +
    LIGHT_DOM_MARKER +
    '<h1>About</h1><x-badge><template shadowrootmode="open"><b>1</b></template></x-badge>' +
    "</template></site-active-title><p>after</p></main></template></x-theme>";
  assert.equal(
    lightDomInPlace(html),
    '<x-theme><template shadowroot="open" shadowrootmode="open"><main>' +
      '<site-active-title part="page-title"><h1>About</h1><x-badge><template shadowrootmode="open"><b>1</b></template></x-badge>' +
      "</site-active-title><p>after</p></main></template></x-theme>",
  );
  // a stray marker is only removed; no marker leaves the markup alone
  assert.equal(lightDomInPlace("<p>" + LIGHT_DOM_MARKER + "x</p>"), "<p>x</p>");
  assert.equal(lightDomInPlace("<p>x</p>"), "<p>x</p>");
  assert.equal(lightDomInPlace(null), "");
});

// haxtheweb/issues#3431: replace-tag draws the element it names on the server
test("replaceTagsInPlace puts the drawn element where replace-tag was, with its children", async () => {
  const { replaceTagsInPlace } = await kit();
  const drawn = (tag, attrs, inner, children) =>
    `<replace-tag with="${tag}" import-method="view"><template shadowroot="open" shadowrootmode="open">` +
    `<!--hax-ssr-replace-tag:${tag}--><!--lit-part--><${tag}${attrs} defer-hydration><template shadowrootmode="open">${inner}</template></${tag}><!--/lit-part-->` +
    `</template>${children}</replace-tag>`;
  assert.equal(
    replaceTagsInPlace(
      "<nav>" +
        drawn(
          "site-menu",
          ' id="sitemenu" part="site-menu"',
          "<ul><li>Home</li></ul>",
          "<b>kept</b>",
        ) +
        "</nav>",
    ),
    '<nav><!--lit-part--><site-menu id="sitemenu" part="site-menu" defer-hydration><template shadowrootmode="open"><ul><li>Home</li></ul></template>' +
      "<b>kept</b></site-menu><!--/lit-part--></nav>",
  );
  // one inside another's children, and a replace-tag left as it was among them
  const inner = drawn("x-inner", "", "<i>in</i>", "");
  const left = '<replace-tag with="x-later"><p>wait</p></replace-tag>';
  assert.equal(
    replaceTagsInPlace(drawn("x-outer", "", "<slot></slot>", left + inner)),
    '<!--lit-part--><x-outer defer-hydration><template shadowrootmode="open"><slot></slot></template>' +
      left +
      '<!--lit-part--><x-inner defer-hydration><template shadowrootmode="open"><i>in</i></template></x-inner><!--/lit-part-->' +
      "</x-outer><!--/lit-part-->",
  );
  // a marker that isn't where the renderer writes it is dropped, the rest kept
  assert.equal(
    replaceTagsInPlace("<p><!--hax-ssr-replace-tag:x-a-->text</p>"),
    "<p>text</p>",
  );
  const unclosed =
    '<replace-tag with="x-a"><template shadowrootmode="open"><!--hax-ssr-replace-tag:x-a--><x-a></x-a></template>';
  assert.equal(
    replaceTagsInPlace(unclosed),
    '<replace-tag with="x-a"><template shadowrootmode="open"><x-a></x-a></template>',
  );
  assert.equal(replaceTagsInPlace("<p>x</p>"), "<p>x</p>");
  assert.equal(replaceTagsInPlace(null), "");
});

test("replaceTagRenderer draws a defined element in replace-tag's place, and asks for the rest", async () => {
  const { replaceTagRenderer, replaceTagTarget } = await kit();
  assert.equal(replaceTagTarget({ with: " Site-Menu " }), "site-menu");
  assert.equal(replaceTagTarget({ with: "site-menu", "import-only": "" }), "");
  assert.equal(replaceTagTarget({ with: "notatag" }), "");
  assert.equal(replaceTagTarget({ with: 'x-a"><script>' }), "");
  assert.equal(replaceTagTarget({ with: "replace-tag" }), "");
  assert.equal(replaceTagTarget(null), "");

  class FakeFallbackRenderer {
    constructor(tagName) {
      this.tagName = tagName;
      this._attributes = {};
    }
    setAttribute(name, value) {
      this._attributes[name.toLowerCase()] = value;
    }
  }
  const unsafeStatic = (value) => ({ staticValue: value });
  const html = (strings, ...values) =>
    strings.reduce(
      (out, s, i) => out + s + (i < values.length ? values[i].staticValue : ""),
      "",
    );
  const wanted = [];
  const Renderer = replaceTagRenderer(
    {
      FallbackRenderer: FakeFallbackRenderer,
      renderValue: (template, info) => `[${template}|${info}]`,
      html,
      unsafeStatic,
    },
    { wanted: (tag) => wanted.push(tag) },
  );
  assert.equal(Renderer.matchesClass(class {}, "replace-tag"), true);
  assert.equal(Renderer.matchesClass(class {}, "site-menu"), false);
  const draw = (attributes) => {
    const r = new Renderer("replace-tag");
    for (const [n, v] of Object.entries(attributes)) {
      r.setAttribute(n, v);
    }
    return r.renderShadow("info");
  };
  await withElements({ "site-menu": class {} }, () => {
    const out = draw({
      with: "site-menu",
      "import-method": "view",
      id: "sitemenu",
      part: "site-menu",
      "is-flex": "",
      title: 'a "b" <c>',
      "bad name": "x",
    });
    assert.equal(out[0], "<!--hax-ssr-replace-tag:site-menu-->");
    assert.equal(
      out[1](),
      '[<site-menu id="sitemenu" part="site-menu" is-flex title="a &quot;b&quot; &lt;c&gt;"></site-menu>|info]',
    );
    // not defined here: asked for, and written as before
    assert.equal(draw({ with: "x-later" }), undefined);
    assert.equal(draw({ with: "site-menu", "import-only": "" }), undefined);
    assert.equal(draw({}), undefined);
    assert.deepEqual(wanted, ["x-later"]);
  });
});
