/**
 * REFERENCE ONLY - do not copy this file into your framework.
 *
 * This is what your existing hooks file looks like after the three additions, so you can
 * diff it against yours. Your variable names will differ; the three AIDE-508 calls and
 * their positions are what matters.
 *
 * Marked ADDED below. Everything else is representative of what you already have.
 */

import { After, AfterAll, Before, BeforeAll, type ITestCaseHookParameter } from '@cucumber/cucumber';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';

// ADDED - one import
import { a11yAutoScan, a11ySelfCheck, flushCoverage, flushShardManifest, setScenarioContext } from '../a11y';

/* Your existing page singleton. A fixture object is reassignment-safe; a bare
   `export let page` only works if nothing ever destructures it on import. */
export const pageFixture = { page: undefined as unknown as Page };

let browser: Browser;
let context: BrowserContext;

BeforeAll(async function () {
  browser = await chromium.launch({ headless: true });

  // ADDED (optional, temporary) - prints the state of every wiring assumption once.
  // Delete this call when integration is done.
  a11ySelfCheck({ throwOnError: false });
});

Before(async function (scenario: ITestCaseHookParameter) {
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  pageFixture.page = await context.newPage();

  /* You already collect these two for your own reporting. */
  const scenarioName = scenario.pickle.name;
  const scenarioTags = scenario.pickle.tags.map((t) => t.name); // ['@smoke', '@a11y']

  // ADDED #1 - hand what you already collected to the a11y layer.
  // Without this, tagged mode finds no tags and scans NOTHING, with no error.
  // Tags may be '@a11y' or 'a11y', any case - all accepted.
  setScenarioContext({ scenarioName, scenarioTags, featureUri: scenario.pickle.uri });

  // ... your existing login / test-data / tracing setup
});

After(async function (scenario: ITestCaseHookParameter) {
  // ADDED #2 - MUST be before the page is closed. This is the only ordering rule.
  // Returns null and never throws when the scenario is not a candidate, when the page is
  // already covered in this build, or when a scan fails. It will not turn a passing
  // functional test red.
  await a11yAutoScan();

  /* ---- your existing teardown, unchanged, AFTER the line above ---- */
  if (scenario.result?.status === 'FAILED' && pageFixture.page) {
    const shot = await pageFixture.page.screenshot();
    await this.attach(shot, 'image/png');
  }
  await pageFixture.page?.close();
  await context?.close();
});

AfterAll(async function () {
  // ADDED #3 - flush the per-worker manifests before the node is torn down.
  flushShardManifest();
  flushCoverage();

  await browser?.close();
});
