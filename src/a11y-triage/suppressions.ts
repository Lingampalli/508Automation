import * as fs from 'fs';
import * as path from 'path';
import { parse as parseYaml } from 'yaml';
import type { ApproversFile, TriageConfigFile } from './config.js';
import { checkApproval } from './policy.js';
import type { Occurrence } from './schema.js';
import type { FindingGroup } from './ingest.js';
import { daysBetween, parseIsoDate, todayIso } from './util.js';

/**
 * Suppression registry (S3.2).
 *
 * Applied at REPORT time, never at scan time. Raw scan artifacts always retain the
 * original finding, so an auditor can see exactly what was suppressed, by whom, on what
 * grounds, and when the exemption lapses.
 *
 * Scope semantics: a suppression covers the occurrences that match its scope. A finding
 * counts as SUPPRESSED only when every one of its occurrences is covered. Partial
 * coverage leaves the finding OPEN and is reported as such - the conservative reading,
 * and the one that is defensible when someone asks why a page was not counted.
 */

export interface SuppressionRecord {
  fingerprint: string;
  rule: string;
  scope?: { page?: string; viewport?: string; theme?: string };
  severityAtApproval?: string;
  verdictAtApproval?: string;
  justification: string;
  approvedBy: string[];
  approvedOn: string;
  expiresOn: string;
}

export interface InvalidSuppression {
  record: unknown;
  problems: string[];
}

export interface LoadedSuppressions {
  active: SuppressionRecord[];
  expired: SuppressionRecord[];
  invalid: InvalidSuppression[];
  file: string;
  exists: boolean;
}

const MIN_JUSTIFICATION = 40;

export function suppressionsPath(repoRoot: string): string {
  return path.join(repoRoot, 'a11y', 'suppressions.yaml');
}

export function loadSuppressions(
  repoRoot: string,
  approvers: ApproversFile,
  governance: TriageConfigFile['governance'],
  today = todayIso()
): LoadedSuppressions {
  const file = suppressionsPath(repoRoot);
  const result: LoadedSuppressions = { active: [], expired: [], invalid: [], file, exists: fs.existsSync(file) };
  if (!result.exists) return result;

  let doc: unknown;
  try {
    doc = parseYaml(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    result.invalid.push({ record: null, problems: [`suppressions.yaml is not valid YAML: ${(err as Error).message}`] });
    return result;
  }

  const list = (doc as { suppressions?: unknown[] } | null)?.suppressions ?? [];
  if (!Array.isArray(list)) {
    result.invalid.push({ record: null, problems: ['suppressions must be a list'] });
    return result;
  }

  const todayDate = parseIsoDate(today);
  const seen = new Set<string>();

  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Partial<SuppressionRecord>;
    const problems: string[] = [];

    for (const field of ['fingerprint', 'rule', 'justification', 'approvedOn', 'expiresOn'] as const) {
      if (!rec[field] || String(rec[field]).trim() === '') problems.push(`${field} is required`);
    }
    if (!Array.isArray(rec.approvedBy) || rec.approvedBy.length === 0) problems.push('approvedBy must be a non-empty list');

    if (rec.justification && String(rec.justification).trim().length < MIN_JUSTIFICATION) {
      problems.push(`justification must be at least ${MIN_JUSTIFICATION} characters; "see ticket" is not a justification`);
    }

    const approvedOn = rec.approvedOn ? parseIsoDate(String(rec.approvedOn)) : null;
    const expiresOn = rec.expiresOn ? parseIsoDate(String(rec.expiresOn)) : null;
    if (rec.approvedOn && !approvedOn) problems.push(`approvedOn "${rec.approvedOn}" is not a YYYY-MM-DD date`);
    if (rec.expiresOn && !expiresOn) problems.push(`expiresOn "${rec.expiresOn}" is not a YYYY-MM-DD date`);

    if (approvedOn && expiresOn) {
      if (expiresOn.getTime() <= approvedOn.getTime()) {
        problems.push('expiresOn must be after approvedOn');
      } else {
        const span = daysBetween(approvedOn, expiresOn);
        if (span > governance.maxSuppressionDays) {
          problems.push(
            `suppression spans ${span} days; the maximum is ${governance.maxSuppressionDays}. ` +
              'Shorten the window or make the case for a permanent exclusion in the ruleset instead.'
          );
        }
      }
    }

    // Severity at approval drives the approval requirement. Missing means strictest.
    const severity = String(rec.severityAtApproval ?? 'critical');
    if (!rec.severityAtApproval) {
      problems.push('severityAtApproval is required; without it the strictest approval tier is assumed');
    }
    if (Array.isArray(rec.approvedBy) && rec.approvedBy.length) {
      const check = checkApproval(rec.approvedBy.map(String), severity, approvers, governance.policy);
      problems.push(...check.problems);
    }

    const dedupeKey = `${rec.fingerprint}|${JSON.stringify(rec.scope ?? {})}`;
    if (seen.has(dedupeKey)) {
      problems.push(`duplicate suppression for fingerprint ${rec.fingerprint} with the same scope`);
    }
    seen.add(dedupeKey);

    if (problems.length) {
      result.invalid.push({ record: raw, problems });
      continue;
    }

    const record = rec as SuppressionRecord;
    if (todayDate && expiresOn && expiresOn.getTime() < todayDate.getTime()) {
      result.expired.push(record);
    } else {
      result.active.push(record);
    }
  }

  return result;
}

function scopeMatches(rec: SuppressionRecord, occ: Occurrence): boolean {
  const s = rec.scope ?? {};
  const eq = (want: string | undefined, got: string): boolean =>
    !want || want === 'any' || want.toLowerCase() === got.toLowerCase();
  return eq(s.page, occ.pageKey) && eq(s.viewport, occ.viewport) && eq(s.theme, occ.theme);
}

export interface Coverage {
  /** Every occurrence is covered by an active suppression. */
  fullyCovered: boolean;
  coveredCount: number;
  totalCount: number;
  /** The suppression responsible, when coverage is full and unambiguous. */
  applied: SuppressionRecord | null;
  partial: boolean;
}

export function coverageFor(group: FindingGroup, active: SuppressionRecord[]): Coverage {
  const candidates = active.filter((s) => s.fingerprint === group.fingerprint);
  if (!candidates.length) {
    return { fullyCovered: false, coveredCount: 0, totalCount: group.occurrences.length, applied: null, partial: false };
  }

  let covered = 0;
  let applied: SuppressionRecord | null = null;
  for (const occ of group.occurrences) {
    const hit = candidates.find((s) => scopeMatches(s, occ));
    if (hit) {
      covered += 1;
      if (!applied) applied = hit;
    }
  }

  const full = covered === group.occurrences.length && covered > 0;
  return {
    fullyCovered: full,
    coveredCount: covered,
    totalCount: group.occurrences.length,
    applied: full ? applied : null,
    partial: covered > 0 && !full,
  };
}

export function daysToExpiry(rec: SuppressionRecord, today = todayIso()): number {
  const a = parseIsoDate(today);
  const b = parseIsoDate(rec.expiresOn);
  return a && b ? daysBetween(a, b) : 0;
}

/** The YAML block the review page tells a reviewer to copy into a pull request. */
export function suppressionTemplate(group: FindingGroup, severity: string, verdict: string): string {
  return [
    '  - fingerprint: ' + group.fingerprint,
    '    rule: ' + group.ruleId,
    '    scope:',
    '      page: any',
    '      viewport: any',
    '      theme: any',
    '    severityAtApproval: ' + severity,
    '    verdictAtApproval: ' + verdict,
    '    justification: >-',
    '      REPLACE: why this is not a conformance failure, in enough detail that someone who has',
    '      never seen this page can evaluate the claim. At least ' + MIN_JUSTIFICATION + ' characters.',
    '    approvedBy:',
    '      - REPLACE.sme@agency.gov',
    ...(severity === 'critical' || severity === 'serious' ? ['      - REPLACE.program@agency.gov'] : []),
    '    approvedOn: ' + todayIso(),
    '    expiresOn: REPLACE-YYYY-MM-DD',
  ].join('\n');
}
