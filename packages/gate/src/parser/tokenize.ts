/**
 * Quote-aware POSIX shell tokenizer returning unquoted values, source offsets,
 * and lexical flags for expansions, globs, and home prefixes.
 */

import { findShellCommentLineEnd, isShellCommentStart, readShellExpansion } from "./expansion.ts";

export interface ShellTokenPathSyntax {
  readonly dynamic: boolean;
  readonly commandSubstitution: boolean;
  readonly processSubstitution: boolean;
  readonly glob: boolean;
  readonly expandHome: boolean;
  readonly embeddedCommands: readonly string[];
}

export interface ShellToken {
  readonly value: string;
  readonly raw: string;
  readonly start: number;
  readonly end: number;
  readonly quoted: boolean;
  readonly singleQuotedOnly: boolean;
  readonly pathSyntax: ShellTokenPathSyntax;
}

export interface TokenizeResult {
  readonly tokens: readonly ShellToken[];
  readonly unclosedQuote: boolean;
  readonly malformedExpansion: boolean;
}

function isShellWhitespace(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code === 32 || (code >= 9 && code <= 13);
}

export function shellTokenize(input: string): string[] {
  return shellTokenizeDetailed(input).tokens.map((t) => t.value);
}

export function shellTokenizeDetailed(input: string): TokenizeResult {
  const tokens: ShellToken[] = [];
  let current = "";
  let currentStart: number | undefined;
  let hasToken = false;
  let currentQuoted = false;
  let sawDoubleOrEscape = false;
  let sawSingleQuote = false;
  let sawUnquotedChar = false;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;
  let previousExpansionEnd = -1;
  let dynamic = false;
  let commandSubstitution = false;
  let processSubstitution = false;
  let glob = false;
  let malformedExpansion = false;
  let embeddedCommands: string[] = [];

  const startCurrent = (index: number): void => {
    currentStart ??= index;
    hasToken = true;
  };

  const flushCurrent = (end: number): void => {
    if (hasToken) {
      const start = currentStart ?? end;
      const raw = input.slice(start, end);
      const startsUnquotedTilde =
        input[start] === "~" && (input[start + 1] === "/" || start + 1 === end);
      tokens.push({
        value: current,
        raw,
        start,
        end,
        quoted: currentQuoted,
        singleQuotedOnly: sawSingleQuote && !sawDoubleOrEscape && !sawUnquotedChar,
        pathSyntax: {
          dynamic,
          commandSubstitution,
          processSubstitution,
          glob,
          expandHome: startsUnquotedTilde,
          embeddedCommands,
        },
      });
    }
    current = "";
    currentStart = undefined;
    hasToken = false;
    currentQuoted = false;
    sawDoubleOrEscape = false;
    sawSingleQuote = false;
    sawUnquotedChar = false;
    dynamic = false;
    commandSubstitution = false;
    processSubstitution = false;
    glob = false;
    embeddedCommands = [];
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (
      !escaped &&
      isShellCommentStart(input, i, inSingleQuote, inDoubleQuote, previousExpansionEnd)
    ) {
      flushCurrent(i);
      i = findShellCommentLineEnd(input, i);
      continue;
    }

    if (escaped) {
      startCurrent(i - 1);
      current += ch;
      currentQuoted = true;
      sawDoubleOrEscape = true;
      escaped = false;
      continue;
    }

    if (ch === "\\" && !inSingleQuote) {
      const next = input[i + 1];
      if (next === "\n") {
        i += 1;
        continue;
      }
      if (next === "\r" && input[i + 2] === "\n") {
        i += 2;
        continue;
      }
      if (inDoubleQuote && next !== undefined && !["$", "`", '"', "\\"].includes(next)) {
        startCurrent(i);
        current += ch;
        sawDoubleOrEscape = true;
        continue;
      }
      startCurrent(i);
      currentQuoted = true;
      sawDoubleOrEscape = true;
      escaped = true;
      continue;
    }

    const expansion = !inSingleQuote ? readShellExpansion(input, i, !inDoubleQuote) : undefined;
    if (expansion) {
      startCurrent(i);
      current += input.slice(i, expansion.end);
      dynamic = true;
      if (expansion.malformed) malformedExpansion = true;
      if (expansion.kind === "command") {
        commandSubstitution = true;
        embeddedCommands.push(expansion.script);
      } else if (expansion.kind === "process") {
        processSubstitution = true;
        embeddedCommands.push(expansion.script);
      }
      previousExpansionEnd = expansion.end;
      i = expansion.end - 1;
      continue;
    }

    if (ch === "'" && !inDoubleQuote) {
      startCurrent(i);
      currentQuoted = true;
      sawSingleQuote = true;
      inSingleQuote = !inSingleQuote;
      continue;
    }

    if (ch === '"' && !inSingleQuote) {
      startCurrent(i);
      currentQuoted = true;
      sawDoubleOrEscape = true;
      inDoubleQuote = !inDoubleQuote;
      continue;
    }

    if (isShellWhitespace(ch) && !inSingleQuote && !inDoubleQuote) {
      flushCurrent(i);
      continue;
    }

    startCurrent(i);
    if (!inSingleQuote && !inDoubleQuote) sawUnquotedChar = true;
    if (!inSingleQuote && (ch === "$" || ch === "`")) {
      // Only treat `$` as variable expansion when followed by var char, `{`, or special param.
      const next = input[i + 1];
      if (ch === "`") {
        dynamic = true;
        commandSubstitution = true;
      } else if (next !== undefined && /[A-Za-z0-9_?#$!*@{-]/.test(next)) {
        dynamic = true;
      }
    }
    if (!inSingleQuote && !inDoubleQuote && /[*?[]/.test(ch)) {
      glob = true;
    }
    current += ch;
  }

  flushCurrent(input.length);

  return {
    tokens,
    unclosedQuote: inSingleQuote || inDoubleQuote || escaped,
    malformedExpansion,
  };
}
