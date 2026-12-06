/**
 * OPTIONAL. Only use this file if you do NOT already have Before/After hooks.
 *
 * You already have hooks that collect the scenario name and tags, so the recommended route
 * is to DELETE this file and add three calls to your existing hooks instead - see
 * docs/AIDE-508-integration.md, "Wiring into hooks you already have". That avoids the
 * registration-order problem below entirely.
 *
 * If you do keep this file, HOOK ORDERING MATTERS. Cucumber runs After hooks in reverse
 * registration order, so this module must be required AFTER your browser hooks or the
 * teardown scan will find a closed page:
 *
 *   require: [
 *     'dist/src/support/hooks/browserHooks.js',          // your existing hooks
 *     'dist/src/support/a11y/hooks/a11yHooks.js',        // then this
 *     'dist/src/stepDefinitions/**\/*.js',
 *   ]
 */

import { After, AfterAll, Before, type ITestCaseHookParameter } from '@cucumber/cucumber';
import { a11yAutoScan } from '../api.js';
import { flushShardManifest, producedCount } from '../artifact.js';
import { flushCoverage, localSkipCount } from '../coverage.js';
import { clearScenarioContext, setScenarioContext } from '../scenarioContext.js';

Before(function (scenario: ITestCaseHookParameter) {
  setScenarioContext({
    scenarioName: scenario.pickle.name,
    scenarioTags: scenario.pickle.tags.map((t) => t.name),
    featureUri: scenario.pickle.uri,
  });
});

After(async function () {
  const summary = await a11yAutoScan();
  if (summary && !summary.skipped && typeof (this as { attach?: unknown }).attach === 'function') {
    const attach = (this as unknown as { attach: (data: string, mediaType: string) => Promise<void> | void }).attach;
    await attach(
      JSON.stringify(
        {
          scanId: summary.scanId,
          pageKey: summary.pageKey,
          violations: summary.violationCount,
          nodes: summary.nodeCount,
          bySeverity: summary.bySeverity,
          rules: summary.ruleIds,
          note: 'Advisory. Verdicts are assigned by the parent build triage stage.',
        },
        null,
        2
      ),
      'application/json'
    );
  }
  clearScenarioContext();
});

AfterAll(function () {
  flushShardManifest();
  flushCoverage();
  const skips = localSkipCount();
  if (skips > 0) {
    // eslint-disable-next-line no-console
    console.log(`[a11y] this worker skipped ${skips} repeat page visit(s) already covered in this build`);
  }
  if (producedCount() === 0 && process.env.A11Y_MODE !== 'off' && skips === 0) {
    // eslint-disable-next-line no-console
    console.warn('[a11y] This worker produced no scan artifacts. Check A11Y_MODE and your @a11y tags.');
  }
});
