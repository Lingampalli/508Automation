import { getConfig } from './config.js';
import { claimPage, completeClaim, flushCoverage, recordSkip, releaseClaim, type ClaimKey } from './coverage.js';
import { canonicalPageKey, sanitisePageKey } from './pageIdentity.js';
import { getPage, hasPage } from './pageRef.js';
import { runScan } from './scanner.js';
import type { ScanResultSummary } from './scanner.js';
import { getScenarioContext, hasA11yTag, markScanned } from './scenarioContext.js';
import type { ScanOptions } from './types.js';

/**
 * The convenience surface step definitions and hooks use.
 *
 * Nothing here takes a Page argument - it resolves the page through pageRef, which is the
 * single place your framework's page singleton is wired.
 */

function skipped(reason: string, pageKey: string): ScanResultSummary {
  return {
    scanId: 'skipped',
    file: '',
    violationCount: 0,
    nodeCount: 0,
    bySeverity: {},
    ruleIds: [],
    skipped: true,
    skipReason: reason,
    pageKey,
  };
}

function viewportLabelOf(width: number): string {
  if (width >= 1280) return 'desktop';
  if (width >= 700) return 'tablet';
  return 'mobile';
}

/**
 * Resolves page identity before any scanning work happens.
 *
 * Cheap on purpose: URL and viewport are free, theme costs one page.evaluate. We need all
 * three to form the coverage claim key, and we want to know we are skipping BEFORE paying
 * for a settle cycle and a screenshot set.
 */
async function resolveIdentity(options: ScanOptions): Promise<{ key: ClaimKey; canonicalPath: string }> {
  const cfg = getConfig().scan;
  const page = getPage();
  const url = page.url();
  const stateLabel = options.stateLabel ?? '';

  const { pageKey, canonical } = canonicalPageKey(url, stateLabel, cfg.pageIdentity);

  const vp = page.viewportSize() ?? { width: 0, height: 0 };
  const viewport = options.viewportLabelOverride ?? viewportLabelOf(vp.width);

  let theme = options.themeOverride;
  if (!theme) {
    try {
      theme = await page.evaluate(() => {
        const de = document.documentElement;
        const explicit =
          de.getAttribute('data-theme') ||
          de.getAttribute('data-color-mode') ||
          de.getAttribute('data-bs-theme') ||
          (de.classList.contains('dark') ? 'dark' : null) ||
          (de.classList.contains('light') ? 'light' : null);
        if (explicit) return explicit;
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      });
    } catch {
      theme = 'unknown';
    }
  }

  // An explicit pageKey names the page, but it must NOT swallow the state label:
  // { pageKey: 'login' } and { pageKey: 'login', stateLabel: 'modal-open' } are two
  // different page states and have to claim separately, or page-level dedupe silently
  // collapses a state a feature author went out of their way to declare.
  const resolvedKey = options.pageKey
    ? stateLabel
      ? `${sanitisePageKey(options.pageKey, 60)}__${sanitisePageKey(stateLabel, 24)}`
      : sanitisePageKey(options.pageKey, 72)
    : pageKey;

  return {
    key: { pageKey: resolvedKey, viewport, theme },
    canonicalPath: canonical.path,
  };
}

export async function scanCurrentPage(options: ScanOptions = {}): Promise<ScanResultSummary> {
  const cfg = getConfig().scan;
  if (cfg.mode === 'off') return skipped('A11Y_MODE=off', '');

  if (!hasPage()) {
    throw new Error(
      '[a11y] No open page to scan.\n' +
        'If this fired during teardown, your browser-close After hook is running before the a11y one.\n' +
        'Cucumber runs After hooks in REVERSE registration order, so either (a) require a11yHooks AFTER\n' +
        'your browser hooks in the cucumber config, or (b) drop the hooks file and call a11yAutoScan()\n' +
        'as the first statement of your existing After hook, before the page is closed.'
    );
  }

  const ctx = getScenarioContext();
  const page = getPage();
  const { key, canonicalPath } = await resolveIdentity(options);

  // Page-level coverage: the first scenario to reach this page+viewport+theme in this
  // build scans it; the rest record a skip and move on.
  let claimKey: string | null = null;
  if (cfg.dedupe === 'page' && !options.force) {
    const outcome = claimPage(
      key,
      { scenarioName: ctx.scenarioName, featureUri: ctx.featureUri, canonicalPath },
      cfg.coverage.staleClaimMs
    );
    if (!outcome.claimed) {
      recordSkip(key, outcome.claimKey, ctx.scenarioName);
      flushCoverage();
      markScanned(key.pageKey);
      return skipped(
        outcome.reason === 'already-scanned'
          ? `already scanned in this build by ${outcome.existing?.claimedBy.shardId ?? 'another shard'}`
          : 'another worker is scanning this page right now',
        key.pageKey
      );
    }
    claimKey = outcome.claimKey;
  }

  try {
    const summary = await runScan(
      page,
      { scenarioName: ctx.scenarioName, scenarioTags: ctx.scenarioTags, featureUri: ctx.featureUri },
      {
        ...options,
        pageKey: key.pageKey,
        viewportLabelOverride: key.viewport,
        themeOverride: key.theme,
        canonicalPath,
      }
    );
    if (claimKey) completeClaim(claimKey, summary.scanId);
    markScanned(key.pageKey);
    return summary;
  } catch (err) {
    // Hand the page back so another scenario can try, rather than leaving it unscanned
    // behind a dead claim.
    if (claimKey) releaseClaim(claimKey);
    throw err;
  }
}

/**
 * Teardown scan. Call this at the TOP of your existing After hook if you would rather not
 * depend on hook registration order. Safe to call unconditionally: it decides for itself
 * whether this scenario should be scanned, and it never throws.
 */
export async function a11yAutoScan(): Promise<ScanResultSummary | null> {
  const cfg = getConfig().scan;
  if (cfg.mode === 'off') return null;

  const ctx = getScenarioContext();

  // In tagged mode, only @a11y scenarios are scanned. In 'all' mode every scenario is a
  // candidate, and page-level dedupe is what keeps that affordable.
  if (cfg.mode === 'tagged' && !hasA11yTag(ctx.scenarioTags)) return null;

  // An explicit step already scanned this scenario; do not double-count it.
  if (ctx.scanned) return null;

  if (!hasPage()) {
    // eslint-disable-next-line no-console
    console.warn(
      `[a11y] Skipped teardown scan for "${ctx.scenarioName}": the page was already closed. ` +
        'See the hook-ordering note in docs/AIDE-508-integration.md.'
    );
    return null;
  }

  try {
    return await scanCurrentPage({ stateLabel: '' });
  } catch (err) {
    // A scan failure must never turn a passing functional test red during rollout.
    // eslint-disable-next-line no-console
    console.warn(`[a11y] Teardown scan failed for "${ctx.scenarioName}": ${(err as Error).message}`);
    return null;
  }
}
