import * as path from 'path';
import { ScanArtifactSchema, SCAN_SCHEMA_MAJOR, schemaMajorOf } from './schema.js';
import type { Occurrence, ScanArtifact, Violation, ViolationNode } from './schema.js';
import { listFiles, log, readJson } from './util.js';

/**
 * Scan ingest and deduplication.
 *
 * The parent build sees every child job's scans in one folder, so the same component
 * failing on eight pages arrives as eight nodes with one fingerprint. We triage the
 * fingerprint once and fan the verdict back out across its occurrences - that is where
 * most of the model spend is saved, and it is also what stops the report from reading as
 * eight separate problems when it is one.
 */

export interface FindingGroup {
  fingerprint: string;
  ruleId: string;
  axeImpact: string | null;
  help: string;
  helpUrl: string;
  description: string;
  wcagCriteriaFromAxe: string[];
  contentHash: string;
  /** The node with the richest evidence, used for the model call. */
  representative: { node: ViolationNode; scan: ScanArtifact };
  occurrences: Occurrence[];
}

export interface IngestResult {
  scans: ScanArtifact[];
  rejected: Array<{ file: string; reason: string }>;
  groups: FindingGroup[];
  shardsSeen: string[];
  notScannable: Array<{ scanId: string; kind: string; selector: string | null; reason: string }>;
}

function evidenceScore(node: ViolationNode): number {
  let score = 0;
  if (node.evidence.depth === 'full') score += 1000;
  if (node.screenshots.crop) score += 500;
  if (node.evidence.geometry?.visible) score += 250;
  if (node.evidence.stableAnchor) score += 100;
  if (!node.evidence.outerHtmlTruncated) score += 50;
  score += Math.min(node.evidence.outerHtml.length, 4096) / 100;
  return score;
}

function toOccurrence(scan: ScanArtifact, node: ViolationNode): Occurrence {
  return {
    scanId: scan.scanId,
    pageKey: scan.page.pageKey,
    url: scan.page.url,
    viewport: scan.page.viewport.label,
    theme: scan.page.theme,
    shardId: scan.run.shardId,
    scenarioName: scan.page.scenarioName,
    target: node.target,
    screenshotCrop: node.screenshots.crop,
    screenshotFull: node.screenshots.full,
  };
}

export function ingestScans(scansDir: string): IngestResult {
  const files = listFiles(scansDir, '.json');
  const scans: ScanArtifact[] = [];
  const rejected: Array<{ file: string; reason: string }> = [];
  const notScannable: IngestResult['notScannable'] = [];

  for (const file of files) {
    let raw: unknown;
    try {
      raw = readJson<unknown>(file);
    } catch (err) {
      rejected.push({ file: path.basename(file), reason: `unreadable JSON: ${(err as Error).message}` });
      continue;
    }

    const version = (raw as { schemaVersion?: string }).schemaVersion ?? '';
    const major = schemaMajorOf(version);
    if (isNaN(major)) {
      rejected.push({ file: path.basename(file), reason: `missing or unparseable schemaVersion ("${version}")` });
      continue;
    }
    if (major !== SCAN_SCHEMA_MAJOR) {
      rejected.push({
        file: path.basename(file),
        reason: `schema major ${major} is not supported by this triage version (expects ${SCAN_SCHEMA_MAJOR}). Rebuild the scan layer or pin an older triage build.`,
      });
      continue;
    }

    const parsed = ScanArtifactSchema.safeParse(raw);
    if (!parsed.success) {
      const first = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`);
      rejected.push({ file: path.basename(file), reason: `schema validation failed - ${first.join('; ')}` });
      continue;
    }

    scans.push(parsed.data);
    for (const ns of parsed.data.notScannable) {
      notScannable.push({ scanId: parsed.data.scanId, kind: ns.kind, selector: ns.selector, reason: ns.reason });
    }
  }

  const byFingerprint = new Map<string, FindingGroup>();

  for (const scan of scans) {
    for (const violation of scan.violations as Violation[]) {
      for (const node of violation.nodes) {
        const existing = byFingerprint.get(node.fingerprint);
        if (!existing) {
          byFingerprint.set(node.fingerprint, {
            fingerprint: node.fingerprint,
            ruleId: violation.ruleId,
            axeImpact: violation.impact,
            help: violation.help,
            helpUrl: violation.helpUrl,
            description: violation.description,
            wcagCriteriaFromAxe: violation.wcagCriteria,
            contentHash: node.evidence.contentHash,
            representative: { node, scan },
            occurrences: [toOccurrence(scan, node)],
          });
          continue;
        }

        existing.occurrences.push(toOccurrence(scan, node));
        if (evidenceScore(node) > evidenceScore(existing.representative.node)) {
          existing.representative = { node, scan };
          existing.contentHash = node.evidence.contentHash;
        }
        // Keep the harshest axe impact seen for this fingerprint.
        const order = ['minor', 'moderate', 'serious', 'critical'];
        if (order.indexOf(violation.impact ?? '') > order.indexOf(existing.axeImpact ?? '')) {
          existing.axeImpact = violation.impact;
        }
      }
    }
  }

  const groups = Array.from(byFingerprint.values()).sort((a, b) => {
    const order = ['critical', 'serious', 'moderate', 'minor'];
    const d = order.indexOf(a.axeImpact ?? 'minor') - order.indexOf(b.axeImpact ?? 'minor');
    return d !== 0 ? d : b.occurrences.length - a.occurrences.length;
  });

  const shardsSeen = Array.from(new Set(scans.map((s) => s.run.shardId))).sort();

  if (rejected.length) {
    log.warn(`${rejected.length} scan artifact(s) rejected at ingest. See scansRejected in triage-summary.json.`);
  }

  return { scans, rejected, groups, shardsSeen, notScannable };
}
