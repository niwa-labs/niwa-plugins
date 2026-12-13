/**
 * Public entry point for `@niwa-labs/continuity`.
 */

export * from "./records.ts";
export { continuityPlugin, continuityPlugin as continuity } from "./plugin.ts";
export type { ContinuityController, ContinuityOptions } from "./plugin.ts";
export { CONTINUITY_MIGRATIONS } from "./migrations.ts";
export * from "./schema.ts";
export { classifySource } from "./classifier.ts";
export type { ClassificationResult, PreviousClassification, SourceClassificationInput } from "./classifier.ts";
export {
  DEFAULT_HOST_CONFIG,
  HOST_SCOPE,
  computeDistillSchedule,
  defaultDeterministicExtractor,
  findUtf8ByteRange,
  maskSensitiveQuote,
  resolveProfile,
} from "./distill.ts";
export type { DistillExtractor, ExtractedCapsuleDraft, ExtractedCitation, ExtractedPointDraft } from "./distill.ts";
export {
  containsSecret,
  containsUntrustedInstruction,
  defaultDreamVerifier,
  queryFactAsOf,
  scoreDreamFeatures,
  setMemoryBinding,
  startDreamRun,
  applyDreamOps,
  topologicalOrderOps,
} from "./dream.ts";
export type {
  DreamMemoryPort,
  DreamMemorySnapshot,
  DreamVerifier,
  DreamVerifierInput,
  DreamVerifierResult,
  MemoryBindingConfig,
} from "./dream.ts";
export { createHostSourcePort, defaultScopeResolver } from "./sources.ts";
export type {
  IsolatedHandoffRequest,
  IsolatedHandoffResponse,
  ObservedSessionMetadata,
  ReadRangeResult,
  ReadRecordBytesResult,
  ScopeResolution,
  ScopeResolver,
  SourcePort,
  TranscriptEntry,
} from "./sources.ts";
export { canonicalFactKey, evaluateAtom, evaluateCondition } from "./returns.ts";
export type { CommitmentLookup, CommitmentStatusValue } from "./returns.ts";
export type { ObservedCommitment } from "./detectors.ts";
