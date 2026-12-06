export { runTriage, type RunResult } from './engine.js';
export { ingestScans, type FindingGroup, type IngestResult } from './ingest.js';
export { resolveOptions, type ResolvedOptions, type CliFlags } from './config.js';
export { AuditLog, verifyAuditLog, readRecords, type AuditRecord, type VerifyResult } from './auditLog.js';
export {
  loadSuppressions,
  coverageFor,
  daysToExpiry,
  suppressionTemplate,
  suppressionsPath,
  type SuppressionRecord,
  type LoadedSuppressions,
  type Coverage,
} from './suppressions.js';
export { checkApproval, requiredRoles, rolesOf, type ApprovalCheck } from './policy.js';
export { buildQueue, type QueueItem } from './queue.js';
export { renderReviewPage } from './reviewPage.js';
export { computeScanReport, renderScanReport, type ScanReportStats } from './scanReport.js';
export { Budget, type BudgetLimits, type BudgetState } from './budget.js';
export { VerdictCache, type CacheEntry, type CacheKeyInput } from './cache.js';
export {
  BedrockTransport,
  DryRunTransport,
  FatalBedrockError,
  SchemaRepairFailure,
  MAX_IMAGE_BYTES,
  type Transport,
  type TransportResult,
  type TransportOptions,
} from './bedrock.js';
export { loadSystemPrompt, buildUserMessage, type LoadedPrompt } from './prompt.js';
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
} from './fromAxe.js';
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
} from './identity.js';
export { readPageCoverage, type PageCoverage, type CoveredPage } from './coverage.js';
export { runEval, seedGolden, loadGolden, goldenDir, type EvalReport, type GoldenEntry } from './eval.js';
export * from './schema.js';
