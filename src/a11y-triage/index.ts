export { runTriage, type RunResult } from './engine';
export { ingestScans, type FindingGroup, type IngestResult } from './ingest';
export { resolveOptions, type ResolvedOptions, type CliFlags } from './config';
export { AuditLog, verifyAuditLog, readRecords, type AuditRecord, type VerifyResult } from './auditLog';
export {
  loadSuppressions,
  coverageFor,
  daysToExpiry,
  suppressionTemplate,
  suppressionsPath,
  type SuppressionRecord,
  type LoadedSuppressions,
  type Coverage,
} from './suppressions';
export { checkApproval, requiredRoles, rolesOf, type ApprovalCheck } from './policy';
export { buildQueue, type QueueItem } from './queue';
export { renderReviewPage } from './reviewPage';
export { computeScanReport, renderScanReport, type ScanReportStats } from './scanReport';
export { Budget, type BudgetLimits, type BudgetState } from './budget';
export { VerdictCache, type CacheEntry, type CacheKeyInput } from './cache';
export {
  BedrockTransport,
  DryRunTransport,
  FatalBedrockError,
  SchemaRepairFailure,
  MAX_IMAGE_BYTES,
  type Transport,
  type TransportResult,
  type TransportOptions,
} from './bedrock';
export { loadSystemPrompt, buildUserMessage, type LoadedPrompt } from './prompt';
export {
  ingestAxeDirectory,
  adaptAxeResults,
  extractResults,
  wcagCriteriaFromTags,
  type AxeResults,
  type AxeMeta,
  type AdaptOptions,
  type AdaptResult,
  type IngestAxeSummary,
} from './fromAxe';
export {
  computeFingerprint,
  buildFailureKey,
  contentHash,
  normaliseHtml,
  normaliseSelector,
  anchorFromHtml,
  canonicalPathFromUrl,
  sanitisePageKey,
  isVolatileIdentifier,
  type FingerprintInput,
} from './identity';
export { readPageCoverage, type PageCoverage, type CoveredPage } from './coverage';
export { runEval, seedGolden, loadGolden, goldenDir, type EvalReport, type GoldenEntry } from './eval';
export * from './schema';
