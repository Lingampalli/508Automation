export { runScan } from './scanner.js';
export type { ScanMeta, ScanResultSummary } from './scanner.js';
export { getPage, setPageAccessor, hasPage } from './pageRef.js';
export { getConfig, getRuleset, getPiiFields, hasPiiConfig, isVisualRule, outputDir, shardId, validateRuleset } from './config.js';
export { computeFingerprint, contentHash, normaliseHtml, normaliseSelector, buildFailureKey, isVolatileIdentifier } from './fingerprint.js';
export { flushShardManifest, scansDir, screenshotsDir, shardsDir, buildRunContext } from './artifact.js';
export {
  setScenarioContext,
  getScenarioContext,
  clearScenarioContext,
  markScanned,
  hasA11yTag,
} from './scenarioContext.js';
export { scanCurrentPage, a11yAutoScan } from './api.js';
export { a11ySelfCheck, type SelfCheckResult } from './selfCheck.js';
export {
  canonicalPageKey,
  canonicalPagePath,
  looksLikeIdentifier,
  sanitisePageKey,
  DEFAULT_PAGE_IDENTITY,
  type PageIdentityConfig,
  type CanonicalPath,
} from './pageIdentity.js';
export {
  claimPage,
  completeClaim,
  releaseClaim,
  recordSkip,
  flushCoverage,
  claimKeyFor,
  localSkipCount,
  type ClaimKey,
  type ClaimRecord,
  type ClaimOutcome,
} from './coverage.js';
export * from './types.js';
