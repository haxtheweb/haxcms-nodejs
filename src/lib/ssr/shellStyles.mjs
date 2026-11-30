/**
 * @description First-paint styles for server-rendered shadow roots
 * (haxtheweb/issues#3406, #3431).
 *
 * Declarative shadow DOM can't share stylesheets, so Lit SSR writes an
 * element's whole style set into every shadow root it renders: a theme shell
 * repeated the design system's reset and color sheets in each element (about
 * 1 MB for haxtheweb.org's home page). An element may define a static
 * `ssrStyles` getter with the smaller set its first paint needs; the full
 * set arrives when it hydrates, as it always has. DDDSuper gives every DDD
 * element a default.
 *
 * The caller supplies @lit-labs/ssr's LitElementRenderer, so this module
 * depends on neither Lit nor @lit-labs/ssr:
 *
 *   import { LitElementRenderer } from "@lit-labs/ssr/lib/lit-element-renderer.js";
 *   const ShellRenderer = shellStylesRenderer(LitElementRenderer);
 *   render(template, { elementRenderers: [ShellRenderer] });
 */

/**
 * The CSS text of a list of styles: CSSResults (cssText), constructed
 * sheets (cssRules) or strings, nested arrays flattened, each once.
 * @param {Array} styles
 * @returns {string}
 */
export function shellCssText(styles) {
  const seen = new Set();
  let out = "";
  const walk = (list) => {
    for (const style of list) {
      if (Array.isArray(style)) {
        walk(style);
        continue;
      }
      if (!style || seen.has(style)) {
        continue;
      }
      seen.add(style);
      if (typeof style === "string") {
        out += style;
      } else if (typeof style.cssText === "string") {
        out += style.cssText;
      } else if (style.cssRules) {
        out += Array.from(style.cssRules)
          .map((rule) => rule.cssText)
          .join("");
      }
    }
  };
  walk(styles);
  return out;
}

/**
 * The first-paint styles an element class asks for, or null to keep the
 * full set (no ssrStyles, or it isn't a list).
 * @param {Function} ctor element class
 * @returns {Array|null}
 */
export function ssrStylesOf(ctor) {
  if (!ctor) {
    return null;
  }
  let styles;
  try {
    styles = ctor.ssrStyles;
  } catch {
    return null;
  }
  return Array.isArray(styles) ? styles : null;
}

/**
 * A LitElementRenderer whose shadow roots carry each element's ssrStyles in
 * place of its full styles. Everything else (template, attributes, light
 * DOM) is the base renderer's.
 * @param {Function} LitElementRenderer from @lit-labs/ssr
 * @returns {Function} the renderer class to pass in elementRenderers
 */
export function shellStylesRenderer(LitElementRenderer) {
  return class ShellStylesRenderer extends LitElementRenderer {
    renderShadow(renderInfo) {
      const result = super.renderShadow(renderInfo);
      const shell = ssrStylesOf(this.element && this.element.constructor);
      if (!Array.isArray(result) || shell === null) {
        return result;
      }
      // the base renderer writes '<style>', each sheet's text, '</style>',
      // then the template; swap the part between the style tags
      const open = result.indexOf("<style>");
      const close = open === -1 ? -1 : result.indexOf("</style>", open);
      const css = shellCssText(shell);
      if (open !== -1 && close !== -1) {
        result.splice(
          open,
          close - open + 1,
          ...(css ? ["<style>", css, "</style>"] : []),
        );
      } else if (css) {
        result.unshift("<style>", css, "</style>");
      }
      return result;
    }
  };
}
