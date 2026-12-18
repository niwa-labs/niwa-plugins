/**
 * Public entry point for `@niwa-labs/niwa-continuity`.
 */

export * from "./records.ts";
export { continuityPlugin, continuityPlugin as continuity, localWallClock, nextDreamWallClockMs } from "./plugin.ts";
export type { ContinuityController, ContinuityOptions, DreamScheduleConfig } from "./plugin.ts";
export { CONTINUITY_MIGRATIONS } from "./migrations.ts";
export * from "./schema.ts";
export { classifySource } from "./classifier.ts";
export type { ClassificationResult, PreviousClassification, SourceClassificationInput } from "./classifier.ts";
export {
  DEFAULT_HOST_CONFIG,
  HOST_SCOPE,
  buildObserverTranscriptDigest,
  buildWarmHandoffPrompt,
  computeDistillSchedule,
  createNiwaObserverExtractor,
  defaultDeterministicExtractor,
  findUtf8ByteRange,
  isCleanSourceLabel,
  isMachineNoise,
  maskSensitiveQuote,
  parseObserverJsonToDraft,
  resolveProfile,
  sanitizeDisplayLine,
} from "./distill.ts";
export type {
  DistillExtractor,
  ExtractedCapsuleDraft,
  ExtractedCitation,
  ExtractedPointDraft,
  NiwaObserverExtractorOptions,
} from "./distill.ts";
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
export {
  HANDOFF_PROMPT_MARKER,
  cleanTranscriptText,
  createHostSourcePort,
  defaultScopeResolver,
  extractRecordText,
  loadSelfSessions,
  normalizeScopeFromCwd,
  persistSelfSession,
  registerSelfSession,
  rememberSelfSession,
  selfSessionIdentities,
} from "./sources.ts";
export type {
  HostSourcePortOptions,
  IsolatedHandoffRequest,
  IsolatedHandoffResponse,
  ObservedSessionMetadata,
  ReadRangeResult,
  ReadRecordBytesResult,
  ScopeResolution,
  ScopeResolver,
  SourcePort,
  SourceRow,
  TranscriptEntry,
  WarmHandoffRequest,
  WarmHandoffResponse,
} from "./sources.ts";
export { canonicalFactKey, evaluateAtom, evaluateCondition } from "./returns.ts";
export type { CommitmentLookup, CommitmentStatusValue } from "./returns.ts";
export type { ObservedCommitment } from "./detectors.ts";
