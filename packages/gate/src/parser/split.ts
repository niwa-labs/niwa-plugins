/**
 * Structured shell command splitter with balanced subshell `( ... )` and brace
 * group `{ ...; }` tracking, heredoc body consumption, quote/escape awareness,
 * and control-flow keyword stripping.
 *
 * Preserves subshell boundaries so `(cd foo && bun test) 2>&1 | tail -22`
 * unwraps cleanly without sticking `)` onto the last argument AND lets the
 * downstream cwd tracker isolate `cd` changes inside `( ... )`.
 */

import { findShellCommentLineEnd, isShellCommentStart, readShellExpansion } from "./expansion.ts";
import { shellTokenizeDetailed } from "./tokenize.ts";

export type SplitOperator = "&&" | "||" | ";" | "|" | "|&" | "&" | "\n";

export type SplitNode =
  | {
      readonly kind: "command";
      readonly raw: string;
      readonly operatorBefore?: SplitOperator;
      readonly pipedFrom: boolean;
      readonly pipedTo: boolean;
      readonly background: boolean;
    }
  | {
      readonly kind: "subshell";
      readonly body: readonly SplitNode[];
      readonly trailingRedirects: string;
      readonly braceGroup: boolean;
      readonly operatorBefore?: SplitOperator;
      readonly pipedFrom: boolean;
      readonly pipedTo: boolean;
      readonly background: boolean;
    };

export interface SplitResult {
  readonly nodes: readonly SplitNode[];
  readonly unparseable: boolean;
  readonly reasons: readonly string[];
}

interface HeredocMarker {
  readonly marker: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
}

const LEADING_KEYWORDS = new Set(["if", "then", "else", "elif", "while", "until", "do", "!"]);
const STANDALONE_KEYWORDS = new Set(["fi", "done", "esac"]);
const DROP_HEADER_KEYWORDS = new Set(["for", "case", "select"]);

function parseHeredocMarkerAt(
  input: string,
  opIndex: number,
): { marker: HeredocMarker; nextIndex: number } | undefined {
  if (input[opIndex] !== "<" || input[opIndex + 1] !== "<") return undefined;
  if (input[opIndex - 1] === "<" || input[opIndex + 2] === "<") return undefined;

  let i = opIndex + 2;
  const stripTabs = input[i] === "-";
  if (stripTabs) i += 1;
  while (i < input.length && (input[i] === " " || input[i] === "\t")) i += 1;
  if (i >= input.length) return undefined;

  const wordStart = i;
  let marker = "";
  let quote: "'" | '"' | undefined;
  let quoted = false;

  while (i < input.length) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) {
        quote = undefined;
        i += 1;
        continue;
      }
      if (ch === "\\" && quote === '"' && /[$`"\\\n]/.test(input[i + 1] ?? "")) {
        marker += input[i + 1]!;
        i += 2;
        continue;
      }
      marker += ch;
      i += 1;
      continue;
    }
    if (/[\s;&|<>()]/.test(ch)) break;
    if (ch === "'" || ch === '"') {
      quote = ch;
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= input.length) return undefined;
      quoted = true;
      marker += input[i + 1]!;
      i += 2;
      continue;
    }
    marker += ch;
    i += 1;
  }

  if (quote !== undefined || marker.length === 0 || i === wordStart) return undefined;
  return { marker: { marker, stripTabs, quoted }, nextIndex: i };
}

function consumeHeredocBody(input: string, start: number, marker: HeredocMarker): number {
  let pos = start;
  while (pos < input.length) {
    const lf = input.indexOf("\n", pos);
    const next = lf === -1 ? input.length : lf + 1;
    const rawLine = input.slice(pos, lf === -1 ? input.length : lf);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const candidate = marker.stripTabs ? line.replace(/^\t+/, "") : line;
    if (candidate === marker.marker) return next;
    pos = next;
  }
  return input.length;
}

/**
 * Scan from `openIndex` (pointing at `(` or `{`) to its matching balanced close
 * delimiter while respecting quotes, escapes, comments, expansions, nested
 * groups, and heredoc bodies embedded inside the group.
 */
function findMatchingGroupEnd(
  input: string,
  openIndex: number,
  openChar: "(" | "{",
): { closeIndex: number; ok: boolean } {
  const closeChar = openChar === "(" ? ")" : "}";
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let previousExpansionEnd = -1;
  const pendingHeredocs: HeredocMarker[] = [];

  for (let i = openIndex + 1; i < input.length; i += 1) {
    const ch = input[i]!;

    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (isShellCommentStart(input, i, inSingle, inDouble, previousExpansionEnd)) {
      const end = findShellCommentLineEnd(input, i);
      i = end - 1;
      continue;
    }
    if (!inSingle) {
      const exp = readShellExpansion(input, i, !inDouble);
      if (exp) {
        if (exp.malformed) return { closeIndex: input.length, ok: false };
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

    // Queue any heredoc markers on the current line.
    if (ch === "<" && input[i + 1] === "<") {
      const parsed = parseHeredocMarkerAt(input, i);
      if (parsed) {
        pendingHeredocs.push(parsed.marker);
        i = parsed.nextIndex - 1;
        continue;
      }
    }

    // Consume queued heredoc bodies immediately at newline so parens/braces inside
    // heredoc payloads never disturb group depth tracking.
    if (ch === "\n" && pendingHeredocs.length > 0) {
      let cursor = i + 1;
      for (const marker of pendingHeredocs) {
        cursor = consumeHeredocBody(input, cursor, marker);
      }
      pendingHeredocs.length = 0;
      i = cursor - 1;
      continue;
    }

    if (openChar === "(") {
      if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) return { closeIndex: i, ok: true };
      }
    } else {
      // Brace group `{ ...; }`: only match `{` / `}` in reserved-word positions (not `${VAR}` or `{a,b}`).
      const prev = input[i - 1] ?? "";
      const next = input[i + 1] ?? "";
      if (ch === "{" && (i === 0 || /[\s;|&(\n]/.test(prev)) && /[\s\n]/.test(next)) {
        depth += 1;
      } else if (ch === "}" && /[\s;\n]/.test(prev) && (i + 1 >= input.length || /[\s;|&)\n><]/.test(next))) {
        depth -= 1;
        if (depth === 0) return { closeIndex: i, ok: true };
      }
    }
  }

  return { closeIndex: input.length, ok: false };
}

/**
 * Scan trailing redirections immediately attached after `)` or `}` (such as
 * `2>&1`, `>/tmp/out.log`, `</dev/null`) up to the next command separator or EOF.
 */
function scanTrailingRedirects(
  input: string,
  start: number,
): { redirects: string; nextIndex: number; invalidTrailing: boolean } {
  let i = start;
  const redirStart = start;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let previousExpansionEnd = -1;

  while (i < input.length) {
    const ch = input[i]!;
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      i += 1;
      continue;
    }
    if (isShellCommentStart(input, i, inSingle, inDouble, previousExpansionEnd)) {
      break;
    }
    if (!inSingle) {
      const exp = readShellExpansion(input, i, !inDouble);
      if (exp) {
        previousExpansionEnd = exp.end;
        i = exp.end;
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      i += 1;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      i += 1;
      continue;
    }
    if (inSingle || inDouble) {
      i += 1;
      continue;
    }

    // Stop at command separators (keeping `&>` and `>&` / `<&` / `>|` as part of redirects).
    if (ch === "\n" || ch === ";") break;
    if (ch === "|" && input[i - 1] !== ">") break;
    if (ch === "&" && input[i + 1] === "&") break;
    if (ch === "&" && input[i + 1] !== ">" && input[i - 1] !== ">" && input[i - 1] !== "<") break;
    if (ch === ")" || ch === "}") break;

    i += 1;
  }

  const redirects = input.slice(redirStart, i).trim();
  if (redirects.length === 0) {
    return { redirects: "", nextIndex: i, invalidTrailing: false };
  }
  // Verify the trailing text looks like redirection(s), not stray words like `(echo a) foo`.
  const startsWithRedir = /^(?:\d*[><]|&>)/.test(redirects);
  return {
    redirects,
    nextIndex: i,
    invalidTrailing: !startsWithRedir,
  };
}

function isPureAssignmentSegment(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  // Reject if there's any unquoted redirect attached to the assignment.
  if (hasUnquotedRedirect(trimmed)) return false;
  const detailed = shellTokenizeDetailed(trimmed);
  if (detailed.unclosedQuote || detailed.malformedExpansion || detailed.tokens.length === 0) {
    return false;
  }
  return detailed.tokens.every(
    (tok) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value) && !tok.pathSyntax.commandSubstitution,
  );
}

function hasUnquotedRedirect(input: string): boolean {
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ch === "\\" && quote !== "'") {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "<" || ch === ">") return true;
  }
  return quote !== undefined;
}

/**
 * Strip leading shell control-flow keywords (`if`, `then`, `do`, `!`, ...).
 * Returns `undefined` for no-op headers (`for x in ...`, `fi`, `done`, `esac`).
 */
function stripControlKeywords(raw: string): { text?: string; opensCase?: boolean; closesCase?: boolean } {
  let cur = raw.trim();
  let opensCase = false;
  let closesCase = false;

  while (cur.length > 0) {
    const ws = cur.search(/\s/);
    const head = ws === -1 ? cur : cur.slice(0, ws);
    const rest = ws === -1 ? "" : cur.slice(ws + 1).trim();

    if (head === "case") {
      return { opensCase: true };
    }
    if (head === "esac") {
      closesCase = true;
      if (rest.length === 0) return { closesCase: true };
      cur = rest;
      continue;
    }
    if (STANDALONE_KEYWORDS.has(head)) {
      if (rest.length === 0) return { opensCase, closesCase };
      cur = rest;
      continue;
    }
    if (DROP_HEADER_KEYWORDS.has(head)) {
      return { opensCase, closesCase };
    }
    if (LEADING_KEYWORDS.has(head)) {
      cur = rest;
      continue;
    }
    break;
  }

  return { ...(cur.length > 0 ? { text: cur } : {}), opensCase, closesCase };
}

/**
 * Split a POSIX shell script into a structured sequence of commands and
 * balanced subshells / brace groups.
 */
export function splitShellScript(input: string, depth = 0): SplitResult {
  if (depth > 16) {
    return { nodes: [], unparseable: true, reasons: ["subshell nesting exceeds maximum depth"] };
  }

  const nodes: SplitNode[] = [];
  const reasons: string[] = [];
  let unparseable = false;

  let current = "";
  let operatorBefore: SplitOperator | undefined;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let inComment = false;
  let previousExpansionEnd = -1;
  let caseDepth = 0;
  const pendingHeredocs: HeredocMarker[] = [];

  const markPrevPipedTo = (): void => {
    const last = nodes[nodes.length - 1];
    if (last !== undefined) {
      nodes[nodes.length - 1] = { ...last, pipedTo: true };
    }
  };

  const markPrevBackground = (): void => {
    const last = nodes[nodes.length - 1];
    if (last !== undefined) {
      nodes[nodes.length - 1] = { ...last, background: true };
    }
  };

  const flushCommand = (nextOp?: SplitOperator): void => {
    const trimmed = current.trim();
    current = "";
    if (trimmed.length === 0) {
      if (nextOp === "|" || nextOp === "|&") markPrevPipedTo();
      if (nextOp === "&") markPrevBackground();
      if (nextOp !== undefined) operatorBefore = nextOp;
      return;
    }

    // Handle `case` pattern prefix like `foo) cmd` inside an active `case ... esac`.
    let working = trimmed;
    if (caseDepth > 0) {
      const patternMatch = /^[^'"()\s]+\)\s*(.*)$/s.exec(working);
      if (patternMatch) {
        working = (patternMatch[1] ?? "").trim();
        if (!working) {
          if (nextOp !== undefined) operatorBefore = nextOp;
          return;
        }
      }
    }

    const stripped = stripControlKeywords(working);
    if (stripped.opensCase) caseDepth += 1;
    if (stripped.closesCase && caseDepth > 0) caseDepth -= 1;
    if (stripped.text === undefined) {
      if (nextOp !== undefined) operatorBefore = nextOp;
      return;
    }

    // If stripping a leading keyword like `if (cmd)` or `then (cmd)` exposed a subshell,
    // parse it cleanly by recursing on the stripped segment!
    if (stripped.text.startsWith("(") && !stripped.text.startsWith("((")) {
      const nested = splitShellScript(stripped.text, depth + 1);
      if (nested.unparseable) {
        unparseable = true;
        reasons.push(...nested.reasons);
      }
      for (const n of nested.nodes) {
        nodes.push({
          ...n,
          ...(operatorBefore === undefined ? {} : { operatorBefore }),
          pipedFrom: operatorBefore === "|" || operatorBefore === "|&",
          pipedTo: nextOp === "|" || nextOp === "|&",
          background: nextOp === "&",
        });
      }
      if (nextOp !== undefined) operatorBefore = nextOp;
      return;
    }

    if (isPureAssignmentSegment(stripped.text)) {
      if (nextOp !== undefined) operatorBefore = nextOp;
      return;
    }

    // Detect unmatched closing paren outside case blocks and function declarations.
    if (caseDepth === 0 && hasStrayUnquotedCloseParen(stripped.text)) {
      unparseable = true;
      reasons.push("unbalanced closing parenthesis in shell segment");
    }

    nodes.push({
      kind: "command",
      raw: stripped.text,
      ...(operatorBefore === undefined ? {} : { operatorBefore }),
      pipedFrom: operatorBefore === "|" || operatorBefore === "|&",
      pipedTo: nextOp === "|" || nextOp === "|&",
      background: nextOp === "&",
    });

    if (nextOp !== undefined) operatorBefore = nextOp;
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (inComment) {
      if (ch === "\n") {
        inComment = false;
        if (pendingHeredocs.length > 0) {
          current += "\n";
          let cursor = i + 1;
          for (const marker of pendingHeredocs) {
            const bodyEnd = consumeHeredocBody(input, cursor, marker);
            current += input.slice(cursor, bodyEnd);
            cursor = bodyEnd;
          }
          pendingHeredocs.length = 0;
          flushCommand("\n");
          i = cursor - 1;
          continue;
        }
        flushCommand("\n");
      }
      continue;
    }

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (ch === "\\" && !inSingle) {
      // Fold POSIX line continuations outside heredocs.
      if (next === "\n") {
        i += 1;
        continue;
      }
      if (next === "\r" && input[i + 2] === "\n") {
        i += 2;
        continue;
      }
      escaped = true;
      current += ch;
      continue;
    }

    if (isShellCommentStart(input, i, inSingle, inDouble, previousExpansionEnd)) {
      inComment = true;
      continue;
    }

    if (!inSingle) {
      const exp = readShellExpansion(input, i, !inDouble);
      if (exp) {
        if (exp.malformed) {
          unparseable = true;
          reasons.push("unclosed or malformed shell expansion");
        }
        current += input.slice(i, exp.end);
        previousExpansionEnd = exp.end;
        i = exp.end - 1;
        continue;
      }
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }

    if (inSingle || inDouble) {
      current += ch;
      continue;
    }

    // Outside quotes: check for balanced subshell `( ... )` or brace group `{ ...; }` at command head.
    const currentTrimmed = current.trim();
    const atCommandHead =
      currentTrimmed.length === 0 ||
      LEADING_KEYWORDS.has(currentTrimmed);

    if (ch === "(" && atCommandHead) {
      // Check if this is arithmetic `(( ... ))`.
      const isDoubleOpen = next === "(";
      const match = findMatchingGroupEnd(input, i, "(");
      if (!match.ok) {
        unparseable = true;
        reasons.push("unbalanced subshell parenthesis `(`");
        current += input.slice(i);
        break;
      }
      if (isDoubleOpen && input[match.closeIndex - 1] === ")") {
        // Verify inner paren closes at closeIndex - 1 (true arithmetic `(( expr ))`).
        const innerMatch = findMatchingGroupEnd(input, i + 1, "(");
        if (innerMatch.ok && innerMatch.closeIndex === match.closeIndex - 1) {
          current += input.slice(i, match.closeIndex + 1);
          i = match.closeIndex;
          continue;
        }
      }

      const innerScript = input.slice(i + 1, match.closeIndex);
      const trailing = scanTrailingRedirects(input, match.closeIndex + 1);
      if (trailing.invalidTrailing) {
        unparseable = true;
        reasons.push("unexpected tokens after closing subshell `)`");
      }

      const nested = splitShellScript(innerScript, depth + 1);
      if (nested.unparseable) {
        unparseable = true;
        reasons.push(...nested.reasons);
      }

      // Peek at what operator follows the subshell + trailing redirects.
      let afterIdx = trailing.nextIndex;
      while (afterIdx < input.length && (input[afterIdx] === " " || input[afterIdx] === "\t")) {
        afterIdx += 1;
      }
      const nextChar = input[afterIdx];
      const nextChar2 = input[afterIdx + 1];
      let nextOp: SplitOperator | undefined;
      let consumedOpLen = 0;
      if (nextChar === "&" && nextChar2 === "&") {
        nextOp = "&&";
        consumedOpLen = 2;
      } else if (nextChar === "|" && nextChar2 === "|") {
        nextOp = "||";
        consumedOpLen = 2;
      } else if (nextChar === "|" && nextChar2 === "&") {
        nextOp = "|&";
        consumedOpLen = 2;
      } else if (nextChar === "|") {
        nextOp = "|";
        consumedOpLen = 1;
      } else if (nextChar === ";") {
        nextOp = ";";
        consumedOpLen = 1;
      } else if (nextChar === "&") {
        nextOp = "&";
        consumedOpLen = 1;
      } else if (nextChar === "\n") {
        nextOp = "\n";
        consumedOpLen = 1;
      }

      current = "";
      nodes.push({
        kind: "subshell",
        body: nested.nodes,
        trailingRedirects: trailing.redirects,
        braceGroup: false,
        ...(operatorBefore === undefined ? {} : { operatorBefore }),
        pipedFrom: operatorBefore === "|" || operatorBefore === "|&",
        pipedTo: nextOp === "|" || nextOp === "|&",
        background: nextOp === "&",
      });
      if (nextOp !== undefined) operatorBefore = nextOp;
      i = afterIdx + consumedOpLen - 1;
      continue;
    }

    if (ch === "{" && atCommandHead && /[\s\n]/.test(next ?? "")) {
      const match = findMatchingGroupEnd(input, i, "{");
      if (!match.ok) {
        unparseable = true;
        reasons.push("unbalanced brace group `{`");
        current += input.slice(i);
        break;
      }
      const innerScript = input.slice(i + 1, match.closeIndex);
      const trailing = scanTrailingRedirects(input, match.closeIndex + 1);
      if (trailing.invalidTrailing) {
        unparseable = true;
        reasons.push("unexpected tokens after closing brace group `}`");
      }
      const nested = splitShellScript(innerScript, depth + 1);
      if (nested.unparseable) {
        unparseable = true;
        reasons.push(...nested.reasons);
      }

      let afterIdx = trailing.nextIndex;
      while (afterIdx < input.length && (input[afterIdx] === " " || input[afterIdx] === "\t")) {
        afterIdx += 1;
      }
      const nextChar = input[afterIdx];
      const nextChar2 = input[afterIdx + 1];
      let nextOp: SplitOperator | undefined;
      let consumedOpLen = 0;
      if (nextChar === "&" && nextChar2 === "&") {
        nextOp = "&&";
        consumedOpLen = 2;
      } else if (nextChar === "|" && nextChar2 === "|") {
        nextOp = "||";
        consumedOpLen = 2;
      } else if (nextChar === "|" && nextChar2 === "&") {
        nextOp = "|&";
        consumedOpLen = 2;
      } else if (nextChar === "|") {
        nextOp = "|";
        consumedOpLen = 1;
      } else if (nextChar === ";") {
        nextOp = ";";
        consumedOpLen = 1;
      } else if (nextChar === "&") {
        nextOp = "&";
        consumedOpLen = 1;
      } else if (nextChar === "\n") {
        nextOp = "\n";
        consumedOpLen = 1;
      }

      current = "";
      nodes.push({
        kind: "subshell",
        body: nested.nodes,
        trailingRedirects: trailing.redirects,
        braceGroup: true,
        ...(operatorBefore === undefined ? {} : { operatorBefore }),
        pipedFrom: operatorBefore === "|" || operatorBefore === "|&",
        pipedTo: nextOp === "|" || nextOp === "|&",
        background: nextOp === "&",
      });
      if (nextOp !== undefined) operatorBefore = nextOp;
      i = afterIdx + consumedOpLen - 1;
      continue;
    }

    // Track heredoc markers on the current line so their bodies stay attached verbatim.
    if (ch === "<" && next === "<") {
      const parsed = parseHeredocMarkerAt(input, i);
      if (parsed) {
        pendingHeredocs.push(parsed.marker);
        current += input.slice(i, parsed.nextIndex);
        i = parsed.nextIndex - 1;
        continue;
      }
    }

    // Keep redirect two-char operators atomic (`>|`, `>&`, `<&`, `&>`).
    if (
      (ch === ">" && (next === "|" || next === "&")) ||
      (ch === "<" && next === "&") ||
      (ch === "&" && next === ">")
    ) {
      current += input.slice(i, i + 2);
      i += 1;
      continue;
    }

    // `&&` and `||`
    if (ch === "&" && next === "&") {
      flushCommand("&&");
      i += 1;
      continue;
    }
    if (ch === "|" && next === "|") {
      flushCommand("||");
      i += 1;
      continue;
    }
    // `|&` and `|`
    if (ch === "|") {
      if (next === "&") {
        flushCommand("|&");
        i += 1;
      } else {
        flushCommand("|");
      }
      continue;
    }
    // `;` and `&`
    if (ch === ";") {
      // Handle `;;` case-branch terminator cleanly.
      if (caseDepth > 0 && next === ";") {
        flushCommand(";");
        i += 1;
        continue;
      }
      flushCommand(";");
      continue;
    }
    if (ch === "&") {
      flushCommand("&");
      continue;
    }

    // Newline separator (first consume any queued heredoc bodies for this line!).
    if (ch === "\n" || (ch === "\r" && next === "\n")) {
      const nlStep = ch === "\r" ? 1 : 0;
      if (pendingHeredocs.length > 0) {
        current += "\n";
        let cursor = i + nlStep + 1;
        for (const marker of pendingHeredocs) {
          const bodyEnd = consumeHeredocBody(input, cursor, marker);
          current += input.slice(cursor, bodyEnd);
          cursor = bodyEnd;
        }
        pendingHeredocs.length = 0;
        flushCommand("\n");
        i = cursor - 1;
        continue;
      }
      flushCommand("\n");
      i += nlStep;
      continue;
    }

    current += ch;
  }

  if (inSingle || inDouble || escaped) {
    unparseable = true;
    reasons.push("unclosed quote or trailing escape in shell command");
  }

  flushCommand();

  return { nodes, unparseable, reasons };
}

function hasStrayUnquotedCloseParen(segment: string): boolean {
  // Ignore heredoc body lines.
  const firstLine = segment.includes("\n") && segment.includes("<<") ? segment.slice(0, segment.indexOf("\n")) : segment;
  // Allow shell function definitions like `foo() { ... }` or `foo()`.
  if (/^[A-Za-z_][A-Za-z0-9_]*\(\)\s*/.test(firstLine)) return false;

  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let parenDepth = 0;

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
    if (!inSingle) {
      const exp = readShellExpansion(firstLine, i, !inDouble);
      if (exp) {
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
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") {
      if (parenDepth === 0) return true;
      parenDepth -= 1;
    }
  }
  return parenDepth !== 0;
}
