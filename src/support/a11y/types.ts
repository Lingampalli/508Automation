/**
 * AIDE-508 scan artifact contract. schemaVersion 'scan.v1'.
 *
 * These are structural types only - the scan layer carries no runtime validation
 * dependency so it stays cheap to load inside every Cucumber worker. Validation
 * happens at the triage boundary (packages/a11y-triage validates on ingest with zod),
 * which is where a malformed artifact actually matters.
 */

export const SCAN_SCHEMA_VERSION = 'scan.v1' as const;

export type Impact = 'critical' | 'serious' | 'moderate' | 'minor';

export interface RunContext {
  /** Jenkins parent build number - all child jobs share this. */
  buildNumber: string;
  /** Child job shard identity, normally the cucumber tag that spun up the node. */
  shardId: string;
  jobName: string;
  nodeName: string;
  gitSha: string;
  gitBranch: string;
  environment: string;
  regressionType: string;
  startedAt: string;
}

export interface PageContext {
  /** Stable, human-readable key for this page state. Drives artifact naming and coverage. */
  pageKey: string;
  /** The normalised route this page collapsed to, e.g. '/application/:id'. */
  canonicalPath: string;
  url: string;
  /** URL with query string and fragment stripped - safer for grouping. */
  urlPath: string;
  title: string;
  viewport: { width: number; height: number; label: string };
  theme: string;
  locale: string;
  scenarioName: string;
  scenarioTags: string[];
  featureUri: string;
  /** Free-form label for a distinct page state, e.g. 'modal-open'. */
  stateLabel: string;
  capturedAt: string;
}

export interface SettleReport {
  domContentLoaded: boolean;
  networkIdle: boolean;
  networkIdleTimedOut: boolean;
  fontsReady: boolean;
  animationsDisabled: boolean;
  quietPeriodMs: number;
  durationMs: number;
}

export interface StyleProbe {
  [property: string]: string;
}

export interface AriaSnapshot {
  role: string | null;
  tag: string;
  attributes: Record<string, string>;
  accessibleName: string | null;
  disabled: boolean;
  ariaHidden: boolean;
  focusable: boolean;
  tabIndex: number | null;
}

export interface LandmarkStep {
  tag: string;
  role: string | null;
  label: string | null;
}

export interface NodeGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
  inViewport: boolean;
  visible: boolean;
}

export interface NodeEvidence {
  /** Depth of evidence we were able to collect. 'partial' means a cross-document node. */
  depth: 'full' | 'partial';
  partialReason?: string;
  outerHtml: string;
  outerHtmlTruncated: boolean;
  /** sha256 of normalised outerHtml. Drives cache invalidation, NOT identity. */
  contentHash: string;
  stableAnchor: string | null;
  anchorPath: string;
  landmarkChain: LandmarkStep[];
  aria: AriaSnapshot;
  parentAria: AriaSnapshot | null;
  styles: StyleProbe;
  geometry: NodeGeometry | null;
  redactedFields: string[];
}

export interface CheckDatum {
  id: string;
  impact: string | null;
  message: string;
  /** axe's own measurement payload. Authoritative for contrast values. */
  data: unknown;
}

export interface ViolationNode {
  /** Stable identity. Survives cosmetic DOM shifts; changes on material markup change. */
  fingerprint: string;
  target: string[];
  /** Populated when the node lives inside a frame; target.length > 1. */
  frameChain: string[];
  html: string;
  failureSummary: string;
  /** Sorted failed check ids. Part of the fingerprint. */
  failureKey: string;
  checks: { any: CheckDatum[]; all: CheckDatum[]; none: CheckDatum[] };
  evidence: NodeEvidence;
  screenshots: { full: string | null; crop: string | null };
}

export interface Violation {
  ruleId: string;
  impact: Impact | null;
  help: string;
  helpUrl: string;
  description: string;
  tags: string[];
  /** WCAG success criteria derived from axe tags, e.g. ['1.4.3']. */
  wcagCriteria: string[];
  nodes: ViolationNode[];
  nodeCountTotal: number;
  nodeCountCaptured: number;
}

export interface NotScannable {
  kind: 'cross-origin-frame' | 'detached-frame' | 'scan-error';
  selector: string | null;
  reason: string;
}

export interface ScanArtifact {
  schemaVersion: typeof SCAN_SCHEMA_VERSION;
  scanId: string;
  run: RunContext;
  page: PageContext;
  settle: SettleReport;
  tooling: {
    axeCore: string;
    axePlaywright: string;
    playwright: string;
    scanLayer: string;
    rulesetProfileVersion: string;
    rulesetTags: string[];
    disabledRules: Array<{ rule: string; reason: string; approvedBy: string }>;
  };
  scope: { include: string[]; exclude: string[] };
  violations: Violation[];
  passCount: number;
  incompleteCount: number;
  inapplicableCount: number;
  notScannable: NotScannable[];
  screenshotBudget: { max: number; used: number; skipped: number };
  durationMs: number;
}

export interface ShardManifest {
  schemaVersion: 'shard.v1';
  run: RunContext;
  scans: Array<{ scanId: string; pageKey: string; file: string; violationCount: number; nodeCount: number }>;
  completedAt: string;
}

export interface ScanOptions {
  pageKey?: string;
  stateLabel?: string;
  include?: string[];
  exclude?: string[];
  /** Extra selector that must be visible before the scan runs. */
  settleSelector?: string;
  /** Skip the settle step entirely - only for scans of an already-stable page. */
  skipSettle?: boolean;
  themeOverride?: string;
  viewportLabelOverride?: string;
  /** Pre-resolved normalised route, supplied by the coverage layer. */
  canonicalPath?: string;
  /**
   * Scan even when this page has already been covered in this build. Use sparingly: it
   * is the escape hatch for a page whose content genuinely differs per scenario, not a
   * way to opt out of coverage dedupe wholesale (that is A11Y_DEDUPE=none).
   */
  force?: boolean;
}
