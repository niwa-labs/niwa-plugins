/**
 * Lexical scanner for POSIX shell comments and expansion boundaries
 * (`$(...)`, `$((...))`, backticks, and process substitutions `<(...)` / `>(...)`).
 */

export interface ShellExpansion {
  readonly end: number;
  readonly script: string;
  readonly kind: "command" | "arithmetic" | "process";
  readonly malformed: boolean;
}

function isCharEscaped(input: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && input[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

/**
 * Determine whether `#` at `index` opens an unquoted POSIX shell comment.
 * Callers track quote state; escaped `#` and mid-word `#` never start comments.
 */
export function isShellCommentStart(
  input: string,
  index: number,
  inSingleQuote: boolean,
  inDoubleQuote: boolean,
  previousExpansionEnd = -1,
): boolean {
  if (inSingleQuote || inDoubleQuote || input[index] !== "#") return false;
  let previous = index - 1;
  while (previous >= 0 && input[previous] === "\n") {
    const newlineStart = input[previous - 1] === "\r" ? previous - 1 : previous;
    if (!isCharEscaped(input, newlineStart)) break;
    previous = newlineStart - 2;
  }
  if (previous < 0) return true;
  if (input[previous] === ")") {
    return previous + 1 !== previousExpansionEnd && !isCharEscaped(input, previous);
  }
  return /[ \t\n;&|(]/.test(input[previous] ?? "") && !isCharEscaped(input, previous);
}

export function findShellCommentLineEnd(input: string, start: number): number {
  const lf = input.indexOf("\n", start);
  return lf === -1 ? input.length : lf;
}

/**
 * Scan a command substitution (`$(...)` or `` `...` ``), arithmetic expansion
 * (`$((...))`), or process substitution (`<(...)` / `>(...)`) starting at `start`.
 * Unclosed or over-nested expansions consume to end-of-input and return `malformed: true`.
 */
export function readShellExpansion(
  input: string,
  start: number,
  allowProcessSubstitution = true,
  nesting = 0,
): ShellExpansion | undefined {
  const backtick = input[start] === "`";
  const isProcSub =
    allowProcessSubstitution &&
    (input[start] === "<" || input[start] === ">") &&
    input[start + 1] === "(";
  const isDollarParen = input[start] === "$" && input[start + 1] === "(";
  if (!backtick && !isProcSub && !isDollarParen) return undefined;

  const arithmetic = isDollarParen && input[start + 2] === "(";
  const bodyStart = start + (backtick ? 1 : arithmetic ? 3 : 2);
  const kind: ShellExpansion["kind"] = arithmetic ? "arithmetic" : isProcSub ? "process" : "command";

  const malformed = (): ShellExpansion => ({
    end: input.length,
    script: input.slice(bodyStart),
    kind,
    malformed: true,
  });

  if (nesting > 64) return malformed();

  let quote: "'" | '"' | undefined;
  let previousExpansionEnd = -1;
  let depth = 1;

  for (let i = bodyStart; i < input.length; i += 1) {
    const char = input[i];
    if (char === "\\" && (backtick || quote !== "'")) {
      i += 1;
      continue;
    }
    if (backtick) {
      if (char === "`") {
        return {
          end: i + 1,
          script: input.slice(bodyStart, i).replace(/\\([$`\\])/g, "$1"),
          kind,
          malformed: false,
        };
      }
      continue;
    }
    if (isShellCommentStart(input, i, quote === "'", quote === '"', previousExpansionEnd)) {
      i = findShellCommentLineEnd(input, i);
      continue;
    }
    if (char === "'" && quote !== '"') {
      quote = quote ? undefined : "'";
      continue;
    }
    if (quote === "'") continue;
    const nested = readShellExpansion(input, i, !quote, nesting + 1);
    if (nested) {
      if (nested.malformed) return malformed();
      previousExpansionEnd = nested.end;
      i = nested.end - 1;
      continue;
    }
    if (char === '"') {
      quote = quote ? undefined : '"';
      continue;
    }
    if (quote) continue;
    if (char === "(") depth += 1;
    if (char === ")" && (depth -= 1) === 0) {
      if (arithmetic && input[i + 1] !== ")") return malformed();
      return {
        end: i + (arithmetic ? 2 : 1),
        script: input.slice(bodyStart, i),
        kind,
        malformed: false,
      };
    }
  }
  return malformed();
}
