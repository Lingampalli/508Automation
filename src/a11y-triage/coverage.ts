import * as path from 'path';
import { listFiles, readJson } from './util.js';

/**
 * Reads the build's page coverage ledger.
 *
 * This is the stage that answers "did we actually cover every page, and how much repeat
 * work did dedupe save". Both halves matter: the first is the coverage claim the program
 * office will be asked about, the second is the number that justifies the feature.
 */

export interface ClaimRecord {
  claimKey: string;
  pageKey: string;
  viewport: string;
  theme: string;
  canonicalPath: string;
  claimedBy: { shardId: string; pid: number; scenarioName: string; featureUri: string };
  claimedAt: string;
  scanId?: string;
  completedAt?: string;
}

export interface CoveredPage {
  pageKey: string;
  canonicalPath: string;
  viewport: string;
  theme: string;
  scanId: string | null;
  scannedBy: string;
  firstScenario: string;
  repeatVisitsSkipped: number;
}

export interface PageCoverage {
  enabled: boolean;
  pagesCovered: number;
  /** Claimed but never completed: a worker died mid-scan. These pages have NO evidence. */
  pagesClaimedButNotScanned: CoveredPage[];
  repeatVisitsSkipped: number;
  /** Scans actually performed vs page visits that were candidates. */
  dedupeRatio: number;
  pages: CoveredPage[];
  routesCollapsed: string[];
}

export function readPageCoverage(outDir: string): PageCoverage {
  const claimFiles = listFiles(path.join(outDir, 'coverage', 'claims'), '.json');
  const skipFiles = listFiles(path.join(outDir, 'coverage', 'skips'), '.json');

  if (!claimFiles.length && !skipFiles.length) {
    return {
      enabled: false,
      pagesCovered: 0,
      pagesClaimedButNotScanned: [],
      repeatVisitsSkipped: 0,
      dedupeRatio: 1,
      pages: [],
      routesCollapsed: [],
    };
  }

  // Sum per-worker skip tallies. One file per process, so nothing is lost to contention.
  const skipsByClaim = new Map<string, number>();
  let totalSkips = 0;
  for (const file of skipFiles) {
    try {
      const doc = readJson<{ tallies: Record<string, { skips: number }> }>(file);
      for (const key of Object.keys(doc.tallies ?? {})) {
        const n = doc.tallies[key].skips ?? 0;
        skipsByClaim.set(key, (skipsByClaim.get(key) ?? 0) + n);
        totalSkips += n;
      }
    } catch {
      /* a corrupt tally file must not break the report */
    }
  }

  const pages: CoveredPage[] = [];
  const orphaned: CoveredPage[] = [];
  const routes = new Set<string>();

  for (const file of claimFiles) {
    let claim: ClaimRecord;
    try {
      claim = readJson<ClaimRecord>(file);
    } catch {
      continue;
    }
    const entry: CoveredPage = {
      pageKey: claim.pageKey,
      canonicalPath: claim.canonicalPath ?? '',
      viewport: claim.viewport,
      theme: claim.theme,
      scanId: claim.scanId ?? null,
      scannedBy: claim.claimedBy?.shardId ?? 'unknown',
      firstScenario: claim.claimedBy?.scenarioName ?? 'unknown',
      repeatVisitsSkipped: skipsByClaim.get(claim.claimKey) ?? 0,
    };
    if (claim.canonicalPath) routes.add(claim.canonicalPath);
    pages.push(entry);
    if (!claim.scanId) orphaned.push(entry);
  }

  pages.sort((a, b) => b.repeatVisitsSkipped - a.repeatVisitsSkipped || a.pageKey.localeCompare(b.pageKey));

  const performed = pages.filter((p) => p.scanId).length;
  const candidates = performed + totalSkips;

  return {
    enabled: true,
    pagesCovered: performed,
    pagesClaimedButNotScanned: orphaned,
    repeatVisitsSkipped: totalSkips,
    dedupeRatio: candidates === 0 ? 1 : performed / candidates,
    pages,
    routesCollapsed: Array.from(routes).sort(),
  };
}
