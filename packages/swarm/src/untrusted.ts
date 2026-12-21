/**
 * Escape untrusted prompt markup so board text, previews, and handoffs can never open or close
 * transcript control tags (`system-reminder`, `system`, `developer`, `instruction`, and any
 * `niwa-*` tag). Tags are scanned with attribute quotes in mind, tolerate whitespace after `<`
 * or `</`, and escape malformed unclosed openings without leaving a raw delimiter.
 */
const TARGET_NAME_RE = /^(?:system-reminder|system|developer|instruction|niwa-[a-z0-9._:-]*)(?=$|[\s/>])/i;

function isSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

export function escapeUntrustedTags(text: string): string {
  let out = "";
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf("<", cursor);
    if (start === -1) {
      out += text.slice(cursor);
      break;
    }
    out += text.slice(cursor, start);
    let at = start + 1;
    while (isSpace(text[at])) at += 1;
    if (text[at] === "/") {
      at += 1;
      while (isSpace(text[at])) at += 1;
    }
    const name = TARGET_NAME_RE.exec(text.slice(at))?.[0];
    if (name === undefined) {
      out += "<";
      cursor = start + 1;
      continue;
    }
    at += name.length;
    let quote: string | undefined;
    let end = at;
    for (; end < text.length; end += 1) {
      const ch = text[end];
      if (quote !== undefined) {
        if (ch === quote) quote = undefined;
        continue;
      }
      if (ch === "\"" || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === ">") break;
    }
    if (end >= text.length) {
      // An unclosed control-tag opener still loses its `<` so it cannot become a tag later.
      out += "&lt;";
      cursor = start + 1;
      continue;
    }
    const segment = text.slice(start, end + 1);
    out += segment.replace(/</g, "&lt;").replace(/>/g, "&gt;");
    cursor = end + 1;
  }
  return out;
}
