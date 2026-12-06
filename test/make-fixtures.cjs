/* Builds synthetic scan artifacts that exercise the ingest, dedupe and triage paths. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const OUT = process.argv[2];
const scans = path.join(OUT, 'scans');
const shots = path.join(OUT, 'screenshots');
const shards = path.join(OUT, 'shards');
for (const d of [scans, shots, shards]) fs.mkdirSync(d, { recursive: true });

/*
 * Seed the config fixture every triage suite resolves --repo-root against.
 *
 * All six suites compute REPO as <tmp>/repo and expect <tmp>/repo/a11y to hold a real config
 * set, but nothing created it, so a run against a clean temp directory failed in the first
 * suite with "Could not locate a11y/config.json". Copying the repo's own a11y/ here keeps the
 * fixture honest - the tests exercise the config that actually ships - and makes `npm test`
 * work from nothing.
 */
const TMP = path.resolve(OUT, '..', '..');
const repoA11y = path.join(TMP, 'repo', 'a11y');
fs.mkdirSync(path.dirname(repoA11y), { recursive: true });
fs.cpSync(path.join(__dirname, '..', 'a11y'), repoA11y, { recursive: true });

/*
 * Two of those six files are overridden, because the shipped copies are deliberately unusable:
 *
 *  - approvers.json ships REPLACE.* placeholders so nobody can approve a dismissal by
 *    accident. The governance suites need real ids, and they must be the ones the assertions
 *    name: jane.sme holds 'sme' only, bob.program holds 'program' only, and both.roles holds
 *    both (so "one person cannot be the two distinct approvers" is testable). nobody@agency.gov
 *    is deliberately absent - a test asserts it is rejected as unlisted.
 *  - suppressions.yaml is reset to empty, because the suites share this fixture and each one
 *    writes its own cases into it. Left as-is, whatever the previous suite wrote leaks into the
 *    next, which is how a clean run used to fail in four suites at once.
 */
fs.writeFileSync(
  path.join(repoA11y, 'approvers.json'),
  JSON.stringify(
    {
      _comment: 'Test fixture. Not the shipped approver set.',
      approvers: [
        { id: 'jane.sme@agency.gov', name: 'Jane - Accessibility SME', roles: ['sme'] },
        { id: 'bob.program@agency.gov', name: 'Bob - 508 Program Approver', roles: ['program'] },
        { id: 'both.roles@agency.gov', name: 'Both Roles', roles: ['sme', 'program'] },
      ],
    },
    null,
    2
  ),
  'utf8'
);
fs.writeFileSync(path.join(repoA11y, 'suppressions.yaml'), 'version: 1\nsuppressions: []\n', 'utf8');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function run(shardId) {
  return {
    buildNumber: '5000',
    shardId,
    jobName: 'epsi-portal-playwright-automation-pipelin',
    nodeName: `ec2-${shardId}`,
    gitSha: 'abc123def4567890',
    gitBranch: 'main',
    environment: 'test',
    regressionType: 'smoke',
    startedAt: new Date().toISOString(),
  };
}

function aria(tag, extra = {}) {
  return {
    role: null,
    tag,
    attributes: {},
    accessibleName: 'Cancel',
    disabled: false,
    ariaHidden: false,
    focusable: true,
    tabIndex: null,
    ...extra,
  };
}

function node(fp, html, styles, cropName) {
  if (cropName) fs.writeFileSync(path.join(shots, cropName), Buffer.from('89504e470d0a1a0a', 'hex'));
  return {
    fingerprint: fp,
    target: ['#main button.cancel'],
    frameChain: [],
    html,
    failureSummary: 'Fix any of the following: Element has insufficient color contrast',
    failureKey: 'color-contrast',
    checks: {
      any: [
        {
          id: 'color-contrast',
          impact: 'serious',
          message: 'Element has insufficient color contrast of 2.51',
          data: { fgColor: '#767676', bgColor: '#ffffff', contrastRatio: 2.51, expectedContrastRatio: '4.5:1' },
        },
      ],
      all: [],
      none: [],
    },
    evidence: {
      depth: 'full',
      outerHtml: html,
      outerHtmlTruncated: false,
      contentHash: sha(html).slice(0, 32),
      stableAnchor: 'testid=cancel-btn',
      anchorPath: '',
      landmarkChain: [{ tag: 'form', role: null, label: 'Sign in' }, { tag: 'main', role: null, label: null }],
      aria: aria('button'),
      parentAria: aria('div'),
      styles,
      geometry: { x: 320, y: 418, width: 84, height: 32, inViewport: true, visible: true },
      redactedFields: [],
    },
    screenshots: { full: 'page.full.png', crop: cropName || null },
  };
}

function scan(scanId, shardId, pageKey, violations) {
  return {
    schemaVersion: 'scan.v1',
    scanId,
    run: run(shardId),
    page: {
      pageKey,
      url: `https://portal.test/${pageKey}`,
      urlPath: `https://portal.test/${pageKey}`,
      title: pageKey,
      viewport: { width: 1440, height: 900, label: 'desktop' },
      theme: 'light',
      locale: 'en',
      scenarioName: `${pageKey} conformance`,
      scenarioTags: ['@a11y', `@${shardId}`],
      featureUri: `features/${pageKey}.feature`,
      stateLabel: '',
      capturedAt: new Date().toISOString(),
    },
    settle: {
      domContentLoaded: true,
      networkIdle: true,
      networkIdleTimedOut: false,
      fontsReady: true,
      animationsDisabled: true,
      quietPeriodMs: 250,
      durationMs: 900,
    },
    tooling: {
      axeCore: '4.10.0',
      axePlaywright: '4.9.1',
      playwright: '1.47.0',
      scanLayer: '1.0.0',
      rulesetProfileVersion: '1.0.0',
      rulesetTags: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'section508'],
      disabledRules: [],
    },
    scope: { include: [], exclude: [] },
    violations,
    passCount: 42,
    incompleteCount: 1,
    inapplicableCount: 10,
    notScannable: [],
    screenshotBudget: { max: 25, used: violations.length, skipped: 0 },
    durationMs: 1800,
  };
}

const contrastStyles = {
  color: 'rgb(118, 118, 118)',
  'background-color': 'rgba(0, 0, 0, 0)',
  'x-effective-background-color': 'rgb(255, 255, 255)',
  'font-size': '14px',
  'font-weight': '400',
  display: 'inline-block',
};

const contrast = (nodes) => ({
  ruleId: 'color-contrast',
  impact: 'serious',
  help: 'Elements must meet minimum color contrast ratio thresholds',
  helpUrl: 'https://dequeuniversity.com/rules/axe/4.10/color-contrast',
  description: 'Ensures the contrast between foreground and background colors meets WCAG 2 AA thresholds',
  tags: ['cat.color', 'wcag2aa', 'wcag143'],
  wcagCriteria: ['1.4.3'],
  nodes,
  nodeCountTotal: nodes.length,
  nodeCountCaptured: nodes.length,
});

const buttonName = (nodes) => ({
  ruleId: 'button-name',
  impact: 'critical',
  help: 'Buttons must have discernible text',
  helpUrl: 'https://dequeuniversity.com/rules/axe/4.10/button-name',
  description: 'Ensures buttons have discernible text',
  tags: ['cat.name-role-value', 'wcag2a', 'wcag412', 'section508'],
  wcagCriteria: ['4.1.2'],
  nodes,
  nodeCountTotal: nodes.length,
  nodeCountCaptured: nodes.length,
});

// SHARED fingerprint across two pages: the dedupe path.
const sharedFp = 'aaaa111122223333';
const loginOnlyFp = 'bbbb444455556666';
const criticalFp = 'cccc777788889999';

const sharedHtml = '<button class="cancel" data-testid="cancel-btn">Cancel</button>';

fs.writeFileSync(
  path.join(scans, 's1.json'),
  JSON.stringify(
    scan('login__desktop__light__smoke__000001', 'smoke', 'login', [
      contrast([node(sharedFp, sharedHtml, contrastStyles, `${sharedFp}.png`), node(loginOnlyFp, '<a class="help">Need help?</a>', contrastStyles, `${loginOnlyFp}.png`)]),
      buttonName([node(criticalFp, '<button class="icon-only" data-testid="menu-toggle"></button>', { display: 'block' }, null)]),
    ]),
    null,
    2
  )
);

fs.writeFileSync(
  path.join(scans, 's2.json'),
  JSON.stringify(
    scan('dashboard__desktop__light__smoke__000002', 'smoke', 'dashboard', [
      contrast([node(sharedFp, sharedHtml, contrastStyles, `${sharedFp}.png`)]),
    ]),
    null,
    2
  )
);

fs.writeFileSync(
  path.join(scans, 's3.json'),
  JSON.stringify(
    scan('reports__tablet__dark__regression__000003', 'regression', 'reports', [
      contrast([node(sharedFp, sharedHtml, contrastStyles, `${sharedFp}.png`)]),
    ]),
    null,
    2
  )
);

// A deliberately malformed artifact: ingest must reject it, not crash.
fs.writeFileSync(path.join(scans, 'bad-schema.json'), JSON.stringify({ schemaVersion: 'scan.v1', scanId: 'broken' }, null, 2));
fs.writeFileSync(path.join(scans, 'bad-version.json'), JSON.stringify({ schemaVersion: 'scan.v9', scanId: 'future' }, null, 2));

for (const shard of ['smoke', 'regression']) {
  fs.writeFileSync(
    path.join(shards, `${shard}.1234.json`),
    JSON.stringify({ schemaVersion: 'shard.v1', run: run(shard), scans: [], completedAt: new Date().toISOString() }, null, 2)
  );
}

console.log('fixtures written to', OUT);
