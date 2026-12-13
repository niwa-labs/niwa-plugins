// Safe presentation, sanitization, and size guards for Swarm Studio.
// Never pass sanitized display labels back to the host as identifiers or evidence.

export const MAX_ENVELOPE_BYTES = 65_536;
export const TARGET_ENVELOPE_BYTES = 48_000;
export const MAX_INLINE_TEXT_BYTES = 8_192;

const encoder = new TextEncoder();

export function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

const ANSI_RE = /\u001b\[[\d;?]*[ -/]*[@-~]/g;
const CTRL_INLINE_RE = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const CTRL_MULTILINE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

const PATH_RE =
  /((?:[a-z]:)?[\\/](?:Users|home|private|var|tmp|opt|mnt|Volumes|root|workspace|workspaces)[\\/]|~[\\/]|file:\/\/)[^\n]*/i;

const TECHNICAL_ENVELOPE_RE =
  /(?:^\s*[\[{]|[{\[]\s*(?:["'{\[\]}]|-?\d+[,\]]|(?:true|false|null)[,\]])|["'](?:kind|callId|CommandLine|input|target|toolSummary|locator|type|content)["']\s*:|["'][^"'\s]{1,60}["']\s*:\s*["'{[]|<\/?[a-z][\w:-]*(?:\s|\/?>|$)|<\?xml|<!\[CDATA|&lt;\/?[\w-]+|```|^(\$ |cmd:|bash -c|zsh -c)|(?:^|\s)(?:grep|rg|cd|cat|sed|git diff)\s+[-./]|(?:[\\/][\w.-]+){5,})/i;

export function stripUnsafeInline(raw: string): string {
  return raw.replace(ANSI_RE, "").replace(CTRL_INLINE_RE, " ").replace(/\s+/g, " ").trim();
}

export function stripUnsafeMultiline(raw: string): string {
  return raw
    .replace(ANSI_RE, "")
    .replace(/\r\n?/g, "\n")
    .replace(CTRL_MULTILINE_RE, "")
    .trim();
}

export function clipText(text: string, max: number): string {
  if (max <= 1) return text.slice(0, max);
  return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
}

export function isTechnicalPayload(value: unknown): boolean {
  if (typeof value !== "string") return value != null && typeof value === "object";
  const plain = stripUnsafeInline(value.slice(0, 32_000)).replace(/\\+(["/])/g, "$1");
  return (
    value.length > 32_000 ||
    PATH_RE.test(plain) ||
    TECHNICAL_ENVELOPE_RE.test(plain) ||
    /\S{125}/.test(plain)
  );
}

export function rawText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return "";
  }
}

export function humanizeOrCollapse(value: unknown): string {
  const s = stripUnsafeInline(rawText(value).slice(0, 32_000)).replace(/\\+(["/])/g, "$1");
  const toolNames: Record<string, string> = {
    run_command: "Команда терминала",
    exec_command: "Команда терминала",
    edit_file: "Изменение файла",
    write_file: "Запись файла",
    read_file: "Чтение файла",
    apply_patch: "Изменение кода",
    search: "Поиск",
  };
  const name = s.match(/"name"\s*:\s*"([\w.-]+)"/)?.[1] ?? "";
  const tool = Object.hasOwn(toolNames, name)
    ? toolNames[name]
    : /tool[-_]call/i.test(s)
      ? "Вызов инструмента"
      : /tool[-_]result/i.test(s)
        ? "Результат инструмента"
        : "";
  const summary = s.match(/"(?:toolSummary|summary)"\s*:\s*"([^"\\]{3,300})"/)?.[1];
  if (summary && !isTechnicalPayload(summary)) return summary;
  if (tool) return tool;
  if (TECHNICAL_ENVELOPE_RE.test(s)) return "Техническая запись";
  if (PATH_RE.test(s)) {
    return clipText(s.split(PATH_RE)[0]?.replace(/[·:\s—-]+$/, "") ?? "", 90) || "Локальный файл";
  }
  return "Техническая запись";
}

export function cleanText(value: unknown, max = 180, fallback = ""): string {
  if (value == null) return fallback;
  const s = isTechnicalPayload(value) ? humanizeOrCollapse(value) : stripUnsafeInline(String(value));
  return clipText(s || fallback, max);
}

export function safeCaption(value: unknown, max = 200, fallback = "Снимок без подписи"): string {
  if (typeof value !== "string") return fallback;
  const stripped = stripUnsafeInline(value)
    .replace(/<[^>]*>/g, "")
    .replace(/javascript:/gi, "")
    .replace(/data:/gi, "")
    .replace(/vbscript:/gi, "")
    .trim();
  if (!stripped) return fallback;
  return clipText(stripped, max);
}

export function safeUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.replace(CTRL_INLINE_RE, "").trim();
  if (!trimmed) return null;
  // Allow safe app-relative and hash links only without protocol smuggling.
  if (trimmed.startsWith("#/")) return trimmed;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.includes("\\")) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

export function isSafeImageMime(mime: unknown): boolean {
  if (typeof mime !== "string") return false;
  return ALLOWED_IMAGE_MIMES.has(mime.split(";")[0]?.trim().toLowerCase() ?? "");
}

/**
 * Neutralize raw HTML, active embeds, and non-http(s) links in untrusted board markdown
 * before rendering through Markdown or plain text views.
 */
export function sanitizeMarkdown(raw: unknown, maxChars = 16_000): string {
  if (typeof raw !== "string") return "";
  let text = stripUnsafeMultiline(raw);
  if (text.length > maxChars) {
    text = text.slice(0, maxChars) + "\n\n…";
  }
  // Neutralize markdown images pointing to untrusted or active schemes (no automatic fetches).
  text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt: string) => {
    const label = stripUnsafeInline(alt) || "изображение";
    return `[${label}]`;
  });
  // Neutralize unsafe markdown link protocols (javascript:, data:, file:, vbscript:, etc.).
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, href: string) => {
    const checked = safeUrl(href.trim().replace(/^<|>$/g, ""));
    return checked ? `[${label}](${checked})` : label;
  });
  // Neutralize angle-bracket autolinks with non-http(s) protocols or HTML tags.
  text = text.replace(/<(\/?[a-z][\w:-]*(?:\s[^>]*)?)>/gi, (_m, inner: string) => {
    const checked = safeUrl(inner);
    if (checked) return `[${checked}](${checked})`;
    return `&lt;${inner}&gt;`;
  });
  return text;
}

export function projectLabel(value: unknown, fallback = "Проект"): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "default" || trimmed === "@host") return fallback;
  if (TECHNICAL_ENVELOPE_RE.test(trimmed.split(/[\\/]/)[0] ?? "")) return fallback;
  const parts = trimmed.replace(/^[a-z]:/i, "").split(/[\\/]/).filter(Boolean);
  if (parts.length < 1 || (/^(?:Users|home)$/i.test(parts[0] ?? "") && parts.length < 3)) {
    return fallback;
  }
  const tail = parts[parts.length - 1] ?? "";
  if (
    isTechnicalPayload(tail) ||
    /[\n\r]/.test(trimmed) ||
    /^[a-f\d-]{16,}$|^(?:scope|project)[-:][a-f\d-]{6,}$/i.test(tail) ||
    /[{}<>"'|:=]/.test(tail)
  ) {
    return fallback;
  }
  return clipText(tail, 36);
}

/**
 * Remove fenced code blocks, inline code, quoted lines, URLs, and escaped tokens
 * before scanning board posts for mentions and #seq citations.
 */
function stripIgnoredTokenRegions(body: string): string {
  let out = body.replace(/```[\s\S]*?```/g, " ");
  out = out.replace(/`[^`\n]+`/g, " ");
  out = out
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .join("\n");
  out = out.replace(/https?:\/\/\S+/gi, " ");
  out = out.replace(/\\[@#]/g, " ");
  return out;
}

export interface ParsedMention {
  readonly raw: string;
  readonly kind: "all" | "channel" | "member";
  readonly target: string;
}

export function parseMentions(body: string): ParsedMention[] {
  const cleaned = stripIgnoredTokenRegions(body);
  const found: ParsedMention[] = [];
  const seen = new Set<string>();
  const re = /(^|[\s([{"'])@(#[a-z][a-z0-9-]{0,47}|[a-z][a-z0-9-]{0,47})(?=$|[\s.,:;!?)\]}"'])/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleaned)) !== null) {
    const token = match[2];
    if (!token) continue;
    const raw = "@" + token;
    if (seen.has(raw)) continue;
    seen.add(raw);
    if (token === "all") {
      found.push({ raw, kind: "all", target: "all" });
    } else if (token.startsWith("#")) {
      found.push({ raw, kind: "channel", target: token.slice(1) });
    } else {
      found.push({ raw, kind: "member", target: token });
    }
  }
  return found;
}

export function parseCitations(body: string): number[] {
  const cleaned = stripIgnoredTokenRegions(body);
  const seqs: number[] = [];
  const seen = new Set<number>();
  const re = /(^|[\s([{"'])#([1-9]\d{0,7})(?=$|[\s.,:;!?)\]}"'])/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleaned)) !== null) {
    const num = Number(match[2]);
    if (Number.isSafeInteger(num) && num > 0 && !seen.has(num)) {
      seen.add(num);
      seqs.push(num);
    }
  }
  return seqs;
}

export function formatShortTime(at: number | null | undefined): string {
  if (!at || !Number.isFinite(at)) return "";
  try {
    return new Date(at).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function formatDateTime(at: number | null | undefined): string {
  if (!at || !Number.isFinite(at)) return "";
  try {
    return new Date(at).toLocaleString("ru", {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} с`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} мин`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr} ч ${remMin} мин` : `${hr} ч`;
}

export function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (utf8Bytes(text.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

// A stream may stop halfway through a tag, a fence or a JSON object. Never
// render the partial payload or turn it into a made-up assistant utterance.
export function bubbleText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const prose = stripUnsafeInline(raw.slice(0, 4096))
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/<([a-z][\w:-]*)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .split(/[<{\[]|`{1,2}$|&lt;/i, 1)[0]!;
  return isTechnicalPayload(prose) ? "" : cleanText(prose, 160);
}
