import { Then, When } from '@cucumber/cucumber';
import { scanCurrentPage } from '../support/a11y/index.js';
import type { ScanResultSummary } from '../support/a11y/index.js';

/**
 * Reusable Gherkin steps for Section 508 scanning (S1.2).
 *
 * Assertion behaviour is deliberately configurable, because the rollout plan turns the
 * gate on in warn mode for a full sprint before it can fail anything:
 *
 *   A11Y_STEP_ASSERT=off     (default) record the scan, never fail the step
 *   A11Y_STEP_ASSERT=warn    same as off, but print a summary line per scan
 *   A11Y_STEP_ASSERT=strict  fail the step on any critical or serious axe impact
 *
 * Even in strict mode these steps assert on raw axe impact, NOT on a triage verdict.
 * Verdicts need Bedrock and a human reviewer, neither of which exists inside a browser
 * test. Verdict-aware gating is the parent build's job in Phase 5.
 */

type AssertMode = 'off' | 'warn' | 'strict';

function assertMode(): AssertMode {
  const v = (process.env.A11Y_STEP_ASSERT || 'off').toLowerCase();
  return v === 'strict' || v === 'warn' ? (v as AssertMode) : 'off';
}

function describe(summary: ScanResultSummary): string {
  const sev = Object.keys(summary.bySeverity)
    .sort()
    .map((k) => `${k}=${summary.bySeverity[k]}`)
    .join(' ');
  return `${summary.violationCount} rule(s), ${summary.nodeCount} node(s)${sev ? ` [${sev}]` : ''}`;
}

function handle(summary: ScanResultSummary, label: string): void {
  const mode = assertMode();

  // Page-level coverage dedupe means this page was already scanned in this build. The
  // step is a no-op, and it must not assert: the finding (if any) belongs to the scan
  // that did run, and the build-level gate in Phase 5 is what acts on it.
  if (summary.skipped) {
    if (mode !== 'off') {
      // eslint-disable-next-line no-console
      console.log(`[a11y] ${label}: skipped - ${summary.skipReason} (page ${summary.pageKey})`);
    }
    return;
  }

  if (mode === 'off') return;

  // eslint-disable-next-line no-console
  console.log(`[a11y] ${label}: ${describe(summary)} -> ${summary.file}`);

  if (mode !== 'strict') return;

  const blocking = (summary.bySeverity.critical ?? 0) + (summary.bySeverity.serious ?? 0);
  if (blocking > 0) {
    const rules = summary.ruleIds.join(', ');
    throw new Error(
      `[a11y] ${label} found ${blocking} critical/serious accessibility node(s). Rules: ${rules}. ` +
        `Scan artifact: ${summary.file}`
    );
  }
}

Then('the page passes the Section 508 accessibility scan', async function () {
  const summary = await scanCurrentPage();
  handle(summary, 'page scan');
});

Then('the page passes the Section 508 accessibility scan as {string}', async function (pageKey: string) {
  const summary = await scanCurrentPage({ pageKey });
  handle(summary, `page scan (${pageKey})`);
});

Then('the {string} region passes the Section 508 accessibility scan', async function (selector: string) {
  const summary = await scanCurrentPage({ include: [selector], stateLabel: 'region' });
  handle(summary, `region scan (${selector})`);
});

Then(
  'the page passes the Section 508 accessibility scan excluding {string}',
  async function (selector: string) {
    const summary = await scanCurrentPage({ exclude: [selector] });
    handle(summary, `page scan excluding ${selector}`);
  }
);

/**
 * Multi-state scanning. Use this when one scenario needs several scans - modal open and
 * closed, a wizard step at a time - so each state gets its own artifact rather than being
 * collapsed into the teardown scan.
 */
When('I capture an accessibility scan of the {string} state', async function (stateLabel: string) {
  const summary = await scanCurrentPage({ stateLabel });
  handle(summary, `state scan (${stateLabel})`);
});

When(
  'I capture an accessibility scan of the {string} state once {string} is visible',
  async function (stateLabel: string, settleSelector: string) {
    const summary = await scanCurrentPage({ stateLabel, settleSelector });
    handle(summary, `state scan (${stateLabel})`);
  }
);
