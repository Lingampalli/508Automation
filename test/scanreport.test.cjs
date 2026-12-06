/* Pre-triage scan report, and the page-identity fix it surfaced.
 *
 * The property that matters: scan-report.html and review.html must agree on the INPUT, so
 * any difference between them is a triage decision and never a difference in how the two
 * pages read the artifacts. That is why the report is built on ingestScans - the same
 * function the engine calls - and this test asserts the two stay in step.
 *
 * Also covers the bug this feature surfaced: an explicit pageKey was swallowing the
 * stateLabel, so { pageKey: 'login' } and { pageKey: 'login', stateLabel: 'modal-open' }
 * claimed the same identity and page-level dedupe silently dropped the second.
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');

const SCAN = require('../dist/support/a11y');
const TRIAGE = require('../dist/a11y-triage/index.js');
const CLI = path.resolve(__dirname, '../dist/a11y-triage/cli.js');

const T = process.argv[2];
const OUT = path.join(T, 'scanreport', 'a11y');
const FIXTURE = 'file://' + path.resolve(__dirname, 'fixture-page.html');

let pass = 0;
const fails = [];
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    fails.push(`${name}: ${err.message}`);
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

(async () => {
  fs.rmSync(path.join(T, 'scanreport'), { recursive: true, force: true });
  process.env.A11Y_OUT_DIR = OUT;
  process.env.A11Y_MODE = 'all';
  process.env.A11Y_DEDUPE = 'page';
  process.env.A11Y_BUILD_NUMBER = '7001';
  process.env.A11Y_SHARD_ID = 'smoke';
  process.env.TEST_ENV = 'test';
  process.env.GIT_COMMIT = 'abc123def4567890';

  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  SCAN.setPageAccessor(() => page);

  // Three page states, including the explicit-pageKey-plus-stateLabel case.
  for (const [name, state] of [['login', ''], ['dashboard', ''], ['login', 'modal-open']]) {
    SCAN.setScenarioContext({ scenarioName: `${name} conformance`, scenarioTags: ['@a11y'], featureUri: 'f' });
    await page.goto(FIXTURE);
    await SCAN.scanCurrentPage({ pageKey: name, stateLabel: state });
  }
  SCAN.flushShardManifest();
  SCAN.flushCoverage();
  await browser.close();

  console.log('\n-- the identity fix --');

  await check('an explicit pageKey does NOT swallow the stateLabel', () => {
    const names = fs.readdirSync(path.join(OUT, 'scans')).filter((f) => f.endsWith('.json'));
    assert.strictEqual(names.length, 3, `expected 3 scans, got ${names.length}: ${names.join(', ')}`);
    assert.ok(names.some((n) => n.startsWith('login__modal-open__')), `no modal-open artifact: ${names.join(', ')}`);
    assert.ok(names.some((n) => n.startsWith('login__desktop__')), `no bare login artifact: ${names.join(', ')}`);
  });

  await check('the declared state claimed its own coverage entry', () => {
    const claims = fs.readdirSync(path.join(OUT, 'coverage', 'claims'));
    assert.ok(claims.some((c) => c.startsWith('login__modal-open__')), `claims: ${claims.join(', ')}`);
    assert.strictEqual(claims.length, 3);
  });

  console.log('\n-- the report --');

  const out = execFileSync('node', [CLI, 'scan-report', '--out', OUT], { encoding: 'utf8' });
  const stats = JSON.parse(fs.readFileSync(path.join(OUT, 'scan-report.json'), 'utf8'));
  const html = fs.readFileSync(path.join(OUT, 'scan-report.html'), 'utf8');

  await check('writes both scan-report.html and scan-report.json', () => {
    assert.ok(out.includes('report:'), out);
    assert.ok(stats.uniqueFindings > 0, 'no findings counted');
    assert.ok(html.length > 5000, `html suspiciously small: ${html.length} bytes`);
  });

  await check('the page is self-contained and accessible', () => {
    assert.ok(html.startsWith('<!DOCTYPE html>'));
    assert.ok(html.includes('<html lang="en">'), 'must declare a language');
    assert.strictEqual((html.match(/<h1[^>]*>/g) || []).length, 1, 'exactly one h1');
    assert.ok(!/<script/i.test(html), 'must not depend on JavaScript');
    assert.ok(!/src="https?:/i.test(html), 'must not fetch anything remote');
    for (const img of html.match(/<img[^>]*>/g) || []) assert.ok(/\salt="/.test(img), `img without alt: ${img}`);
  });

  await check('redaction holds in the report too', () => {
    assert.ok(!html.includes('123-45-6789'), 'an SSN reached the report');
    assert.ok(!html.includes('caseworker.jane'), 'an email reached the report');
  });

  await check('breaks findings down by rule, criterion and page', () => {
    assert.ok(stats.byRule.length >= 3, `rules: ${stats.byRule.length}`);
    assert.ok(stats.byCriterion.length >= 2, `criteria: ${JSON.stringify(stats.byCriterion)}`);
    assert.ok(stats.byPage.length === 3, `pages: ${JSON.stringify(stats.byPage)}`);
    assert.ok(Object.keys(stats.byImpact).length >= 1);
  });

  await check('reports scan-quality signals triage does not re-report', () => {
    const q = stats.quality;
    for (const k of ['partialEvidence', 'noStableAnchor', 'missingScreenshot', 'screenshotBudgetSkipped',
      'notScannable', 'pagesNotSettled', 'withImageForTriage', 'visualRulesWithoutImage']) {
      assert.strictEqual(typeof q[k], 'number', `missing quality signal ${k}`);
    }
    assert.ok(html.includes('Scan quality'), 'the page must surface them');
  });

  await check('says triage has not run yet, and how to run it', () => {
    assert.strictEqual(stats.triageHasRun, false);
    assert.ok(html.includes('Triage has not run on this build yet'), 'should say so');
    assert.ok(out.includes('then compare scan-report.html against review.html'));
  });

  console.log('\n-- before vs after agree on the input --');

  execFileSync('node', [CLI, 'run', '--dry-run', '--repo-root', path.join(T, 'repo'), '--out', OUT,
    '--cache', path.join(T, 'scanreport', 'cache')], { encoding: 'utf8' });
  const summary = JSON.parse(fs.readFileSync(path.join(OUT, 'triage-summary.json'), 'utf8'));

  await check('scan-report and triage-summary agree on findings and occurrences', () => {
    assert.strictEqual(stats.uniqueFindings, summary.uniqueFindings,
      `report says ${stats.uniqueFindings} findings, triage says ${summary.uniqueFindings}`);
    assert.strictEqual(stats.totalOccurrences, summary.totalOccurrences,
      `report says ${stats.totalOccurrences} occurrences, triage says ${summary.totalOccurrences}`);
    assert.strictEqual(stats.scansIngested, summary.scansIngested);
    assert.deepStrictEqual(stats.scansRejected, summary.scansRejected);
  });

  await check('re-running the report now notices triage has run', () => {
    execFileSync('node', [CLI, 'scan-report', '--out', OUT], { encoding: 'utf8' });
    const s2 = JSON.parse(fs.readFileSync(path.join(OUT, 'scan-report.json'), 'utf8'));
    const h2 = fs.readFileSync(path.join(OUT, 'scan-report.html'), 'utf8');
    assert.strictEqual(s2.triageHasRun, true);
    assert.ok(h2.includes('Triage has since run'), 'should link to the verdicts');
    assert.ok(h2.includes('href="review.html"'));
  });

  await check('an empty scans directory fails with a clear message, not a crash', () => {
    const empty = path.join(T, 'scanreport', 'empty', 'a11y');
    fs.mkdirSync(path.join(empty, 'scans'), { recursive: true });
    let code = 0;
    let stderr = '';
    try {
      execFileSync('node', [CLI, 'scan-report', '--out', empty], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      code = err.status;
      stderr = String(err.stderr || '');
    }
    assert.strictEqual(code, 1, 'should exit 1');
    assert.ok(stderr.includes('No scan artifacts found'), stderr);
  });

  console.log(`\n${pass} passed, ${fails.length} failed`);
  if (fails.length) {
    for (const f of fails) console.log(`  - ${f}`);
    process.exit(1);
  }
})();
