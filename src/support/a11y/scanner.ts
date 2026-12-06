import * as path from 'path';
import type { Page } from '@playwright/test';
import * as AxeModule from '@axe-core/playwright';
import { getConfig, getRuleset, styleProbesFor } from './config.js';
import { buildFailureKey, computeFingerprint } from './fingerprint.js';
import { captureNodeEvidence } from './evidence.js';
import { captureFullPage, captureNodeCrop } from './screenshot.js';
import { settlePage } from './settle.js';
import { redactText } from './redact.js';
import { buildRunContext, sanitiseForFilename, screenshotsDir, writeScanArtifact } from './artifact.js';
import { canonicalPageKey } from './pageIdentity.js';
import { pkgVersion } from './pkgVersion.js';
import { SCAN_SCHEMA_VERSION } from './types.js';
import type {
  CheckDatum,
  Impact,
  NotScannable,
  PageContext,
  ScanArtifact,
  ScanOptions,
  Violation,
  ViolationNode,
} from './types.js';

/* @axe-core/playwright has shipped both a default and a named export across versions.
   Resolve defensively so a dependency bump cannot break the whole suite. */
/* eslint-disable @typescript-eslint/no-explicit-any */
const AxeBuilderCtor: any = (AxeModule as any).AxeBuilder ?? (AxeModule as any).default ?? AxeModule;

const SCAN_LAYER_VERSION = '1.0.0';

/** axe tags carry the criterion, e.g. wcag143 -> 1.4.3, wcag1410 -> 1.4.10. */
export function wcagCriteriaFromTags(tags: string[]): string[] {
  const out = new Set<string>();
  for (const tag of tags) {
    const m = /^wcag(\d)(\d)(\d{1,2})$/.exec(tag);
    if (m) out.add(`${m[1]}.${m[2]}.${parseInt(m[3], 10)}`);
  }
  return Array.from(out).sort();
}

function toCheckData(list: any[] | undefined): CheckDatum[] {
  return (list ?? []).map((c) => ({
    id: String(c.id),
    impact: c.impact ?? null,
    message: String(c.message ?? ''),
    data: c.data ?? null,
  }));
}

function viewportLabel(width: number): string {
  if (width >= 1280) return 'desktop';
  if (width >= 700) return 'tablet';
  return 'mobile';
}

async function detectTheme(page: Page): Promise<string> {
  try {
    return await page.evaluate(() => {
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
    return 'unknown';
  }
}

async function detectLocale(page: Page): Promise<string> {
  try {
    return await page.evaluate(() => document.documentElement.lang || navigator.language || 'unknown');
  } catch {
    return 'unknown';
  }
}

function derivePageKey(url: string, stateLabel: string): { pageKey: string; canonicalPath: string } {
  // Normally the coverage layer has already resolved identity and passes pageKey through.
  // This is the fallback for a direct runScan() call.
  const { pageKey, canonical } = canonicalPageKey(url, stateLabel, getConfig().scan.pageIdentity);
  return { pageKey, canonicalPath: canonical.path };
}

export interface ScanMeta {
  scenarioName: string;
  scenarioTags: string[];
  featureUri: string;
}

export interface ScanResultSummary {
  scanId: string;
  file: string;
  violationCount: number;
  nodeCount: number;
  bySeverity: Record<string, number>;
  /** Rule ids that produced at least one node. Handy for step-level assertions. */
  ruleIds: string[];
  /** The canonical page key this scan covered. */
  pageKey?: string;
  /** True when page-level coverage dedupe meant no scan was performed. */
  skipped?: boolean;
  skipReason?: string;
}

/**
 * Runs one accessibility scan against the current page state and writes a scan artifact.
 *
 * Never throws on a violation - violations are data, and the gate is Phase 5's job. It
 * throws only when the scan itself could not be performed, which is a test infrastructure
 * failure and should be visible as one.
 */
export async function runScan(page: Page, meta: ScanMeta, options: ScanOptions = {}): Promise<ScanResultSummary> {
  const cfg = getConfig().scan;
  const ruleset = getRuleset();
  const started = Date.now();
  const notScannable: NotScannable[] = [];

  const settle = options.skipSettle
    ? {
        domContentLoaded: true,
        networkIdle: false,
        networkIdleTimedOut: false,
        fontsReady: false,
        animationsDisabled: false,
        quietPeriodMs: 0,
        durationMs: 0,
      }
    : await settlePage(page, options.settleSelector);

  // Record frames axe will not be able to reach, rather than letting them vanish.
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    try {
      await frame.evaluate(() => document.readyState);
    } catch (err) {
      notScannable.push({
        kind: 'cross-origin-frame',
        selector: frame.url() || null,
        reason: `frame could not be evaluated in: ${(err as Error).message.split('\n')[0]}`,
      });
    }
  }

  let builder = new AxeBuilderCtor({ page }).withTags(ruleset.tags);
  const disabled = (ruleset.disabledRules ?? []).map((d) => d.rule);
  if (disabled.length) builder = builder.disableRules(disabled);
  for (const sel of options.include ?? []) builder = builder.include(sel);
  for (const sel of options.exclude ?? []) builder = builder.exclude(sel);

  let axeResults: any;
  try {
    axeResults = await builder.analyze();
  } catch (err) {
    throw new Error(`[a11y] axe analyze() failed on ${page.url()}: ${(err as Error).message}`);
  }

  const vp = page.viewportSize() ?? { width: 0, height: 0 };
  const stateLabel = options.stateLabel ?? '';
  const url = page.url();
  let urlPath = url;
  try {
    urlPath = new URL(url).origin + new URL(url).pathname;
  } catch {
    /* leave as-is */
  }

  const derived = derivePageKey(url, stateLabel);
  const pageCtx: PageContext = {
    pageKey: options.pageKey ?? derived.pageKey,
    canonicalPath: options.canonicalPath ?? derived.canonicalPath,
    url,
    urlPath,
    title: await page.title().catch(() => ''),
    viewport: { width: vp.width, height: vp.height, label: options.viewportLabelOverride ?? viewportLabel(vp.width) },
    theme: options.themeOverride ?? (await detectTheme(page)),
    locale: await detectLocale(page),
    scenarioName: meta.scenarioName,
    scenarioTags: meta.scenarioTags,
    featureUri: meta.featureUri,
    stateLabel,
    capturedAt: new Date().toISOString(),
  };

  const run = buildRunContext();
  const scanId = [
    sanitiseForFilename(pageCtx.pageKey, 60),
    pageCtx.viewport.label,
    sanitiseForFilename(pageCtx.theme, 12),
    sanitiseForFilename(run.shardId, 20),
    String(Date.now()).slice(-6),
  ].join('__');

  const shotDir = screenshotsDir();
  const fullShot = await captureFullPage(page, shotDir, scanId);

  let screenshotsUsed = 0;
  let screenshotsSkipped = 0;
  const violations: Violation[] = [];

  for (const raw of axeResults.violations ?? []) {
    const ruleId = String(raw.id);
    const probes = styleProbesFor(ruleId);
    const allNodes: any[] = raw.nodes ?? [];
    const capped = allNodes.slice(0, cfg.maxEvidenceNodesPerViolation);
    const nodes: ViolationNode[] = [];

    for (const n of capped) {
      const target: string[] = (Array.isArray(n.target) ? n.target : [String(n.target)]).map((t: any) =>
        Array.isArray(t) ? t.join(' ') : String(t)
      );
      const checks = { any: toCheckData(n.any), all: toCheckData(n.all), none: toCheckData(n.none) };
      const failureKey = buildFailureKey(checks);

      let evidence;
      try {
        evidence = await captureNodeEvidence(page, target, probes, cfg.maxHtmlBytes);
      } catch (err) {
        notScannable.push({ kind: 'scan-error', selector: target.join(' >> '), reason: (err as Error).message });
        continue;
      }

      const fingerprint = computeFingerprint({
        ruleId,
        target,
        stableAnchor: evidence.stableAnchor,
        anchorPath: evidence.anchorPath,
        failureKey,
      });

      let crop: string | null = null;
      if (screenshotsUsed < cfg.maxScreenshotNodes) {
        crop = await captureNodeCrop(page, evidence.geometry, shotDir, fingerprint);
        if (crop) screenshotsUsed += 1;
      } else {
        screenshotsSkipped += 1;
      }

      nodes.push({
        fingerprint,
        target,
        frameChain: target.length > 1 ? target.slice(0, -1) : [],
        html: evidence.outerHtml || redactText(String(n.html ?? '')).text,
        failureSummary: redactText(String(n.failureSummary ?? '')).text,
        failureKey,
        checks,
        evidence,
        screenshots: { full: fullShot, crop },
      });
    }

    violations.push({
      ruleId,
      impact: (raw.impact ?? null) as Impact | null,
      help: String(raw.help ?? ''),
      helpUrl: String(raw.helpUrl ?? ''),
      description: String(raw.description ?? ''),
      tags: (raw.tags ?? []).map(String),
      wcagCriteria: wcagCriteriaFromTags((raw.tags ?? []).map(String)),
      nodes,
      nodeCountTotal: allNodes.length,
      nodeCountCaptured: nodes.length,
    });
  }

  const artifact: ScanArtifact = {
    schemaVersion: SCAN_SCHEMA_VERSION,
    scanId,
    run,
    page: pageCtx,
    settle,
    tooling: {
      axeCore: pkgVersion('axe-core'),
      axePlaywright: pkgVersion('@axe-core/playwright'),
      playwright: pkgVersion('playwright-core'),
      scanLayer: SCAN_LAYER_VERSION,
      rulesetProfileVersion: ruleset.profileVersion,
      rulesetTags: ruleset.tags,
      disabledRules: (ruleset.disabledRules ?? []).map((d) => ({ rule: d.rule, reason: d.reason, approvedBy: d.approvedBy })),
    },
    scope: { include: options.include ?? [], exclude: options.exclude ?? [] },
    violations,
    passCount: (axeResults.passes ?? []).length,
    incompleteCount: (axeResults.incomplete ?? []).length,
    inapplicableCount: (axeResults.inapplicable ?? []).length,
    notScannable,
    screenshotBudget: { max: cfg.maxScreenshotNodes, used: screenshotsUsed, skipped: screenshotsSkipped },
    durationMs: Date.now() - started,
  };

  const file = writeScanArtifact(artifact);

  const bySeverity: Record<string, number> = {};
  for (const v of violations) {
    const key = v.impact ?? 'unknown';
    bySeverity[key] = (bySeverity[key] ?? 0) + v.nodes.length;
  }

  return {
    scanId,
    file: path.relative(process.cwd(), file),
    pageKey: pageCtx.pageKey,
    violationCount: violations.length,
    nodeCount: violations.reduce((n, v) => n + v.nodes.length, 0),
    bySeverity,
    ruleIds: violations.filter((v) => v.nodes.length > 0).map((v) => v.ruleId),
  };
}
