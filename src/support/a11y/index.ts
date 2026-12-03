export { runScan } from './scanner';
export type { ScanMeta, ScanResultSummary } from './scanner';
export { getPage, setPageAccessor, hasPage } from './pageRef';
export { getConfig, getRuleset, getPiiFields, hasPiiConfig, isVisualRule, outputDir, shardId, validateRuleset } from './config';
export { computeFingerprint, contentHash, normaliseHtml, normaliseSelector, buildFailureKey, isVolatileIdentifier } from './fingerprint';
export { flushShardManifest, scansDir, screenshotsDir, shardsDir, buildRunContext } from './artifact';
export {
  setScenarioContext,
  getScenarioContext,
  clearScenarioContext,
  markScanned,
  hasA11yTag,
} from './scenarioContext';
export { scanCurrentPage, a11yAutoScan } from './api';
export { a11ySelfCheck, type SelfCheckResult } from './selfCheck';
export {
  canonicalPageKey,
  canonicalPagePath,
  looksLikeIdentifier,
  sanitisePageKey,
  DEFAULT_PAGE_IDENTITY,
  type PageIdentityConfig,
  type CanonicalPath,
} from './pageIdentity';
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
} from './coverage';
export * from './types';
