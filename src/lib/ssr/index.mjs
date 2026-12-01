/**
 * Server-side rendering kit for HAX web components (Lit SSR). Plain ESM,
 * excluded from babel (babel rewrites import() into require(), which cannot
 * load the ESM-only @lit-labs/ssr or element modules).
 *
 *   installInertDom()   the browser surface elements assume but Lit SSR's DOM
 *                       shim lacks (window, listeners, observers, query APIs)
 *   renderTag()         render one element: skip list, capped output,
 *                       progressive-enhancement fallback, primitive styles
 *   SSR_SKIP            elements known not to server-render
 *   SSR_PRIMITIVE_CSS   stylesheet for plain HTML primitives in fallback markup
 *   globalCss()         the page-level sheet, once per page: primitives plus
 *                       the design system's global styles the caller passes
 *   withGlobalStyles()  put that sheet in front of rendered markup
 *   shellStylesRenderer() a LitElementRenderer that writes each element's
 *                       first-paint ssrStyles instead of its full styles
 *   lightDomInPlace()   its output with light-DOM elements' templates as
 *                       their children, not in a shadow root
 *   replaceTagRenderer() an element renderer that draws the element a
 *                       replace-tag names in its place
 *   replaceTagsInPlace() its output with those elements where replace-tag was
 *   publishUrls()       rewrite file: URLs into the build to the published path
 *   hasLocalPath()      rendered markup still names a file on this machine
 */
export { installInertDom } from "./inertDom.mjs";
export { SSR_PRIMITIVE_CSS, withPrimitives } from "./primitives.mjs";
export {
  cssTextOf,
  compactCss,
  globalCss,
  withGlobalStyles,
} from "./globalStyles.mjs";
export { SSR_SKIP, ssrSkipReason } from "./skip.mjs";
export { publishUrls, hasLocalPath } from "./publishUrls.mjs";
export {
  replaceTagRenderer,
  replaceTagsInPlace,
  replaceTagTarget,
} from "./replaceTags.mjs";
export {
  LIGHT_DOM_MARKER,
  lightDomInPlace,
  rendersInLightDom,
  shellCssText,
  ssrStylesOf,
  shellStylesRenderer,
} from "./shellStyles.mjs";
export {
  MAX_HTML_BYTES,
  buildTemplate,
  collectCapped,
  progressiveFallback,
  hasContent,
  fallbackMarkup,
  renderTag,
} from "./renderTag.mjs";
