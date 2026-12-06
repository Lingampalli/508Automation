import * as fs from 'fs';
import * as path from 'path';
import type { ResolvedOptions } from './config.js';
import type { FindingGroup } from './ingest.js';
import { requiredRoles } from './policy.js';
import type { StoredVerdict } from './schema.js';
import { suppressionTemplate, type Coverage } from './suppressions.js';

/**
 * Review queue (S3.1).
 *
 * Everything the model proposed dismissing, and everything it could not decide, lands
 * here. Nothing leaves the open count until a named human records a decision, so this
 * queue is the control that keeps an AI from making a conformance claim on its own.
 */

export interface QueueItem {
  fingerprint: string;
  ruleId: string;
  help: string;
  helpUrl: string;
  verdict: string;
  confidence: number;
  severity: string;
  axeImpact: string | null;
  rationale: string;
  userImpact: string;
  falsePositiveClass: string;
  wcagCriteria: string[];
  occurrenceCount: number;
  pages: string[];
  viewports: string[];
  evidenceDepth: string;
  imageAttached: boolean;
  cached: boolean;
  degradedReason?: string;
  html: string;
  crop: string | null;
  cropExists: boolean;
  proposedFix: StoredVerdict['verdict']['proposedFix'];
  requiredApproverRoles: string[];
  partialCoverage: Coverage | null;
  suppressionYaml: string;
  reason: 'proposed-dismissal' | 'undecidable' | 'partially-suppressed';
}

export function buildQueue(
  verdicts: StoredVerdict[],
  groups: Map<string, FindingGroup>,
  coverages: Map<string, Coverage>,
  opts: ResolvedOptions
): QueueItem[] {
  const items: QueueItem[] = [];

  for (const v of verdicts) {
    const coverage = coverages.get(v.fingerprint) ?? null;
    const needsReview = v.effectiveStatus === 'PENDING_REVIEW';
    const partiallySuppressed = Boolean(coverage?.partial);
    if (!needsReview && !partiallySuppressed) continue;

    const group = groups.get(v.fingerprint);
    const crop = v.occurrences.find((o) => o.screenshotCrop)?.screenshotCrop ?? null;
    const cropExists = crop ? fs.existsSync(path.join(opts.screenshotsDir, crop)) : false;

    const reason: QueueItem['reason'] = partiallySuppressed
      ? 'partially-suppressed'
      : v.verdict.verdict === 'FALSE_POSITIVE'
        ? 'proposed-dismissal'
        : 'undecidable';

    items.push({
      fingerprint: v.fingerprint,
      ruleId: v.ruleId,
      help: v.help,
      helpUrl: v.helpUrl,
      verdict: v.verdict.verdict,
      confidence: v.verdict.confidence,
      severity: v.verdict.severity,
      axeImpact: v.axeImpact,
      rationale: v.verdict.rationale,
      userImpact: v.verdict.userImpact,
      falsePositiveClass: v.verdict.falsePositiveClass ?? '',
      wcagCriteria: v.verdict.wcagCriteria.length ? v.verdict.wcagCriteria : v.wcagCriteriaFromAxe,
      occurrenceCount: v.occurrenceCount,
      pages: Array.from(new Set(v.occurrences.map((o) => o.pageKey))).sort(),
      viewports: Array.from(new Set(v.occurrences.map((o) => o.viewport))).sort(),
      evidenceDepth: group?.representative.node.evidence.depth ?? 'unknown',
      imageAttached: v.provenance.imageAttached,
      cached: v.provenance.cached,
      degradedReason: v.provenance.degradedReason,
      html: group?.representative.node.evidence.outerHtml ?? '',
      crop,
      cropExists,
      proposedFix: v.verdict.proposedFix,
      requiredApproverRoles: requiredRoles(v.verdict.severity, opts.config.governance.policy),
      partialCoverage: partiallySuppressed ? coverage : null,
      suppressionYaml: group ? suppressionTemplate(group, v.verdict.severity, v.verdict.verdict) : '',
      reason,
    });
  }

  // Worst first: proposed dismissals of severe findings need the most scrutiny.
  const sevOrder = ['critical', 'serious', 'moderate', 'minor'];
  return items.sort((a, b) => {
    const d = sevOrder.indexOf(a.severity) - sevOrder.indexOf(b.severity);
    if (d !== 0) return d;
    if (a.reason !== b.reason) return a.reason === 'proposed-dismissal' ? -1 : 1;
    return b.occurrenceCount - a.occurrenceCount;
  });
}
