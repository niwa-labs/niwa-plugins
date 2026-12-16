import { RetryEffectSchema } from "@niwa-labs/niwa/sessions/records";

/** Opt one tracked turn into rate-limit retries. The original attempt counts. */
export function retry({ maxAttempts }: { maxAttempts: number }): Readonly<{ name: "retry"; maxAttempts: number }> {
  return Object.freeze(RetryEffectSchema.parse({ name: "retry", maxAttempts }));
}
