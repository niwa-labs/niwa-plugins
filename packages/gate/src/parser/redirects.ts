/**
 * POSIX redirection scanner and target extractor.
 *
 * Extracts all output redirection targets (`>`, `>>`, `>|`, `1>`, `2>`, `&>`,
 * `&>>`, `<>`, `>&file`), input redirection targets (`<`), heredoc markers,
 * and returns the cleaned command text with redirection syntax stripped so
 * downstream argv tokenization sees only the command and its real arguments.
 */

import os from "node:os";
import { findShellCommentLineEnd, isShellCommentStart, readShellExpansion } from "./expansion.ts";
import { expandHomePath, resolveAgainstCwd } from "./path-identity.ts";
import type { TargetPath } from "./types.ts";

/** Discard / standard-stream sinks that produce no file writes. */
export const DISCARD_SINKS: ReadonlySet<string> = new Set([
  "/dev/null",
  "/dev/stderr",
  "/dev/stdout",
  "/dev/tty",
]);

export function isDiscardSink(resolvedPath: string): boolean {
  return DISCARD_SINKS.has(resolvedPath);
}

export function isDynamicPathToken(token: string, homeDir: string = os.homedir()): boolean {
  const expanded = expandHomePath(token, homeDir);
  return (
    /\$\{?[\w@*#?!$-]/.test(expanded) ||
    expanded.includes("$(") ||
    expanded.includes("`") ||
    /[*?[]/.test(expanded) ||
    expanded.startsWith("<(") ||
    expanded.startsWith(">(") ||
    expanded.startsWith("~")
  );
}

export interface RedirectExtraction {
  readonly cleanedCommand: string;
  readonly writeTargets: readonly TargetPath[];
  readonly readTargets: readonly TargetPath[];
  readonly hasHeredoc: boolean;
  readonly hasQuotedHeredoc: boolean;
  readonly heredocBodies: readonly string[];
  readonly hasDynamicWriteTarget: boolean;
  readonly embeddedCommands: readonly string[];
  readonly unparseable: boolean;
  readonly reasons: readonly string[];
}

interface ParsedWord {
  readonly value: string;
  readonly end: number;
  readonly dynamic: boolean;
  readonly quoted: boolean;
  readonly embeddedCommands: readonly string[];
  readonly unclosedQuote: boolean;
}

function readRedirectWord(input: string, start: number): ParsedWord {
  let i = start;
  let value = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let quoted = false;
  let dynamic = false;
  const embeddedCommands: string[] = [];

  // Special case: FD duplication or close (`&1`, `&2`, `&-`).
  if (input[i] === "&") {
    if (input[i + 1] === "-") {
      return { value: "&-", end: i + 2, dynamic: false, quoted: false, embeddedCommands, unclosedQuote: false };
    }
    let j = i + 1;
    while (j < input.length && /\d/.test(input[j] ?? "")) j += 1;
    if (j > i + 1) {
      const endChar = input[j];
      if (endChar === "-") j += 1;
      return {
        value: input.slice(i, j),
        end: j,
        dynamic: false,
        quoted: false,
        embeddedCommands,
        unclosedQuote: false,
      };
    }
    return { value: "", end: i, dynamic: false, quoted: false, embeddedCommands, unclosedQuote: false };
  }

  while (i < input.length) {
    const ch = input[i]!;
    if (escaped) {
      value += ch;
      quoted = true;
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      quoted = true;
      i += 1;
      continue;
    }
    if (!inSingle) {
      const exp = readShellExpansion(input, i, !inDouble);
      if (exp) {
        value += input.slice(i, exp.end);
        dynamic = true;
        if (exp.kind === "command" || exp.kind === "process") {
          embeddedCommands.push(exp.script);
        }
        i = exp.end;
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      quoted = true;
      i += 1;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (/[\s;|&<>()]/.test(ch)) break;
    }
    if (!inSingle && (ch === "$" || ch === "`")) dynamic = true;
    if (!inSingle && !inDouble && /[*?[]/.test(ch)) dynamic = true;
    value += ch;
    i += 1;
  }

  return {
    value,
    end: i,
    dynamic,
    quoted,
    embeddedCommands,
    unclosedQuote: inSingle || inDouble || escaped,
  };
}

interface SegmentHeredocMarker {
  readonly marker: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
}

function findHeaderHeredocMarkers(firstLine: string): SegmentHeredocMarker[] {
  const markers: SegmentHeredocMarker[] = [];
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let previousExpansionEnd = -1;

  for (let i = 0; i < firstLine.length; i += 1) {
    const ch = firstLine[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (isShellCommentStart(firstLine, i, inSingle, inDouble, previousExpansionEnd)) {
      break;
    }
    if (!inSingle) {
      const exp = readShellExpansion(firstLine, i, !inDouble);
      if (exp) {
        previousExpansionEnd = exp.end;
        i = exp.end - 1;
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;

    if (ch === "<" && firstLine[i + 1] === "<" && firstLine[i - 1] !== "<" && firstLine[i + 2] !== "<") {
      let j = i + 2;
      const stripTabs = firstLine[j] === "-";
      if (stripTabs) j += 1;
      while (j < firstLine.length && (firstLine[j] === " " || firstLine[j] === "\t")) j += 1;
      if (j >= firstLine.length) continue;

      const wordStart = j;
      let marker = "";
      let quote: "'" | '"' | undefined;
      let quoted = false;
      while (j < firstLine.length) {
        const c = firstLine[j]!;
        if (quote) {
          if (c === quote) {
            quote = undefined;
            j += 1;
            continue;
          }
          if (c === "\\" && quote === '"' && /[$`"\\\n]/.test(firstLine[j + 1] ?? "")) {
            marker += firstLine[j + 1]!;
            j += 2;
            continue;
          }
          marker += c;
          j += 1;
          continue;
        }
        if (/[\s;&|<>()]/.test(c)) break;
        if (c === "'" || c === '"') {
          quote = c;
          quoted = true;
          j += 1;
          continue;
        }
        if (c === "\\") {
          if (j + 1 >= firstLine.length) {
            marker = "";
            break;
          }
          quoted = true;
          marker += firstLine[j + 1]!;
          j += 2;
          continue;
        }
        marker += c;
        j += 1;
      }
      if (quote === undefined && marker.length > 0 && j > wordStart) {
        markers.push({ marker, stripTabs, quoted });
        i = j - 1;
      }
    }
  }
  return markers;
}

/**
 * Strip heredoc body lines that belong to a single segment before extracting
 * redirections from its header line. Preserves each extracted body (without its
 * closing delimiter line) so callers can inspect bodies fed into shell
 * interpreters, and scans unquoted heredocs for command substitutions.
 */
function stripSegmentHeredocBodies(segment: string): {
  header: string;
  hasHeredoc: boolean;
  hasQuotedHeredoc: boolean;
  heredocBodies: string[];
  embeddedCommands: string[];
  unparseable: boolean;
  reasons: string[];
} {
  const nlIdx = segment.indexOf("\n");
  if (nlIdx === -1) {
    return {
      header: segment,
      hasHeredoc: false,
      hasQuotedHeredoc: false,
      heredocBodies: [],
      embeddedCommands: [],
      unparseable: false,
      reasons: [],
    };
  }
  const rawFirstLine = segment.slice(0, nlIdx);
  const firstLine = rawFirstLine.endsWith("\r") ? rawFirstLine.slice(0, -1) : rawFirstLine;
  const markers = findHeaderHeredocMarkers(firstLine);
  if (markers.length === 0) {
    return {
      header: segment,
      hasHeredoc: false,
      hasQuotedHeredoc: false,
      heredocBodies: [],
      embeddedCommands: [],
      unparseable: false,
      reasons: [],
    };
  }

  const heredocBodies: string[] = [];
  const embeddedCommands: string[] = [];
  const reasons: string[] = [];
  let unparseable = false;
  let hasQuotedHeredoc = false;

  let pos = nlIdx + 1;
  for (const m of markers) {
    if (m.quoted) hasQuotedHeredoc = true;
    const bodyLines: string[] = [];
    while (pos < segment.length) {
      const lf = segment.indexOf("\n", pos);
      const next = lf === -1 ? segment.length : lf + 1;
      const rawLine = segment.slice(pos, lf === -1 ? segment.length : lf);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const candidate = m.stripTabs ? line.replace(/^\t+/, "") : line;
      pos = next;
      if (candidate === m.marker) break;
      bodyLines.push(line);
    }
    const body = bodyLines.join("\n");
    heredocBodies.push(body);

    // In an unquoted heredoc, shell executes $(...) and backticks in the body.
    if (!m.quoted) {
      for (let i = 0; i < body.length; i += 1) {
        if (body[i] === "\\") {
          i += 1;
          continue;
        }
        const exp = readShellExpansion(body, i, false);
        if (exp) {
          if (exp.malformed) {
            unparseable = true;
            reasons.push("malformed shell expansion inside unquoted heredoc");
          }
          if (exp.kind === "command") embeddedCommands.push(exp.script);
          i = exp.end - 1;
        }
      }
    }
  }

  return {
    header: firstLine,
    hasHeredoc: true,
    hasQuotedHeredoc,
    heredocBodies,
    embeddedCommands,
    unparseable,
    reasons,
  };
}

function isFdToken(text: string): boolean {
  return /^\d+$/.test(text);
}

/**
 * Extract all redirects from a single simple command segment (or a subshell's
 * trailing redirect suffix) and resolve every file path against `effectiveCwd`.
 */
export function extractRedirects(
  segmentRaw: string,
  effectiveCwd: string,
  homeDir: string = os.homedir(),
): RedirectExtraction {
  const heredocInfo = stripSegmentHeredocBodies(segmentRaw);
  const input = heredocInfo.header;

  const writeTargets: TargetPath[] = [];
  const readTargets: TargetPath[] = [];
  const embeddedCommands: string[] = [...heredocInfo.embeddedCommands];
  const reasons: string[] = [...heredocInfo.reasons];
  let hasHeredoc = heredocInfo.hasHeredoc;
  let hasQuotedHeredoc = heredocInfo.hasQuotedHeredoc;
  const heredocBodies = heredocInfo.heredocBodies;
  let hasDynamicWriteTarget = false;
  let unparseable = heredocInfo.unparseable;

  let cleaned = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let previousExpansionEnd = -1;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (escaped) {
      cleaned += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      cleaned += ch;
      escaped = true;
      continue;
    }
    if (isShellCommentStart(input, i, inSingle, inDouble, previousExpansionEnd)) {
      i = findShellCommentLineEnd(input, i);
      continue;
    }
    if (!inSingle) {
      const exp = readShellExpansion(input, i, !inDouble);
      if (exp) {
        cleaned += input.slice(i, exp.end);
        previousExpansionEnd = exp.end;
        i = exp.end - 1;
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cleaned += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cleaned += ch;
      continue;
    }
    if (inSingle || inDouble) {
      cleaned += ch;
      continue;
    }

    const next = input[i + 1] ?? "";
    const next2 = input[i + 2] ?? "";

    // Check for optional leading file-descriptor digits immediately preceding `>` or `<`.
    const stripTrailingFdFromCleaned = (): void => {
      const m = /(?:^|\s)(\d+)$/.exec(cleaned);
      if (m && m[1] !== undefined && isFdToken(m[1])) {
        cleaned = cleaned.slice(0, cleaned.length - m[1].length);
      }
    };

    // `&>` / `&>>` (stdout + stderr redirect).
    if (ch === "&" && next === ">") {
      const append = next2 === ">";
      const opEnd = append ? i + 3 : i + 2;
      let t = opEnd;
      while (t < input.length && /[ \t]/.test(input[t] ?? "")) t += 1;
      const word = readRedirectWord(input, t);
      embeddedCommands.push(...word.embeddedCommands);
      if (word.unclosedQuote || word.value === "") {
        unparseable = true;
        reasons.push("missing or malformed target after `&>` redirect");
      } else {
        recordWriteTarget(word, append, effectiveCwd, homeDir, writeTargets, () => {
          hasDynamicWriteTarget = true;
        });
      }
      cleaned += " ";
      i = word.end - 1;
      continue;
    }

    // Output redirects: `>`, `>>`, `>|`, `>&N`, `>&-`, `>&file`
    if (ch === ">") {
      stripTrailingFdFromCleaned();
      let append = false;
      let opEnd = i + 1;
      if (next === ">") {
        append = true;
        opEnd = i + 2;
      } else if (next === "|") {
        opEnd = i + 2;
      } else if (next === "&") {
        // Distinguish `>&2` / `>&-` (FD duplication/close) from bash/zsh `>&file` (redirect both).
        let t = i + 2;
        while (t < input.length && /[ \t]/.test(input[t] ?? "")) t += 1;
        const word = readRedirectWord(input, t);
        if (/^\d+-?$/.test(word.value) || word.value === "-") {
          // Pure FD merge/close (e.g. `2>&1`, `>&2`, `>&-`).
          cleaned += " ";
          i = word.end - 1;
          continue;
        }
        embeddedCommands.push(...word.embeddedCommands);
        if (word.unclosedQuote || word.value === "") {
          unparseable = true;
          reasons.push("missing or malformed target after `>&` redirect");
        } else {
          recordWriteTarget(word, false, effectiveCwd, homeDir, writeTargets, () => {
            hasDynamicWriteTarget = true;
          });
        }
        cleaned += " ";
        i = word.end - 1;
        continue;
      }

      let t = opEnd;
      while (t < input.length && /[ \t]/.test(input[t] ?? "")) t += 1;
      const word = readRedirectWord(input, t);
      embeddedCommands.push(...word.embeddedCommands);
      if (word.unclosedQuote || word.value === "") {
        unparseable = true;
        reasons.push("missing or malformed target after `>` redirect");
      } else if (!/^&\d+-?$/.test(word.value) && word.value !== "&-") {
        recordWriteTarget(word, append, effectiveCwd, homeDir, writeTargets, () => {
          hasDynamicWriteTarget = true;
        });
      }
      cleaned += " ";
      i = word.end - 1;
      continue;
    }

    // Input redirects: `<`, `<>`, `<<`, `<<-`, `<<<`, `<&N`
    if (ch === "<") {
      stripTrailingFdFromCleaned();
      if (next === "<" && next2 === "<") {
        // Here-string `<<< word`
        let t = i + 3;
        while (t < input.length && /[ \t]/.test(input[t] ?? "")) t += 1;
        const word = readRedirectWord(input, t);
        embeddedCommands.push(...word.embeddedCommands);
        if (word.unclosedQuote) {
          unparseable = true;
          reasons.push("malformed here-string");
        }
        cleaned += " ";
        i = word.end - 1;
        continue;
      }
      if (next === "<") {
        // Heredoc operator `<<EOF` / `<<-EOF`
        hasHeredoc = true;
        let t = i + 2;
        if (input[t] === "-") t += 1;
        while (t < input.length && /[ \t]/.test(input[t] ?? "")) t += 1;
        const word = readRedirectWord(input, t);
        if (word.quoted) hasQuotedHeredoc = true;
        cleaned += " ";
        i = word.end - 1;
        continue;
      }
      if (next === "&") {
        // FD dup `<&0`, `<&-`
        let t = i + 2;
        while (t < input.length && /[ \t]/.test(input[t] ?? "")) t += 1;
        const word = readRedirectWord(input, t);
        cleaned += " ";
        i = word.end - 1;
        continue;
      }
      const isReadWrite = next === ">";
      const opEnd = isReadWrite ? i + 2 : i + 1;
      let t = opEnd;
      while (t < input.length && /[ \t]/.test(input[t] ?? "")) t += 1;
      const word = readRedirectWord(input, t);
      embeddedCommands.push(...word.embeddedCommands);
      if (word.unclosedQuote || word.value === "") {
        unparseable = true;
        reasons.push("missing or malformed target after `<` redirect");
      } else {
        const dynamic = word.dynamic || isDynamicPathToken(word.value, homeDir);
        const resolved = dynamic ? undefined : resolveAgainstCwd(word.value, effectiveCwd, homeDir);
        if (!resolved || !isDiscardSink(resolved)) {
          const target: TargetPath = {
            raw: word.value,
            ...(resolved === undefined ? {} : { resolved }),
            dynamic,
            source: "redirect",
          };
          readTargets.push(target);
          if (isReadWrite) {
            writeTargets.push(target);
            if (dynamic) hasDynamicWriteTarget = true;
          }
        }
      }
      cleaned += " ";
      i = word.end - 1;
      continue;
    }

    cleaned += ch;
  }

  return {
    cleanedCommand: cleaned.trim(),
    writeTargets,
    readTargets,
    hasHeredoc,
    hasQuotedHeredoc,
    heredocBodies,
    hasDynamicWriteTarget,
    embeddedCommands,
    unparseable,
    reasons,
  };
}

function recordWriteTarget(
  word: ParsedWord,
  append: boolean,
  effectiveCwd: string,
  homeDir: string,
  writeTargets: TargetPath[],
  onDynamic: () => void,
): void {
  const dynamic = word.dynamic || isDynamicPathToken(word.value, homeDir);
  if (dynamic) {
    onDynamic();
    writeTargets.push({ raw: word.value, dynamic: true, source: "redirect", append });
    return;
  }
  const resolved = resolveAgainstCwd(word.value, effectiveCwd, homeDir);
  if (isDiscardSink(resolved)) return;
  writeTargets.push({ raw: word.value, resolved, dynamic: false, source: "redirect", append });
}
