import { z } from 'zod';

/**
 * Schemas for everything crossing a boundary.
 *
 * Two jobs here:
 *  1. Validate scan artifacts on ingest (the scan layer writes plain objects by design,
 *     so this is the first place a malformed artifact is caught).
 *  2. Define the verdict shape, which is ALSO exported as JSON Schema and handed to
 *     Bedrock as a tool definition. One source of truth for both.
 */

/* ------------------------------- scan artifacts ------------------------------- */

export const SCAN_SCHEMA_MAJOR = 1;

const CheckDatumSchema = z.object({
  id: z.string(),
  impact: z.string().nullable(),
  message: z.string(),
  data: z.unknown().nullable(),
});

const AriaSnapshotSchema = z.object({
  role: z.string().nullable(),
  tag: z.string(),
  attributes: z.record(z.string()),
  accessibleName: z.string().nullable(),
  disabled: z.boolean(),
  ariaHidden: z.boolean(),
  focusable: z.boolean(),
  tabIndex: z.number().nullable(),
});

const NodeEvidenceSchema = z.object({
  depth: z.enum(['full', 'partial']),
  partialReason: z.string().optional(),
  outerHtml: z.string(),
  outerHtmlTruncated: z.boolean(),
  contentHash: z.string(),
  stableAnchor: z.string().nullable(),
  anchorPath: z.string(),
  landmarkChain: z.array(z.object({ tag: z.string(), role: z.string().nullable(), label: z.string().nullable() })),
  aria: AriaSnapshotSchema,
  parentAria: AriaSnapshotSchema.nullable(),
  styles: z.record(z.string()),
  geometry: z
    .object({
      x: z.number(),
      y: z.number(),
      width: z.number(),
      height: z.number(),
      inViewport: z.boolean(),
      visible: z.boolean(),
    })
    .nullable(),
  redactedFields: z.array(z.string()),
});

const ViolationNodeSchema = z.object({
  fingerprint: z.string().min(8),
  target: z.array(z.string()),
  frameChain: z.array(z.string()),
  html: z.string(),
  failureSummary: z.string(),
  failureKey: z.string(),
  checks: z.object({ any: z.array(CheckDatumSchema), all: z.array(CheckDatumSchema), none: z.array(CheckDatumSchema) }),
  evidence: NodeEvidenceSchema,
  screenshots: z.object({ full: z.string().nullable(), crop: z.string().nullable() }),
});

export const ViolationSchema = z.object({
  ruleId: z.string(),
  impact: z.enum(['critical', 'serious', 'moderate', 'minor']).nullable(),
  help: z.string(),
  helpUrl: z.string(),
  description: z.string(),
  tags: z.array(z.string()),
  wcagCriteria: z.array(z.string()),
  nodes: z.array(ViolationNodeSchema),
  nodeCountTotal: z.number(),
  nodeCountCaptured: z.number(),
});

export const ScanArtifactSchema = z.object({
  schemaVersion: z.string(),
  scanId: z.string(),
  run: z.object({
    buildNumber: z.string(),
    shardId: z.string(),
    jobName: z.string(),
    nodeName: z.string(),
    gitSha: z.string(),
    gitBranch: z.string(),
    environment: z.string(),
    regressionType: z.string(),
    startedAt: z.string(),
  }),
  page: z.object({
    pageKey: z.string(),
    canonicalPath: z.string().optional().default(''),
    url: z.string(),
    urlPath: z.string(),
    title: z.string(),
    viewport: z.object({ width: z.number(), height: z.number(), label: z.string() }),
    theme: z.string(),
    locale: z.string(),
    scenarioName: z.string(),
    scenarioTags: z.array(z.string()),
    featureUri: z.string(),
    stateLabel: z.string(),
    capturedAt: z.string(),
  }),
  settle: z.object({
    domContentLoaded: z.boolean(),
    networkIdle: z.boolean(),
    networkIdleTimedOut: z.boolean(),
    fontsReady: z.boolean(),
    animationsDisabled: z.boolean(),
    quietPeriodMs: z.number(),
    durationMs: z.number(),
  }),
  tooling: z.object({
    axeCore: z.string(),
    axePlaywright: z.string(),
    playwright: z.string(),
    scanLayer: z.string(),
    rulesetProfileVersion: z.string(),
    rulesetTags: z.array(z.string()),
    disabledRules: z.array(z.object({ rule: z.string(), reason: z.string(), approvedBy: z.string() })),
  }),
  scope: z.object({ include: z.array(z.string()), exclude: z.array(z.string()) }),
  violations: z.array(ViolationSchema),
  passCount: z.number(),
  incompleteCount: z.number(),
  inapplicableCount: z.number(),
  notScannable: z.array(z.object({ kind: z.string(), selector: z.string().nullable(), reason: z.string() })),
  screenshotBudget: z.object({ max: z.number(), used: z.number(), skipped: z.number() }),
  durationMs: z.number(),
});

export type ScanArtifact = z.infer<typeof ScanArtifactSchema>;
export type Violation = z.infer<typeof ViolationSchema>;
export type ViolationNode = z.infer<typeof ViolationNodeSchema>;

export function schemaMajorOf(schemaVersion: string): number {
  const m = /^scan\.v(\d+)$/.exec(schemaVersion);
  return m ? parseInt(m[1], 10) : NaN;
}

/* --------------------------------- verdicts ---------------------------------- */

export const VerdictKind = z.enum(['CONFIRMED', 'FALSE_POSITIVE', 'NEEDS_HUMAN']);
export const Severity = z.enum(['critical', 'serious', 'moderate', 'minor']);

export const ModelVerdictSchema = z.object({
  verdict: VerdictKind,
  confidence: z.number().min(0).max(1),
  severity: Severity,
  wcagCriteria: z.array(z.string()),
  rationale: z.string().min(20),
  userImpact: z.string().min(10),
  proposedFix: z.object({
    summary: z.string(),
    before: z.string(),
    after: z.string(),
    fileHint: z.string().optional().default(''),
    tradeoffs: z.array(z.string()).optional().default([]),
  }),
  effort: z.enum(['S', 'M', 'L']),
  falsePositiveClass: z.string().optional().default(''),
});

export type ModelVerdict = z.infer<typeof ModelVerdictSchema>;

/** The confidence below which a dismissal is not allowed to stand. */
export const FALSE_POSITIVE_CONFIDENCE_FLOOR = 0.85;

/**
 * Invariants enforced in code rather than trusted to the prompt.
 *
 * The bias rule is a compliance control, so it gets a code-level backstop that no prompt
 * edit, model swap or transport implementation can bypass. This runs in the engine on
 * every verdict - including verdicts served from cache - so there is exactly one place
 * where a dismissal can become binding, and it is this function.
 */
export function enforceVerdictInvariants(v: ModelVerdict): { verdict: ModelVerdict; escalated: boolean } {
  if (v.verdict === 'FALSE_POSITIVE' && v.confidence < FALSE_POSITIVE_CONFIDENCE_FLOOR) {
    return {
      escalated: true,
      verdict: {
        ...v,
        verdict: 'NEEDS_HUMAN',
        rationale:
          `[auto-escalated: FALSE_POSITIVE returned at confidence ${v.confidence.toFixed(2)}, below the ` +
          `${FALSE_POSITIVE_CONFIDENCE_FLOOR} floor] ${v.rationale}`,
      },
    };
  }
  return { verdict: v, escalated: false };
}

/**
 * JSON Schema handed to Bedrock as the record_verdict tool input schema. Kept adjacent to
 * the zod schema above; the engine asserts at startup that the two agree on required keys,
 * so they cannot silently drift.
 */
export const VERDICT_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    verdict: {
      type: 'string',
      enum: ['CONFIRMED', 'FALSE_POSITIVE', 'NEEDS_HUMAN'],
      description:
        'CONFIRMED = a real WCAG 2.1 A/AA failure. FALSE_POSITIVE = axe flagged it but no criterion is failed; this is a proposal a human must accept. NEEDS_HUMAN = not decidable from the supplied evidence. Never use FALSE_POSITIVE below 0.85 confidence.',
    },
    confidence: { type: 'number', minimum: 0, maximum: 1, description: 'Your confidence in the verdict.' },
    severity: {
      type: 'string',
      enum: ['critical', 'serious', 'moderate', 'minor'],
      description: 'Severity after your own adjustment of axe impact. Justify any change in the rationale.',
    },
    wcagCriteria: {
      type: 'array',
      items: { type: 'string' },
      description: 'Success criteria actually failed, e.g. ["1.4.3"]. Empty array for FALSE_POSITIVE.',
    },
    rationale: {
      type: 'string',
      description: 'Why this verdict, citing the specific evidence fields you relied on. Minimum 20 characters.',
    },
    userImpact: {
      type: 'string',
      description: 'One or two sentences, plain language, no WCAG numbers. Who is affected and how.',
    },
    proposedFix: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'The smallest change that achieves conformance.' },
        before: { type: 'string', description: 'The offending markup as supplied.' },
        after: { type: 'string', description: 'The corrected markup. Advisory only; never claim it is applied.' },
        fileHint: { type: 'string', description: 'Likely source path or component name, or empty string.' },
        tradeoffs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Required when the fix needs a design decision. At least two options.',
        },
      },
      required: ['summary', 'before', 'after'],
    },
    effort: { type: 'string', enum: ['S', 'M', 'L'], description: 'Remediation effort.' },
    falsePositiveClass: {
      type: 'string',
      description:
        'For FALSE_POSITIVE only: which recognised class from the rubric this matches. Empty string otherwise.',
    },
  },
  required: ['verdict', 'confidence', 'severity', 'wcagCriteria', 'rationale', 'userImpact', 'proposedFix', 'effort'],
} as const;

/* ------------------------------ stored verdicts ------------------------------- */

export interface Provenance {
  modelId: string;
  region: string;
  promptVersion: string;
  promptHash: string;
  schemaVersion: string;
  imageAttached: boolean;
  cached: boolean;
  /** The build whose run actually invoked the model, when this verdict came from cache. */
  cachedFromBuild?: string;
  buildNumber?: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  attempts: number;
  decidedAt: string;
  degradedReason?: string;
}

export interface Occurrence {
  scanId: string;
  pageKey: string;
  url: string;
  viewport: string;
  theme: string;
  shardId: string;
  scenarioName: string;
  target: string[];
  screenshotCrop: string | null;
  screenshotFull: string | null;
}

export type EffectiveStatus = 'OPEN' | 'SUPPRESSED' | 'PENDING_REVIEW';

export interface StoredVerdict {
  fingerprint: string;
  ruleId: string;
  axeImpact: string | null;
  help: string;
  helpUrl: string;
  wcagCriteriaFromAxe: string[];
  contentHash: string;
  verdict: ModelVerdict;
  provenance: Provenance;
  occurrences: Occurrence[];
  occurrenceCount: number;
  effectiveStatus: EffectiveStatus;
  suppression?: {
    approvedBy: string[];
    approvedOn: string;
    expiresOn: string;
    justification: string;
    daysToExpiry: number;
  };
}

export interface TriageSummary {
  generatedAt: string;
  buildNumber: string;
  gitSha: string;
  environment: string;
  scansIngested: number;
  scansRejected: Array<{ file: string; reason: string }>;
  shardsSeen: string[];
  uniqueFindings: number;
  totalOccurrences: number;
  byVerdict: Record<string, number>;
  bySeverityOpen: Record<string, number>;
  cache: { hits: number; misses: number };
  budget: {
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
    exhausted: boolean;
    exhaustedAfter?: number;
  };
  gatePreview: { wouldFail: boolean; reasons: string[] };
  reviewQueueSize: number;
  suppressions: { active: number; expired: number; invalid: number };
  pageCoverage: {
    enabled: boolean;
    pagesCovered: number;
    repeatVisitsSkipped: number;
    dedupeRatio: number;
    pagesClaimedButNotScanned: number;
    routesCollapsed: number;
  };
}
