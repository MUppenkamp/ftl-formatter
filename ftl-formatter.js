#!/usr/bin/env node
/**
 * Formats multiline tag-attribute indentation in FreeMarker (.ftl) files:
 * macro calls (<@...>), directives (<#...>), and HTML tags (<div ...>).
 * Everything else (text, ${...} interpolations, comments) passes through
 * unchanged.
 *
 * - A tag with a single parameter (`<#assign x = a + b>`, `<@icon name="x" />`)
 *   always stays on one line, no matter how long.
 * - <#if>/<#elseif> conditions never wrap; <#import ...> never wraps.
 * - Otherwise: tag was already on one line in the source AND fits
 *   (<= --max-width) -> stays one line. A tag the author stacked across
 *   multiple lines by hand stays stacked (only its indentation is fixed),
 *   even if it would now fit.
 * - Otherwise: tag name on its own line, each attribute indented one level,
 *   closing ">"/"/>" aligned with the tag's start column.
 * - Hash ({...}) and array ([...]) literals in attribute values are
 *   formatted recursively by the same rule (same stacked-stays-stacked logic).
 * - Self-closing tags always get a space before "/>": <@foo.bar />.
 * - A closing tag stays glued only when its whole element/block is on one
 *   line ("<h2>Text</h2>", "<#if x>a</#if>"); otherwise it gets its own line
 *   aligned with its opener. Text content after a WRAPPED opener moves to its
 *   own line; text-only content of a one-line HTML opener that the author
 *   broke across lines collapses back when it fits.
 * - A "<#...>" directive glued zero-gap after any opening tag ("<div><#nested>")
 *   moves to its own line, one level in.
 * - Blocks of consecutive <#import> lines are sorted: local paths first, then
 *   node_modules ones, each group alphabetically by alias.
 *
 * Usage:
 *   node ftl-format.js <file.ftl> [--write] [--max-width=120] [--indent=2]
 *   node ftl-format.js --stdin [--max-width=120] [--indent=2] < input.ftl
 *
 * Without --write, output goes to stdout (file stays unchanged) for diffing.
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");

// ---------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { write: false, maxWidth: 120, indentSize: 2, stdin: false, file: null };
  for (const arg of argv) {
    if (arg === "--write") opts.write = true;
    else if (arg === "--stdin") opts.stdin = true;
    else if (arg.startsWith("--max-width=")) opts.maxWidth = Number.parseInt(arg.split("=")[1], 10);
    else if (arg.startsWith("--indent=")) opts.indentSize = Number.parseInt(arg.split("=")[1], 10);
    else if (!arg.startsWith("--")) opts.file = arg;
  }
  return opts;
}

// ---------------------------------------------------------------------
// Top-level splitting, quote/bracket aware
// ---------------------------------------------------------------------

/** True if the char at `i` is preceded by an odd number of backslashes ("\"" yes, "\\" no). */
function isEscaped(str, i) {
  let n = 0;
  while (str[i - 1 - n] === "\\") n++;
  return n % 2 === 1;
}

/**
 * Index of the "}" closing the "${" interpolation that starts at `i`, or -1.
 * Quotes inside an interpolation (`${x?join(" ")}`) belong to the expression,
 * not to the enclosing attribute string -- every scanner that tracks quotes
 * must skip the whole interpolation so they don't flip its quote state.
 */
function skipInterpolation(str, i) {
  if (str[i] !== "$" || str[i + 1] !== "{") return -1;
  let depth = 0;
  let quote = null;
  for (let j = i + 1; j < str.length; j++) {
    const c = str[j];
    if (quote) {
      if (c === quote && !isEscaped(str, j)) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

/**
 * Splits on whitespace (attributes) or a given char (hash/array entries),
 * treating quoted and bracketed content as atomic.
 */
function splitTopLevel(str, separatorChar) {
  const bySpace = separatorChar === undefined;
  const tokens = [];
  let current = "";
  let depth = 0;
  let quote = null;
  const ftlStack = [];

  for (let i = 0; i < str.length; i++) {
    const c = str[i];

    if (quote) {
      const interpEnd = skipInterpolation(str, i);
      if (interpEnd !== -1) {
        current += str.slice(i, interpEnd + 1);
        i = interpEnd;
        continue;
      }
      current += c;
      if (c === quote && !isEscaped(str, i)) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      current += c;
      continue;
    }
    if (c === "{" || c === "[" || c === "(") {
      depth++;
      current += c;
      continue;
    }
    if (c === "}" || c === "]" || c === ")") {
      depth--;
      current += c;
      continue;
    }
    if (c === "<" && depth === 0) {
      if (isFtlIfOpen(str, i)) {
        ftlStack.push("if");
        current += c;
        continue;
      }
      if (str.startsWith("</#if>", i)) {
        if (ftlStack.at(-1) === "if") ftlStack.pop();
        current += "</#if>";
        i += 5; // consume atomically -- its own ">" isn't a top-level separator boundary
        continue;
      }
      if (isNestedFtlTagOpen(str, i)) {
        // A macro call glued straight onto a preceding attribute (no
        // separating whitespace, e.g. `class="x"<@attributes._attrs attr/>`)
        // is its own attribute for wrapping purposes -- flush what came
        // before as a separate token instead of absorbing the splice into
        // it. Bare directives (<#else>, <#elseif>, ...) are excluded: they
        // are a continuation of the enclosing <#if>, not a standalone
        // splice, and must stay glued to it.
        if (str.startsWith("<@", i) && current.trim() !== "") {
          tokens.push(current.trim());
          current = "";
        }
        ftlStack.push("inline");
        current += c;
        continue;
      }
    }
    if (c === ">" && depth === 0 && ftlStack.length > 0) {
      if (ftlStack.at(-1) === "inline") ftlStack.pop();
      current += c;
      continue;
    }

    const isSeparator = bySpace ? /\s/.test(c) : c === separatorChar;
    if (isSeparator && depth === 0 && ftlStack.length === 0) {
      if (current.trim() !== "") tokens.push(current.trim());
      current = "";
      continue;
    }
    current += c;
  }
  if (current.trim() !== "") tokens.push(current.trim());
  return tokens;
}

/** True if `<#if` starting at `i` opens a directive (followed by whitespace or ">"). */
function isFtlIfOpen(str, i) {
  return str.startsWith("<#if", i) && /[\s>]/.test(str[i + 4] || "");
}

/**
 * True if a nested, self-closing FTL construct (macro call `<@...>` or
 * directive other than `<#if>`/comment) starts at `i`. These splice extra
 * attributes into an enclosing HTML/FTL tag (e.g. `<a ...<@_attrs attr />>`)
 * and must be treated as atomic so their inner ">" doesn't end the outer tag.
 */
function isNestedFtlTagOpen(str, i) {
  return str.startsWith("<@", i) || (str.startsWith("<#", i) && !str.startsWith("<#--", i));
}

/**
 * Index of the first assignment "=" outside quotes/brackets, or -1. Comparison
 * operators ("==", "!=", "<=", ">=") never count. A compound operator ("+=",
 * "-=", ...) returns the index of its first char, so the caller's key/value
 * split keeps the operator intact (see `assignmentOperatorAt`).
 */
function findTopLevelEquals(str) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (quote) {
      const interpEnd = skipInterpolation(str, i);
      if (interpEnd !== -1) {
        i = interpEnd;
        continue;
      }
      if (c === quote && !isEscaped(str, i)) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "{" || c === "[" || c === "(") {
      depth++;
      continue;
    }
    if (c === "}" || c === "]" || c === ")") {
      depth--;
      continue;
    }
    if (c !== "=" || depth !== 0 || str[i + 1] === "=" || "=!<>".includes(str[i - 1] ?? " ")) continue;
    return "+-*/%".includes(str[i - 1] ?? " ") ? i - 1 : i;
  }
  return -1;
}

/** The assignment operator ("=", "+=", ...) starting at `idx` from `findTopLevelEquals`. */
function assignmentOperatorAt(str, idx) {
  return str[idx] === "=" ? "=" : str.slice(idx, idx + 2);
}

/** Index of the first ":" outside quotes/brackets, or -1. */
function findTopLevelColon(str) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (quote) {
      const interpEnd = skipInterpolation(str, i);
      if (interpEnd !== -1) {
        i = interpEnd;
        continue;
      }
      if (c === quote && !isEscaped(str, i)) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "{" || c === "[" || c === "(") {
      depth++;
      continue;
    }
    if (c === "}" || c === "]" || c === ")") {
      depth--;
      continue;
    }
    if (c === ":" && depth === 0) return i;
  }
  return -1;
}

// ---------------------------------------------------------------------
// Value formatting (recursive for { } and [ ])
// ---------------------------------------------------------------------

function formatValue(rawValue, indentCol, indentSize, maxWidth) {
  const value = rawValue.trim();
  const wasMultiline = value.includes("\n");
  const indent = " ".repeat(indentCol);
  const innerIndent = " ".repeat(indentCol + indentSize);

  const isHash = value.startsWith("{") && value.endsWith("}");
  const isArray = value.startsWith("[") && value.endsWith("]");
  if (!isHash && !isArray) return value; // scalar / call / string -> unchanged

  const open = value[0];
  const close = value[value.length - 1];
  const inner = value.slice(1, -1).trim();
  if (inner === "") return open + close;

  const entries = splitTopLevel(inner, ",");
  const formattedEntries = entries.map((entry) => {
    if (isHash) {
      const idx = findTopLevelColon(entry);
      if (idx === -1) return entry;
      const key = entry.slice(0, idx).trim();
      const val = entry.slice(idx + 1).trim();
      return `${key}: ${formatValue(val, indentCol + indentSize, indentSize, maxWidth)}`;
    }
    return formatValue(entry, indentCol + indentSize, indentSize, maxWidth);
  });

  const flatCandidate = open + formattedEntries.join(", ") + close;
  // A hash/array the author already stacked across lines stays stacked --
  // only re-collapsed when it was on one line in the source to begin with.
  if (!wasMultiline && indentCol + flatCandidate.length <= maxWidth && !flatCandidate.includes("\n")) {
    return flatCandidate;
  }

  const lines = [open];
  formattedEntries.forEach((entryText, i) => {
    const comma = i < formattedEntries.length - 1 ? "," : "";
    lines.push(innerIndent + entryText + comma);
  });
  lines.push(indent + close);
  return lines.join("\n");
}

// ---------------------------------------------------------------------
// class="..." value wrapping
//
// Restricted to the "class" attribute specifically: an HTML class list is
// whitespace-insensitive (browsers split on any run of whitespace,
// including an inserted newline+indent), so breaking it across lines can
// never change what's rendered. That guarantee does NOT hold for other
// attributes (href, aria-label, plain text content, ...), so this is never
// applied to them.
// ---------------------------------------------------------------------

/** Index just past the "</#if>" matching the "<#if" opening at `startIdx`, or -1. */
function findIfBlockEnd(str, startIdx) {
  const tagEnd = findTagEnd(str, startIdx);
  if (tagEnd === -1) return -1;
  let depth = 1;
  let i = tagEnd + 1;
  while (i < str.length) {
    if (isFtlIfOpen(str, i)) {
      const innerEnd = findTagEnd(str, i);
      if (innerEnd === -1) return -1;
      depth++;
      i = innerEnd + 1;
      continue;
    }
    if (str.startsWith("</#if>", i)) {
      depth--;
      i += 6;
      if (depth === 0) return i;
      continue;
    }
    i++;
  }
  return -1;
}

/**
 * Splits raw FTL output content (text mixed with "${...}" interpolations
 * and "<#if>...</#if>" blocks) into top-level chunks: a trimmed literal-text
 * run, a "${...}" interpolation, or a whole "<#if>...</#if>" block (kept
 * atomic, not recursed into beyond `formatIfChunk` below).
 */
function splitTemplateContent(str) {
  const tokens = [];
  let literal = "";
  let i = 0;
  while (i < str.length) {
    if (str[i] === "$" && str[i + 1] === "{") {
      if (literal.trim() !== "") tokens.push(literal.trim());
      literal = "";
      let depth = 0;
      let quote = null;
      let j = i + 1;
      for (; j < str.length; j++) {
        const c = str[j];
        if (quote) {
          if (c === quote && !isEscaped(str, j)) quote = null;
          continue;
        }
        if (c === '"' || c === "'") {
          quote = c;
          continue;
        }
        if (c === "{") depth++;
        else if (c === "}") {
          depth--;
          if (depth === 0) {
            j++;
            break;
          }
        }
      }
      tokens.push(str.slice(i, j));
      i = j;
      continue;
    }
    if (isFtlIfOpen(str, i)) {
      if (literal.trim() !== "") tokens.push(literal.trim());
      literal = "";
      const end = findIfBlockEnd(str, i);
      if (end === -1) {
        literal += str[i];
        i++;
        continue;
      }
      tokens.push(str.slice(i, end));
      i = end;
      continue;
    }
    literal += str[i];
    i++;
  }
  if (literal.trim() !== "") tokens.push(literal.trim());
  return tokens;
}

/** Breaks a single "<#if COND>BODY</#if>" chunk onto 3 lines if it's too wide alone. */
function formatIfChunk(token, indentCol, indentSize, maxWidth) {
  if (!token.startsWith("<#if")) return token;
  if (indentCol + token.length <= maxWidth) return token;

  const openEnd = findTagEnd(token, 0);
  const closeIdx = token.lastIndexOf("</#if>");
  if (openEnd === -1 || closeIdx === -1) return token;

  const openTag = token.slice(0, openEnd + 1);
  const body = token.slice(openEnd + 1, closeIdx).trim();
  const indent = " ".repeat(indentCol);
  const innerIndent = " ".repeat(indentCol + indentSize);
  return `${openTag}\n${innerIndent}${body}\n${indent}</#if>`;
}

/**
 * Wraps a "class" attribute's value across multiple lines when too long,
 * breaking at top-level "${...}"/"<#if>" boundaries. Returns null when
 * there's nothing to do (not a plain quoted string, or it already fits) --
 * the caller falls back to the normal scalar-value passthrough.
 */
function formatClassValue(rawValue, key, indentCol, indentSize, maxWidth) {
  if (key !== "class") return null;
  const value = rawValue.trim();
  if (!(value.startsWith('"') && value.endsWith('"')) || value.length < 2) return null;

  const tokens = splitTemplateContent(value.slice(1, -1));
  if (tokens.length <= 1) return null;

  const flatCandidate = `"${tokens.join(" ")}"`;
  if (indentCol + key.length + 1 + flatCandidate.length <= maxWidth && !flatCandidate.includes("\n")) {
    return flatCandidate;
  }

  const innerIndent = " ".repeat(indentCol + indentSize);
  let out = `"${formatIfChunk(tokens[0], indentCol + indentSize, indentSize, maxWidth)}`;
  for (let idx = 1; idx < tokens.length; idx++) {
    const isLast = idx === tokens.length - 1;
    out += `\n${innerIndent}${formatIfChunk(tokens[idx], indentCol + indentSize, indentSize, maxWidth)}${isLast ? '"' : ""}`;
  }
  return out;
}

// ---------------------------------------------------------------------
// Attribute formatting
// ---------------------------------------------------------------------

/** Binary operators that must never stand alone on a wrapped line. */
/** Assignment operators of a spaced assignment (`<#assign x += y>`), see `mergeAssignmentEquals`. */
const ASSIGNMENT_OPERATORS = new Set(["=", "+=", "-=", "*=", "/=", "%="]);

const WRAP_OPERATORS = new Set(["&&", "||", "==", "===", "!=", "!==", "<=", ">=", "lt", "lte", "gt", "gte", "+", "-"]);

/**
 * Directives whose "<#name ...>" opens a body (a matching "</#name>" closes
 * it later) -- a zero-gap tag immediately after one of these is that body's
 * FIRST CHILD, so it gets indented one level deeper. Anything else that's
 * non-self-closing (#break, #return, #assign in its "= expr" form, ...) has
 * no body, so a zero-gap tag after it is a SIBLING at the same level.
 */
const BODY_OPENING_DIRECTIVES = new Set([
  "#macro",
  "#function",
  "#if",
  "#elseif",
  "#else",
  "#list",
  "#switch",
  "#case",
  "#default",
  "#items",
  "#sep",
  "#attempt",
  "#recover",
  "#compress",
  "#noparse",
  "#noescape",
]);

/**
 * Divider directives sit at the SAME indent as their enclosing block's
 * opener, not one level in as its body's first child: "<#if a><#else>"
 * aligns "<#else>" with "<#if>". They still open a body of their own
 * (they are in BODY_OPENING_DIRECTIVES), so THEIR glued content indents
 * one level from the divider. "#case"/"#default" are deliberately not
 * here -- they conventionally indent one level inside "<#switch>".
 */
const DIVIDER_DIRECTIVES = new Set(["#else", "#elseif", "#recover"]);

/**
 * Directives that own a REAL, distinct matching close ("</#name>") of their
 * own -- unlike "#elseif"/"#else"/"#case"/"#default"/"#items"/"#sep", which
 * share the enclosing "#if"/"#switch"/"#list" block's close, or "#assign"/
 * "#local"/"#global"/"#break"/etc., which (in their common single-line
 * "name = expr" / bare form used throughout this codebase) have no body and
 * no close at all. Used to track closing-tag indentation (see
 * `openStack` in `formatDocument`) -- deliberately a *subset* of
 * `BODY_OPENING_DIRECTIVES`, since pushing a directive with no real close
 * would leave a permanently unpopped, stack-corrupting frame.
 */
/** Assignments whose "<#name x>...</#name>" form captures its body as the value. */
const CAPTURE_DIRECTIVES = new Set(["#assign", "#local", "#global"]);

const CLOSES_WITH_OWN_TAG = new Set([
  "#macro",
  "#function",
  "#if",
  "#list",
  "#switch",
  "#attempt",
  "#compress",
  "#noparse",
  "#noescape",
]);

/** HTML elements whose body is raw text (never markup) or whitespace-significant. */
const RAW_TEXT_ELEMENTS = new Set(["script", "style", "pre", "textarea"]);

/**
 * Merges a bare "=" token (from a spaced assignment like `<#local x = ...>`)
 * together with the PRECEDING token (the name) AND the token right after it
 * (the first fragment of the value), so wrapping keeps "x = firstValue" on
 * one line instead of stranding "=" -- or the name -- alone. Any further
 * "+"-continuation fragments stay on their own wrapped lines.
 */
function mergeAssignmentEquals(tokens) {
  const merged = [];
  for (let i = 0; i < tokens.length; i++) {
    if (ASSIGNMENT_OPERATORS.has(tokens[i]) && merged.length > 0 && i + 1 < tokens.length) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${tokens[i]} ${tokens[i + 1]}`;
      i++;
    } else {
      merged.push(tokens[i]);
    }
  }
  return merged;
}

/**
 * A spaced assignment (`x = a` merged above) absorbs every following
 * operator-led continuation (`+ b`, `+ c`, ...) so the whole `x = a + b + c`
 * counts as ONE parameter and stays on one line.
 */
function mergeAssignmentContinuations(tokens) {
  if (tokens.length < 2 || !/ [+\-*/%]?= /.test(tokens[0])) return tokens;
  const [first, ...rest] = tokens;
  if (!rest.every((t) => WRAP_OPERATORS.has(t.split(" ")[0]))) return tokens;
  return [[first, ...rest].join(" ")];
}

/**
 * Merges a bare operator token (e.g. from `<#if a && b>`) into the operand
 * that follows it, so wrapping never leaves "&&"/"||" alone on a line.
 */
function mergeLeadingOperators(tokens) {
  const merged = [];
  for (let i = 0; i < tokens.length; i++) {
    if (WRAP_OPERATORS.has(tokens[i]) && i + 1 < tokens.length) {
      merged.push(`${tokens[i]} ${tokens[i + 1]}`);
      i++;
    } else {
      merged.push(tokens[i]);
    }
  }
  return merged;
}

function formatAttr(rawAttr, indentCol, indentSize, maxWidth) {
  const indent = " ".repeat(indentCol);
  const eqIdx = findTopLevelEquals(rawAttr);
  if (eqIdx === -1) return indent + rawAttr; // bare attribute, e.g. isButton

  // A space before "=" marks a spaced assignment (<#local x = ...>), which
  // keeps its spacing; a tag attribute ("key=value", no space) stays compact.
  const op = assignmentOperatorAt(rawAttr, eqIdx);
  const spaced = rawAttr[eqIdx - 1] === " ";
  const key = rawAttr.slice(0, eqIdx).trim();
  const rawValue = rawAttr.slice(eqIdx + op.length).trim();
  if (rawValue === "") return indent + rawAttr; // "name =" split from its value across lines
  const classValue = formatClassValue(rawValue, key, indentCol, indentSize, maxWidth);
  const value =
    classValue !== null
      ? classValue
      : reindentBracketedScalar(formatValue(rawValue, indentCol, indentSize, maxWidth), indentCol, indentSize);
  return indent + key + (spaced ? ` ${op} ` : op) + value;
}

/**
 * A multi-line value that is NOT a pure hash/array (`items + [{ ... }]`)
 * passes through `formatValue` untouched, so its inner lines keep whatever
 * indentation the source had. When its last line is just closing brackets,
 * re-indent: body lines one level in from the parameter (keeping their
 * relative indentation), the closing line aligned with the parameter.
 * Anything else (e.g. a multi-line string literal) is left alone.
 */
function reindentBracketedScalar(value, indentCol, indentSize) {
  const lines = value.split("\n");
  if (lines.length < 3 || !/^[\s\])}]+$/.test(lines.at(-1))) return value;
  const body = lines.slice(1, -1);
  const minIndent = Math.min(...body.filter((l) => l.trim() !== "").map((l) => l.match(/^[ \t]*/)[0].length));
  const bodyIndent = " ".repeat(indentCol + indentSize);
  return [
    lines[0],
    ...body.map((l) =>
      l.trim() === "" ? "" : bodyIndent + l.slice(Math.min(minIndent, l.match(/^[ \t]*/)[0].length)),
    ),
    " ".repeat(indentCol) + lines.at(-1).trim(),
  ].join("\n");
}

// ---------------------------------------------------------------------
// Tag scanning: find the matching ">" for a tag, quote/bracket aware
// ---------------------------------------------------------------------

function findTagEnd(str, startIdx) {
  let depth = 0;
  let quote = null;
  const ftlStack = [];
  for (let i = startIdx; i < str.length; i++) {
    const c = str[i];
    if (quote) {
      const interpEnd = skipInterpolation(str, i);
      if (interpEnd !== -1) {
        i = interpEnd;
        continue;
      }
      if (c === quote && !isEscaped(str, i)) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "{" || c === "[" || c === "(") {
      depth++;
      continue;
    }
    if (c === "}" || c === "]" || c === ")") {
      depth--;
      continue;
    }
    // Skip the tag's own opening marker at startIdx -- only nested
    // occurrences further in should be tracked as atomic sub-tags.
    if (c === "<" && depth === 0 && i !== startIdx) {
      if (isFtlIfOpen(str, i)) {
        ftlStack.push("if");
        continue;
      }
      if (str.startsWith("</#if>", i)) {
        if (ftlStack.at(-1) === "if") ftlStack.pop();
        i += 5; // consume "</#if>" atomically -- its own ">" isn't the outer tag's end
        continue;
      }
      if (isNestedFtlTagOpen(str, i)) {
        ftlStack.push("inline");
        continue;
      }
    }
    if (c === ">" && depth === 0) {
      if (ftlStack.length > 0) {
        if (ftlStack.at(-1) === "inline") ftlStack.pop();
        continue;
      }
      return i;
    }
  }
  return -1; // no match -> not a valid tag
}

function formatOpeningTag(tagInner, indentCol, indentSize, maxWidth, wrapIndentCol = indentCol) {
  // tagInner: everything between "<" and the final ">", e.g.
  //   "@primaryItems.primaryNavigationItem title=... /"
  //   "#if foo??"
  //   "div class=\"x\""
  // indentCol is the tag's true starting column -- used to decide WHETHER it
  // needs to wrap. wrapIndentCol is where wrapped lines actually align: for a
  // tag glued zero-gap onto a preceding directive on the same line (e.g.
  // "<#if x><span ...>"), indentCol can be deep (wherever "<span" happens to
  // land), but the wrapped attributes/close should align to the surrounding
  // line's own indent, not that incidental column.
  const indent = " ".repeat(wrapIndentCol);
  const wasMultiline = tagInner.includes("\n");

  let selfClosing = false;
  let body = tagInner;
  if (body.trimEnd().endsWith("/")) {
    selfClosing = true;
    body = body.trimEnd().slice(0, -1);
  }
  body = body.trim();

  // A name stops at "<" too: "<div<#if x> class=...</#if>>" is a "div".
  const nameMatch = body.match(/^([@#]?[^\s/<]+)/);
  if (!nameMatch) return null; // no recognizable tag name -> leave unchanged

  const name = nameMatch[1];
  const rest = body.slice(name.length).trim();
  const closeToken = selfClosing ? "/>" : ">";

  if (rest === "") {
    // Self-closing with no attributes always gets a space before "/>".
    return selfClosing ? `<${name} />` : `<${name}>`;
  }

  const attrs = splitTopLevel(rest);
  const flatAttrs = attrs.map((a) => {
    const eqIdx = findTopLevelEquals(a);
    if (eqIdx === -1) return a;
    const op = assignmentOperatorAt(a, eqIdx);
    return `${a.slice(0, eqIdx).trim()}${op}${a.slice(eqIdx + op.length).trim()}`;
  });
  const flatCandidate = `<${name} ${flatAttrs.join(" ")}${selfClosing ? " /" : ""}>`;

  // <#import ...> always stays on one line, regardless of --max-width.
  if (name === "#import") return flatCandidate;

  // A condition is never wrapped -- <#if>/<#elseif> stay on one line
  // regardless of --max-width (a hand-stacked one is collapsed back).
  if (name === "#if" || name === "#elseif") return `<${name} ${attrs.join(" ")}>`;

  const params = mergeAssignmentContinuations(mergeLeadingOperators(mergeAssignmentEquals(attrs)));

  // A tag with a single parameter stays on one line no matter how long
  // (`<#assign h = {...}>`, `<@icon name="x" />`) -- unless that parameter's
  // value is itself stacked across lines, which the hash/array rule owns. A
  // hand-stacked directive splice (`<div<#if\n x>\n class="y"</#if>>`) holds
  // no multi-line string, so its line breaks are simply collapsed.
  if (params.length === 1) {
    const param = params[0].startsWith("<#") ? params[0].replace(/\s*\n\s*/g, " ") : params[0];
    if (!param.includes("\n")) return `<${name} ${param}${selfClosing ? " /" : ""}>`;
  }

  // A tag/macro the author already stacked across lines stays stacked --
  // only re-collapsed when it was on one line in the source to begin with.
  if (!wasMultiline && indentCol + flatCandidate.length <= maxWidth && !flatCandidate.includes("\n")) {
    return flatCandidate;
  }

  const lines = [`<${name}`];
  for (const attr of params) {
    lines.push(formatAttr(attr, wrapIndentCol + indentSize, indentSize, maxWidth));
  }
  lines.push(indent + closeToken);
  return lines.join("\n");
}

// ---------------------------------------------------------------------
// <#import> block sorting
// ---------------------------------------------------------------------

const IMPORT_LINE = /^\s*<#import\s+"([^"]+)"\s+as\s+[\w.]+\s*\/?>\s*$/;
const IMPORT_ALIAS = /\s+as\s+([\w.]+)\s*\/?>\s*$/;

/**
 * Sorts every block of directly consecutive one-line `<#import ... as x />`
 * lines: local paths (same-dir, `../`) first, then `node_modules` ones, each
 * group alphabetically by alias (case-insensitive, stable). Lines are moved
 * whole (indentation and line ending kept). A blank line, comment or any
 * other line ends a block; lines inside `<#-- ... -->` never form one.
 */
function sortImportBlocks(text) {
  const lines = text.split(/(?<=\n)/);
  const out = [];
  let block = [];
  let inComment = false;

  const flush = () => {
    if (block.length > 1) {
      const key = (line) => {
        const group = IMPORT_LINE.exec(line)[1].includes("node_modules/") ? 1 : 0;
        return { group, alias: IMPORT_ALIAS.exec(line)[1] };
      };
      block.sort((a, b) => {
        const ka = key(a);
        const kb = key(b);
        return ka.group - kb.group || ka.alias.localeCompare(kb.alias, "en", { sensitivity: "base" });
      });
    }
    out.push(...block);
    block = [];
  };

  for (const line of lines) {
    const wasInComment = inComment;
    const opens = (line.match(/<#--/g) || []).length;
    const closes = (line.match(/-->/g) || []).length;
    if (opens > closes) inComment = true;
    else if (closes > opens) inComment = false;

    if (!wasInComment && !inComment && opens === 0 && IMPORT_LINE.test(line)) {
      block.push(line);
    } else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out.join("");
}

// ---------------------------------------------------------------------
// Document pass
// ---------------------------------------------------------------------

function formatDocument(text, indentSize, maxWidth) {
  // Import sorting runs on the finished output: the tag pass may split a
  // glued "<#import ... /><#assign ...>" onto two lines, and sorting before
  // that would leave the second run with a different block to sort.
  // A CRLF file is formatted as LF and converted back, so inserted line
  // breaks match the file's own instead of mixing endings.
  if (!text.includes("\r\n")) return sortImportBlocks(formatTags(text, indentSize, maxWidth));
  return formatDocument(text.replace(/\r\n/g, "\n"), indentSize, maxWidth).replace(/\n/g, "\r\n");
}

function formatTags(text, indentSize, maxWidth) {
  let out = "";
  let pos = 0;
  const len = text.length;

  // Zero-gap directive chaining (e.g. "<#macro _attrs attr={}><#list ...>"):
  // set right after formatting a non-self-closing "<#...>" tag with no
  // matching close yet consumed, cleared the instant anything else
  // intervenes. { indent: string, isBodyOpen: boolean, directivesOnly: boolean }
  // After a plain HTML/macro opening tag only a glued "<#...>" directive
  // (e.g. "<div><#nested>") is moved to its own line, never a glued "<@...>".
  let pendingDirective = null;

  // Tracks the true starting indent of every open HTML tag, "<@macro>" and
  // "<#directive>" that owns a real matching close, so that close can dedent
  // back to it (see the closing-tag branch below) instead of inheriting
  // whatever the current line's incidental indent happens to be, and where
  // in `out` the opener ended, so the close can tell whether its block spans
  // lines. Void HTML elements (<br>, <img>, ...) leave stale frames that the
  // next matching close simply pops through. { name, indent, outPos }
  const openStack = [];

  // The most recent non-self-closing opening tag, until its close or any
  // other tag/comment intervenes: { name, multiline, outPos }. Lets the close
  // decide whether text-only content collapses back onto the opener's line
  // (one-line opener, fits) or must move to its own line (wrapped opener).
  let lastOpen = null;

  function currentColumn() {
    const lastNl = out.lastIndexOf("\n");
    return out.length - lastNl - 1;
  }

  function currentLineIndent() {
    const lastNl = out.lastIndexOf("\n");
    return out.slice(lastNl + 1).match(/^[ \t]*/)[0];
  }

  while (pos < len) {
    const ltIdx = text.indexOf("<", pos);
    if (ltIdx === -1) {
      out += text.slice(pos);
      break;
    }
    const gapEmpty = ltIdx === pos;
    const gapText = text.slice(pos, ltIdx);
    out += gapText;
    if (!gapEmpty) pendingDirective = null; // literal text breaks the chain

    // FTL comment <#-- ... -->
    if (text.startsWith("<#--", ltIdx)) {
      pendingDirective = null;
      lastOpen = null;
      const end = text.indexOf("-->", ltIdx);
      if (end === -1) {
        out += text.slice(ltIdx);
        break;
      }
      out += text.slice(ltIdx, end + 3);
      pos = end + 3;
      continue;
    }
    // HTML comment <!-- ... -->
    if (text.startsWith("<!--", ltIdx)) {
      pendingDirective = null;
      lastOpen = null;
      const end = text.indexOf("-->", ltIdx);
      if (end === -1) {
        out += text.slice(ltIdx);
        break;
      }
      out += text.slice(ltIdx, end + 3);
      pos = end + 3;
      continue;
    }
    // CDATA
    if (text.startsWith("<![CDATA[", ltIdx)) {
      pendingDirective = null;
      lastOpen = null;
      const end = text.indexOf("]]>", ltIdx);
      if (end === -1) {
        out += text.slice(ltIdx);
        break;
      }
      out += text.slice(ltIdx, end + 3);
      pos = end + 3;
      continue;
    }
    // Doctype / processing instruction -> unchanged up to ">"
    if (text.startsWith("<!", ltIdx) || text.startsWith("<?", ltIdx)) {
      pendingDirective = null;
      lastOpen = null;
      const end = text.indexOf(">", ltIdx);
      if (end === -1) {
        out += text.slice(ltIdx);
        break;
      }
      out += text.slice(ltIdx, end + 1);
      pos = end + 1;
      continue;
    }
    // Closing tag </...>, </#...>, </@...>
    if (text.startsWith("</", ltIdx)) {
      pendingDirective = null;
      const end = findTagEnd(text, ltIdx);
      if (end === -1) {
        out += "<";
        pos = ltIdx + 1;
        continue;
      }
      const raw = text.slice(ltIdx + 2, end).trim();
      const closingName = raw.match(/^[^\s]+/)?.[0] ?? null;
      const closingTag = `</${raw}>`;

      // Default alignment: match whatever the current line's indent already
      // is (the pre-existing rule -- correct as long as the source's own
      // manual formatting already tracks nesting depth). Override with the
      // stack's recorded indent when this closes a directive/macro-call
      // pushed below -- needed because zero-gap chaining above can leave the
      // "current line" deeper than the tag that's actually closing (e.g.
      // "<#macro _attrs attr={}><#list ...>" auto-indents "<#list>" one
      // level in, so without this "</#macro>" would inherit that deeper
      // indent instead of dedenting back to "<#macro>"'s own column).
      // A close whose element/block already spans several lines always gets
      // its own line, aligned to the opener -- it stays glued only when the
      // whole thing ("<#if x>a</#if>", "<h2>Text</h2>") is on one line.
      let lineIndent;
      let blockSpansLines = false;
      const frameIdx = closingName === null ? -1 : openStack.findLastIndex((f) => f.name === closingName);
      if (frameIdx !== -1) {
        const frame = openStack[frameIdx];
        openStack.length = frameIdx;
        lineIndent = frame.indent;
        blockSpansLines = out.slice(frame.outPos).includes("\n");
      } else {
        const lastNl = out.lastIndexOf("\n");
        lineIndent = out.slice(lastNl + 1).match(/^[ \t]*/)[0];
      }

      const gapHasNewline = gapText.includes("\n");
      const closesLastOpen = lastOpen !== null && lastOpen.name === closingName;
      const textOnlyGap = gapText.trim() !== "" && !gapText.includes("<");
      const isHtmlClose = closingName !== null && !/^[@#]/.test(closingName);

      // Text-only content of an HTML element that the source broke across
      // lines after a ONE-LINE opener ("<div>\n  content\n</div>") collapses
      // back onto the opener's line when the result fits. Directive bodies
      // ("<#list ...>\n  ${x}\n</#list>") keep the author's line breaks.
      if (isHtmlClose && closesLastOpen && !lastOpen.multiline && gapHasNewline && textOnlyGap) {
        const collapsed = out.slice(0, lastOpen.outPos) + gapText.trim() + closingTag;
        const lineStart = collapsed.lastIndexOf("\n", lastOpen.outPos) + 1;
        if (collapsed.length - lineStart <= maxWidth) {
          out = collapsed;
          pos = end + 1;
          lastOpen = null;
          continue;
        }
      }

      // A closing tag glued to its preceding content with no line break in
      // the source (e.g. "<h2>Text</h2>") stays glued, as long as the
      // resulting line still fits within --max-width. Otherwise it always
      // starts a new line, even if inline in the source. Content after a
      // WRAPPED opener (">x</a>") never stays glued: it gets its own line.
      const afterWrappedOpener = closesLastOpen && lastOpen.multiline && textOnlyGap;
      const stayInline =
        !gapHasNewline && !blockSpansLines && !afterWrappedOpener && currentColumn() + closingTag.length <= maxWidth;
      lastOpen = null;
      if (!stayInline) {
        // Content that was glued to the opening tag on one line but doesn't
        // fit gets its own indented line too, not just the closing tag --
        // e.g. "<a href=\"#\">Some much longer link text</a>" becomes the
        // opening tag, an indented content line, then the closing tag.
        if (!gapHasNewline && gapText.trim() !== "") {
          out = out.slice(0, out.length - gapText.length);
          out = out.replace(/[ \t]*$/, "") + "\n" + lineIndent + " ".repeat(indentSize) + gapText.trim();
        }
        const currentLine = out.slice(out.lastIndexOf("\n") + 1);
        if (currentLine.trim() !== "" || currentLine !== lineIndent) {
          // Reuse a line break the gap already ended with instead of adding
          // a second (blank) one.
          out = out.replace(/[ \t]*$/, "");
          if (!out.endsWith("\n")) out += "\n";
          out += lineIndent;
        }
      }
      out += closingTag;
      pos = end + 1;
      continue;
    }

    // Possible opening tag: <@..., <#..., <tagname
    const isCandidateTag = /^<[@#a-zA-Z]/.test(text.slice(ltIdx, ltIdx + 2));
    if (!isCandidateTag) {
      pendingDirective = null;
      out += "<";
      pos = ltIdx + 1;
      continue;
    }

    const end = findTagEnd(text, ltIdx);
    if (end === -1) {
      pendingDirective = null;
      out += "<";
      pos = ltIdx + 1;
      continue;
    }

    const tagInner = text.slice(ltIdx + 1, end);
    const nameMatch = tagInner.trim().match(/^(#[^\s/><]+)/);
    const tagName = nameMatch ? nameMatch[1] : null;
    const anyRealTagNameMatch = tagInner.trim().match(/^([@#]?[^\s/><]+)/);
    const anyRealTagName = anyRealTagNameMatch ? anyRealTagNameMatch[1] : null;

    // Zero-gap chaining onto a preceding bare "<#...>" directive: the
    // directive itself never emits anything at its own tag boundary (only
    // its body content does, which starts strictly after this point), so
    // inserting whitespace here is safe -- applies whether what follows is
    // another directive, a macro call, or a plain HTML tag (e.g.
    // "<#if x><span ...>" always splits "<span" onto its own line).
    if (gapEmpty && pendingDirective && anyRealTagName && (tagName || !pendingDirective.directivesOnly)) {
      const asBodyChild = pendingDirective.isBodyOpen && !(tagName && DIVIDER_DIRECTIVES.has(tagName));
      const indent = pendingDirective.indent + (asBodyChild ? " ".repeat(indentSize) : "");
      out = out.replace(/[ \t]+$/, "") + "\n" + indent;
    }

    const formatted = formatOpeningTag(tagInner, currentColumn(), indentSize, maxWidth, currentLineIndent().length);

    // null: not a real tag (e.g. "<" as a comparison operator) -> unchanged
    out += formatted === null ? text.slice(ltIdx, end + 1) : formatted;
    pos = end + 1;

    const selfClosing = formatted !== null && formatted.trimEnd().endsWith("/>");

    const isCaptureBlock =
      tagName !== null && CAPTURE_DIRECTIVES.has(tagName) && !selfClosing && findTopLevelEquals(tagInner) === -1;
    if (formatted !== null && isCaptureBlock) {
      // "<#local markup><@cm.include ... /></#local>": the capture body is
      // the variable's VALUE -- a line break inserted here would end up
      // inside it. Leave capture blocks byte-exact. (The "<#local x = ...>"
      // form has no body, so a glued "<#break>" after it still moves.)
      pendingDirective = null;
    } else if (formatted !== null && tagName) {
      pendingDirective = {
        indent: currentLineIndent(),
        isBodyOpen: !selfClosing && BODY_OPENING_DIRECTIVES.has(tagName),
        directivesOnly: false,
      };
    } else if (formatted !== null && !selfClosing) {
      // "<div><#nested>" / "<@m x=1><#if ...>": a glued directive becomes
      // the body's first child, one level in.
      pendingDirective = { indent: currentLineIndent(), isBodyOpen: true, directivesOnly: true };
    } else {
      pendingDirective = null;
    }

    lastOpen =
      formatted !== null && !selfClosing && anyRealTagName
        ? { name: anyRealTagName, multiline: formatted.includes("\n"), outPos: out.length }
        : null;

    if (formatted !== null && anyRealTagName && !selfClosing) {
      const ownsRealClose = tagName ? CLOSES_WITH_OWN_TAG.has(tagName) : true;
      if (ownsRealClose) {
        openStack.push({ name: anyRealTagName, indent: currentLineIndent(), outPos: out.length });
      }
    }

    // Raw-text elements: body and close pass through byte-exact -- a "<" in a
    // script is no tag, and whitespace in <pre>/<textarea> is rendered.
    const rawName = anyRealTagName?.toLowerCase();
    if (formatted !== null && !selfClosing && RAW_TEXT_ELEMENTS.has(rawName)) {
      const closeIdx = text.toLowerCase().indexOf(`</${rawName}`, pos);
      const closeEnd = closeIdx === -1 ? -1 : text.indexOf(">", closeIdx);
      if (closeEnd !== -1) {
        out += text.slice(pos, closeEnd + 1);
        pos = closeEnd + 1;
        openStack.pop();
        lastOpen = null;
        pendingDirective = null;
      }
    }
  }

  return out;
}

// ---------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------

function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.stdin) {
    const chunks = [];
    process.stdin.on("data", (c) => chunks.push(c));
    process.stdin.on("end", () => {
      const input = Buffer.concat(chunks).toString("utf8");
      process.stdout.write(formatDocument(input, opts.indentSize, opts.maxWidth));
    });
    return;
  }

  if (!opts.file) {
    console.error("Usage: node ftl-format.js <file.ftl> [--write] [--max-width=120] [--indent=2]");
    console.error("   or: node ftl-format.js --stdin < input.ftl");
    process.exit(1);
  }

  const filePath = path.resolve(opts.file);
  const input = fs.readFileSync(filePath, "utf8");
  const output = formatDocument(input, opts.indentSize, opts.maxWidth);

  if (opts.write) {
    fs.writeFileSync(filePath, output, "utf8");
    console.error(`Formatted: ${filePath}`);
  } else {
    process.stdout.write(output);
  }
}

main();

module.exports = { formatDocument };