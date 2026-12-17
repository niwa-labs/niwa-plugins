import { createHash } from "node:crypto";
import { z } from "zod";

export interface VisualInput {
  /** A retry of the same capture must retrieve the original fixture for this key. */
  key: string;
  cwd: string;
  run: string;
  phase: "before" | "after";
  revision?: string;
  signal: AbortSignal;
}

/** A trusted checkout fixture producing a small, sanitized PNG. No browser profile or URL is supplied by the agent. */
export interface VisualScenario {
  id: string;
  title: string;
  width: number;
  height: number;
  theme: "light" | "dark";
  capture: (input: VisualInput) => Promise<Uint8Array>;
}

const description = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/), title: z.string().trim().min(1).max(120),
  width: z.int().min(1).max(4096), height: z.int().min(1).max(4096), theme: z.enum(["light","dark"]),
});

export const Snapshot = description.extend({
  phase: z.enum(["before","after"]),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  png: z.string().min(1).max(61440),
});

export function validateScenarios(list: readonly VisualScenario[]) {
  const keys = new Set<string>();
  for (const item of list) {
    const { id } = description.parse(item);
    if (keys.has(id) || typeof item.capture !== "function") throw new Error("Invalid or repeated visual scenario: " + id);
    keys.add(id);
  }
}

// Each image fits a single explicit workflow.inspect step. Images stay out of the
// agent response, notification payloads and shared board evidence.
export async function capture(scenario: VisualScenario, input: VisualInput) {
  input.signal.throwIfAborted();
  const bytes = Buffer.from(await scenario.capture(input));
  input.signal.throwIfAborted();
  if (bytes.length > 45 * 1024 || bytes.length < 57 || bytes.readBigUInt64BE() !== 0x89504e470d0a1a0an ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii",12,16) !== "IHDR" ||
      bytes.readUInt32BE(16) !== scenario.width || bytes.readUInt32BE(20) !== scenario.height ||
      bytes.toString("ascii",bytes.length-8,bytes.length-4) !== "IEND")
    throw new Error("Expected a sanitized PNG for the configured viewport, at most 45 KiB");
  return { ...description.parse(scenario), phase: input.phase,
    hash: createHash("sha256").update(bytes).digest("hex"), png: bytes.toString("base64") };
}
