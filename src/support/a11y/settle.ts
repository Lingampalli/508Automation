import type { Page } from '@playwright/test';
import { getConfig } from './config.js';
import type { SettleReport } from './types.js';

const DISABLE_ANIMATION_CSS = `
*, *::before, *::after {
  animation-duration: 0s !important;
  animation-delay: 0s !important;
  animation-iteration-count: 1 !important;
  transition-duration: 0s !important;
  transition-delay: 0s !important;
  scroll-behavior: auto !important;
}
*, *::before, *::after { caret-color: transparent !important; }
`;

/**
 * Settles a page before scanning (S1.8).
 *
 * Reliability is what decides whether anyone trusts the gate in Phase 5, so every step
 * here is both bounded and reported. A step that times out is recorded in the artifact
 * rather than throwing - a scan of a not-quite-idle page is still worth having, as long
 * as the report says so.
 *
 * Only animations and transitions are suppressed. We deliberately do not touch colour,
 * opacity, or layout, because those are exactly what the contrast and reflow rules
 * measure.
 */
export async function settlePage(page: Page, settleSelector?: string): Promise<SettleReport> {
  const cfg = getConfig().scan;
  const started = Date.now();

  const report: SettleReport = {
    domContentLoaded: false,
    networkIdle: false,
    networkIdleTimedOut: false,
    fontsReady: false,
    animationsDisabled: false,
    quietPeriodMs: cfg.settle.quietPeriodMs,
    durationMs: 0,
  };

  try {
    await page.waitForLoadState('domcontentloaded', { timeout: cfg.settle.domContentLoadedTimeoutMs });
    report.domContentLoaded = true;
  } catch {
    /* recorded as false */
  }

  try {
    await page.waitForLoadState('networkidle', { timeout: cfg.settle.networkIdleTimeoutMs });
    report.networkIdle = true;
  } catch {
    report.networkIdleTimedOut = true;
    if (cfg.settle.requireNetworkIdle) {
      throw new Error(
        `[a11y] Page did not reach network idle within ${cfg.settle.networkIdleTimeoutMs}ms and ` +
          'scan.settle.requireNetworkIdle is true. Either raise the timeout or set requireNetworkIdle to false.'
      );
    }
  }

  try {
    await page.evaluate(
      (timeout: number) =>
        Promise.race([
          (document as unknown as { fonts?: { ready?: Promise<unknown> } }).fonts?.ready ?? Promise.resolve(),
          new Promise((resolve) => setTimeout(resolve, timeout)),
        ]),
      cfg.settle.fontsReadyTimeoutMs
    );
    report.fontsReady = true;
  } catch {
    /* recorded as false */
  }

  if (settleSelector) {
    await page.waitForSelector(settleSelector, { state: 'visible', timeout: cfg.settle.domContentLoadedTimeoutMs });
  }

  if (cfg.disableAnimations) {
    try {
      await page.addStyleTag({ content: DISABLE_ANIMATION_CSS });
      report.animationsDisabled = true;
    } catch {
      /* a CSP that blocks inline styles will land here; screenshots stay non-deterministic */
    }
  }

  if (cfg.settle.quietPeriodMs > 0) {
    await page.waitForTimeout(cfg.settle.quietPeriodMs);
  }

  report.durationMs = Date.now() - started;
  return report;
}
