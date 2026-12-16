// Shared helpers for parsing memory records, identifying note sources, and representing digest/share state.

import { stableJson } from "@niwa-labs/niwa/core";
import type { StoredRecord } from "@niwa-labs/niwa/core";
import type { TurnAuthor } from "@niwa-labs/niwa/agent/records";

import type { NoteSource } from "./records.ts";

/** A record type with its schema: what the module parses a stored record with. */
interface Typed<T> {
  readonly name: string;
  readonly schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } };
}

/** The data of a stored record of a type, or undefined when it is of another type or does not parse. */
export function dataAs<T>(stored: StoredRecord, type: Typed<T>): T | undefined {
  if (stored.type !== type.name) return undefined;
  const parsed = type.schema.safeParse(stored.data);
  return parsed.success ? parsed.data : undefined;
}

/** A digest taken into a memory: where it is in the journal, and what it tells of. */
export interface TakenDigest {
  readonly turn: string;
  readonly record: string;
  readonly session: string;
  readonly project?: string;
  /** The position where it was taken. */
  readonly seq: number;
}

/**
 * What a source counts as: a session or a record is one source whoever read it; a conclusion is one
 * source for each writer who drew it; the owner's word is one.
 */
export function sourceKey(source: NoteSource, by: TurnAuthor): string {
  switch (source.kind) {
    case "owner":
      return "owner";
    case "inferred":
      return stableJson(["inferred", by]);
    case "session":
      return stableJson(["session", source.session]);
    case "record":
      return stableJson(["record", source.record]);
  }
}

/** Where the owner's word on a note leaving for an address stands: asked, or answered. */
export type ShareState = "asked" | "allowed" | "refused";
