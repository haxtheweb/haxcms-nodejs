/**
 * Copyright 2026 cjh6976-prog, Brandon Park, The Pennsylvania State University
 * @license Apache-2.0, see LICENSE for full text.
 */
const { parse } = require("acorn");

/** Parse module syntax while keeping user imports/exports out of scope. */
function parseJavaScript(code) {
  const ast = parse(code, {
    ecmaVersion: "latest",
    sourceType: "module",
    locations: true,
    ranges: true,
  });

  // Inspect nodes, not text: reject nested dynamic imports without rejecting
  // comments, strings, or ordinary properties/functions named "import".
  const pending = [ast];
  const unsupported = new Set([
    "ImportDeclaration",
    "ImportExpression",
    "ExportNamedDeclaration",
    "ExportDefaultDeclaration",
    "ExportAllDeclaration",
  ]);
  while (pending.length) {
    const node = pending.pop();
    if (unsupported.has(node.type)) {
      const error = new SyntaxError(
        "Imports and exports are not supported in custom JavaScript.",
      );
      error.loc = node.loc.start;
      throw error;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) {
          if (child && typeof child.type === "string") pending.push(child);
        }
      } else if (value && typeof value.type === "string") {
        pending.push(value);
      }
    }
  }
  return ast;
}

function javaScriptSyntaxError(error) {
  if (!(error instanceof SyntaxError)) throw error;
  return {
    valid: false,
    line: error.loc.line,
    column: error.loc.column + 1,
    message: `JavaScript syntax error at line ${error.loc.line}, column ${error.loc.column + 1}: ${error.message}`,
  };
}

/** Validate syntax without executing code or checking site-supplied globals. */
function validateJavaScriptSyntax(code) {
  try {
    parseJavaScript(code);
    return { valid: true };
  } catch (error) {
    return javaScriptSyntaxError(error);
  }
}

/**
 * Copyright 2026 cjh6976-prog, Brandon Park, The Pennsylvania State University
 * @license Apache-2.0, see LICENSE for full text.
 */
// Import just the browser-safe entry points used by the syntax check.
const { parse: parseCSS } = require("css-tree");
const { tokenize, tokenTypes } = require("css-tree");

/** Check stylesheet syntax without applying or rewriting the user's CSS. */
function validateCSS(code) {
  let firstError;
  const blocks = [];
  const closingTokens = new Map([
    [tokenTypes.Function, tokenTypes.RightParenthesis],
    [tokenTypes.LeftParenthesis, tokenTypes.RightParenthesis],
    [tokenTypes.LeftSquareBracket, tokenTypes.RightSquareBracket],
    [tokenTypes.LeftCurlyBracket, tokenTypes.RightCurlyBracket],
  ]);

  // CSS parsers can silently close blocks at EOF. Report unfinished drafts
  // explicitly, using CSS tokens so brackets inside strings/URLs are ignored.
  tokenize(code, (type, start) => {
    let message;
    if (closingTokens.has(type)) {
      blocks.push({ expected: closingTokens.get(type), start });
    } else if (
      [
        tokenTypes.RightParenthesis,
        tokenTypes.RightSquareBracket,
        tokenTypes.RightCurlyBracket,
      ].includes(type)
    ) {
      const block = blocks.pop();
      if (!block || block.expected !== type)
        message = "Unexpected closing bracket.";
    } else if (type === tokenTypes.BadString || type === tokenTypes.BadUrl) {
      message = "Malformed string or URL.";
    }
    if (message && !firstError) firstError = { offset: start, message };
  });

  if (!firstError && blocks.length) {
    firstError = {
      offset: blocks[0].start,
      message: "Unclosed block or function.",
    };
  }

  try {
    parseCSS(code, {
      positions: true,
      onParseError(error) {
        if (!firstError) firstError = error;
      },
    });
  } catch (error) {
    if (error.name !== "SyntaxError") throw error;
    if (!firstError) firstError = error;
  }

  if (firstError) {
    if (firstError.line === undefined) {
      const lines = code.slice(0, firstError.offset).split(/\r\n|[\r\n\f]/);
      firstError.line = lines.length;
      firstError.column = lines[lines.length - 1].length + 1;
    }
    return {
      valid: false,
      line: firstError.line,
      column: firstError.column,
      message: `CSS syntax error at line ${firstError.line}, column ${firstError.column}: ${firstError.message}`,
    };
  }

  return {
    valid: true,
    message:
      "No CSS syntax errors found. Property values, browser support, and safety are not checked.",
  };
}

module.exports = { validateJavaScriptSyntax, validateCSS };
