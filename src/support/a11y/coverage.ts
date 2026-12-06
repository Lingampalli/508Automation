import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { outputDir, shardId } from './config.js';

/**
 * Build-scoped page coverage ledger.
 *
 * The problem: a 300-scenario regression suite visiting 40 distinct pages produces 900
 * scans of those 40 pages. Model spend is already fine, because triage deduplicates by
 * fingerprint - but 900 settle cycles and 900 screenshot sets are wasted wall-clock and
 * EFS.
 *
 * The fix: the first scenario to reach a page claims it and scans; every later scenario
 * that lands on the same page+viewport+theme skips. Claims live in the parent build's
 * folder, so the ledger is shared by all the per-tag nodes and resets every build.
 *
 * Why a file and not a lock service: the claim has to be atomic across processes AND
 * across machines. open(O_CREAT|O_EXCL) is atomic on NFSv4.1, which is what EFS speaks,
 * so a claim file IS the mutex. Nothing to deploy, nothing to secure, and it dies with
 * the build folder.
 */

export interface ClaimKey {
  pageKey: string;
  viewport: string;
  theme: string;
}

export interface ClaimRecord {
  claimKey: string;
  pageKey: string;
  viewport: string;
  theme: string;
  canonicalPath: string;
  claimedBy: { shardId: string; pid: number; scenarioName: string; featureUri: string };
  claimedAt: string;
  /** Set once the scan finishes. A claim without this is in-flight or abandoned. */
  scanId?: string;
  completedAt?: string;
}

export type ClaimOutcome =
  | { claimed: true; claimKey: string; stolenFrom?: ClaimRecord }
  | { claimed: false; claimKey: string; reason: 'already-scanned' | 'in-progress'; existing: ClaimRecord | null };

function coverageDir(): string {
  return path.join(outputDir(), 'coverage');
}
function claimsDir(): string {
  return path.join(coverageDir(), 'claims');
}
function skipsDir(): string {
  return path.join(coverageDir(), 'skips');
}

export function claimKeyFor(key: ClaimKey): string {
  const human = `${key.pageKey}__${key.viewport}__${key.theme}`.slice(0, 90);
  const hash = createHash('sha256').update(`${key.pageKey}|${key.viewport}|${key.theme}`).digest('hex').slice(0, 10);
  return `${human.replace(/[^a-zA-Z0-9._:-]+/g, '-')}__${hash}`;
}

function claimFile(claimKey: string): string {
  return path.join(claimsDir(), `${claimKey}.json`);
}

function readClaim(file: string): ClaimRecord | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as ClaimRecord;
  } catch {
    return null;
  }
}

/**
 * Attempts to claim a page for scanning.
 *
 * Crash recovery: a worker that claims and then dies leaves an in-flight claim with no
 * scanId, which would mean that page is never scanned in this build. After staleClaimMs
 * such a claim is stealable. Two workers can in principle steal the same stale claim and
 * both scan - benign, and far better than losing the page entirely.
 */
export function claimPage(
  key: ClaimKey,
  context: { scenarioName: string; featureUri: string; canonicalPath: string },
  staleClaimMs: number
): ClaimOutcome {
  const claimKey = claimKeyFor(key);
  const file = claimFile(claimKey);
  fs.mkdirSync(claimsDir(), { recursive: true });

  const record: ClaimRecord = {
    claimKey,
    pageKey: key.pageKey,
    viewport: key.viewport,
    theme: key.theme,
    canonicalPath: context.canonicalPath,
    claimedBy: {
      shardId: shardId(),
      pid: process.pid,
      scenarioName: context.scenarioName,
      featureUri: context.featureUri,
    },
    claimedAt: new Date().toISOString(),
  };

  try {
    // 'wx' is O_CREAT|O_EXCL: atomic across processes and across nodes on EFS.
    const fd = fs.openSync(file, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify(record, null, 2), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return { claimed: true, claimKey };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      // A ledger failure must never block a scan. Degrade to scanning.
      // eslint-disable-next-line no-console
      console.warn(`[a11y] coverage ledger unavailable (${(err as Error).message}); scanning without dedupe`);
      return { claimed: true, claimKey };
    }
  }

  const existing = readClaim(file);
  if (!existing) {
    return { claimed: false, claimKey, reason: 'in-progress', existing: null };
  }
  if (existing.scanId) {
    return { claimed: false, claimKey, reason: 'already-scanned', existing };
  }

  const ageMs = Date.now() - new Date(existing.claimedAt).getTime();
  if (ageMs > staleClaimMs) {
    try {
      fs.writeFileSync(file, JSON.stringify({ ...record, stolenFrom: existing.claimedBy }, null, 2), 'utf8');
      // eslint-disable-next-line no-console
      console.warn(
        `[a11y] stole a stale claim on ${key.pageKey} (${key.viewport}/${key.theme}) from ` +
          `${existing.claimedBy.shardId}:${existing.claimedBy.pid}, abandoned ${Math.round(ageMs / 1000)}s ago`
      );
      return { claimed: true, claimKey, stolenFrom: existing };
    } catch {
      return { claimed: false, claimKey, reason: 'in-progress', existing };
    }
  }

  return { claimed: false, claimKey, reason: 'in-progress', existing };
}

/** Marks a claim as satisfied. Only the claim holder calls this, so no locking needed. */
export function completeClaim(claimKey: string, scanId: string): void {
  const file = claimFile(claimKey);
  const existing = readClaim(file);
  if (!existing) return;
  try {
    fs.writeFileSync(
      file,
      JSON.stringify({ ...existing, scanId, completedAt: new Date().toISOString() }, null, 2),
      'utf8'
    );
  } catch {
    /* a ledger write failure must not fail the scan that already succeeded */
  }
}

/** Releases an in-flight claim when the scan itself failed, so another scenario can retry. */
export function releaseClaim(claimKey: string): void {
  try {
    const existing = readClaim(claimFile(claimKey));
    if (existing && !existing.scanId) fs.rmSync(claimFile(claimKey), { force: true });
  } catch {
    /* the stale-claim path will recover it */
  }
}

/* ------------------------------- skip tallies -------------------------------- */

interface SkipTally {
  [claimKey: string]: { pageKey: string; viewport: string; theme: string; skips: number; scenarios: string[] };
}

const skips: SkipTally = {};
let skipsDirty = false;

export function recordSkip(key: ClaimKey, claimKey: string, scenarioName: string): void {
  const entry =
    skips[claimKey] ?? (skips[claimKey] = { pageKey: key.pageKey, viewport: key.viewport, theme: key.theme, skips: 0, scenarios: [] });
  entry.skips += 1;
  if (entry.scenarios.length < 25 && entry.scenarios.indexOf(scenarioName) < 0) entry.scenarios.push(scenarioName);
  skipsDirty = true;
}

/**
 * Per-worker tally file. One file per process means no contention and no lost counts, and
 * the parent sums them. This is what turns "we scanned 40 pages" into "we scanned 40
 * pages and skipped 860 repeat visits", which is the number that justifies the feature.
 */
export function flushCoverage(): void {
  if (!skipsDirty) return;
  try {
    fs.mkdirSync(skipsDir(), { recursive: true });
    const file = path.join(skipsDir(), `${shardId().replace(/[^a-zA-Z0-9._-]+/g, '-')}.${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify({ shardId: shardId(), pid: process.pid, tallies: skips }, null, 2), 'utf8');
    skipsDirty = false;
  } catch {
    /* coverage reporting is not worth failing a build over */
  }
}

export function localSkipCount(): number {
  return Object.keys(skips).reduce((n, k) => n + skips[k].skips, 0);
}
