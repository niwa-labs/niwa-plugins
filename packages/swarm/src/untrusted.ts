/**
 * Escape untrusted prompt markup so board text, previews, and handoffs can never open or close
 * transcript control tags (`system-reminder`, `system`, `developer`, `instruction`, and any
 * `niwa-*` tag). Only the matching tag delimiters are turned into HTML entities; ordinary prose
 * and code remain readable.
 */
const UNTRUSTED_TAG_RE =
  /<(\/?)(system-reminder|system|developer|instruction|niwa-[a-z0-9][a-z0-9._:-]*)(?=[\s/>])([^>]*)>/gi;

export function escapeUntrustedTags(text: string): string {
  return text.replace(
    UNTRUSTED_TAG_RE,
    (_match, slash: string, name: string, rest: string) => `&lt;${slash}${name}${rest}&gt;`,
  );
}
