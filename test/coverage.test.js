/* Page coverage dedupe: real browser, real axe, and real cross-process contention.
 *
 *   1. id-bearing URLs collapse to one page (/application/12345 -> /application/:id)
 *   2. the same page visited by many scenarios is scanned ONCE per build
 *   3. the matrix still multiplies: page x viewport x theme each get their own scan
 *   4. a declared stateLabel is its own page, so named states are never collapsed away
 *   5. A11Y_DEDUPE=none restores scan-every-time
 *   6. two concurrent PROCESSES racing for the same page produce exactly one scan
 *   7. an abandoned claim is stolen after staleClaimMs, so no page is lost
 *   8. the triage stage reports pages covered and visits deduplicated
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { chromium } = require('playwright');
const { execFileSync } = require('child_process');

const SCAN = require('./scan-build/dist/support/a11y');
const TRIAGE = require('../packages/a11y-triage/dist/index.js');

const T = process.argv[2];
const OUT = path.join(T, 'coverage-test', 'a11y');
const FIXTURE = path.resolve(__dirname, 'fixture-page.html');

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

const scanFiles = () => fs.readdirSync(path.join(OUT, 'scans')).filter((f) => f.endsWith('.json'));
const scanned = () =>
  scanFiles().map((f) => JSON.parse(fs.readFileSync(path.join(OUT, 'scans', f), 'utf8')));

/* Serve the fixture at arbitrary paths so URL normalisation can be exercised. */
function startServer() {
  const http = require('http');
  const html = fs.readFileSync(FIXTURE, 'utf8');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

(async () => {
  console.log('\n-- page identity (pure, no browser) --');

  await check('numeric, uuid and prefixed ids all collapse', () => {
    const cases = [
      ['https://p.test/application/12345', '/application/:id'],
      ['https://p.test/application/67890/documents', '/application/:id/documents'],
      ['https://p.test/claim/3f8a1c2e-4b5d-6789-abcd-ef0123456789', '/claim/:id'],
      ['https://p.test/case/CASE2024001', '/case/:id'],
      ['https://p.test/audit/2026-03-14', '/audit/:id'],
    ];
    for (const [url, expected] of cases) {
      const got = SCAN.canonicalPagePath(url, SCAN.DEFAULT_PAGE_IDENTITY).path;
      assert.strictEqual(got, expected, `${url} -> ${got}`);
    }
  });

  await check('real words are NOT collapsed', () => {
    for (const url of [
      'https://p.test/benefits/apply',
      'https://p.test/reports/quarterly',
      'https://p.test/profile/settings',
      'https://p.test/forms/w2',
    ]) {
      const got = SCAN.canonicalPagePath(url, SCAN.DEFAULT_PAGE_IDENTITY);
      assert.ok(!got.path.includes(':id'), `over-collapsed: ${url} -> ${got.path}`);
    }
  });

  await check('explicit route patterns win over the heuristic', () => {
    const cfg = { ...SCAN.DEFAULT_PAGE_IDENTITY, routePatterns: ['/benefits/:programme/apply'] };
    assert.strictEqual(SCAN.canonicalPagePath('https://p.test/benefits/snap/apply', cfg).path, '/benefits/:programme/apply');
  });

  await check('significant query params form part of the identity', () => {
    const cfg = { ...SCAN.DEFAULT_PAGE_IDENTITY, significantQueryParams: ['tab'] };
    const a = SCAN.canonicalPagePath('https://p.test/case/99?tab=documents&trace=abc', cfg).path;
    const b = SCAN.canonicalPagePath('https://p.test/case/99?tab=history&trace=xyz', cfg).path;
    assert.strictEqual(a, '/case/:id?tab=documents');
    assert.notStrictEqual(a, b, 'different tabs must be different pages');
  });

  /* ------------------------------ with a browser ------------------------------ */

  const server = await startServer();
  const base = `http://127.0.0.1:${server.address().port}`;

  fs.rmSync(OUT, { recursive: true, force: true });
  process.env.A11Y_OUT_DIR = OUT;
  process.env.A11Y_MODE = 'all';
  process.env.A11Y_DEDUPE = 'page';
  process.env.A11Y_BUILD_NUMBER = '6001';
  process.env.A11Y_SHARD_ID = 'regression';
  process.env.TEST_ENV = 'test';

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  SCAN.setPageAccessor(() => page);

  async function visit(url, scenarioName, options = {}) {
    SCAN.setScenarioContext({ scenarioName, scenarioTags: ['@a11y'], featureUri: 'features/x.feature' });
    await page.goto(url);
    return SCAN.scanCurrentPage(options);
  }

  console.log('\n-- dedupe across scenarios --');

  // Eight scenarios, three distinct pages after id normalisation.
  const results = [];
  results.push(await visit(`${base}/application/12345`, 'apply as new claimant'));
  results.push(await visit(`${base}/application/67890`, 'apply as returning claimant'));
  results.push(await visit(`${base}/application/11111`, 'apply with dependents'));
  results.push(await visit(`${base}/benefits/apply`, 'start an application'));
  results.push(await visit(`${base}/benefits/apply`, 'resume an application'));
  results.push(await visit(`${base}/benefits/apply`, 'abandon an application'));
  results.push(await visit(`${base}/reports/quarterly`, 'view quarterly report'));
  results.push(await visit(`${base}/reports/quarterly`, 'export quarterly report'));

  await check('eight scenario visits produced three scans', () => {
    const performed = results.filter((r) => !r.skipped);
    assert.strictEqual(performed.length, 3, `expected 3 scans, got ${performed.length}`);
    assert.strictEqual(scanFiles().length, 3);
  });

  await check('the three id-bearing URLs collapsed into one page', () => {
    const keys = scanned().map((s) => s.page.canonicalPath).sort();
    assert.deepStrictEqual(keys, ['/application/:id', '/benefits/apply', '/reports/quarterly']);
  });

  await check('skipped visits say why, and name the page', () => {
    const skips = results.filter((r) => r.skipped);
    assert.strictEqual(skips.length, 5);
    for (const s of skips) {
      assert.ok(s.skipReason.includes('already scanned'), s.skipReason);
      assert.ok(s.pageKey, 'a skipped result must still report which page it was');
    }
  });

  console.log('\n-- the matrix still multiplies --');

  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mobilePage = await mobile.newPage();
  SCAN.setPageAccessor(() => mobilePage);
  SCAN.setScenarioContext({ scenarioName: 'apply on mobile', scenarioTags: ['@a11y'], featureUri: 'f' });
  await mobilePage.goto(`${base}/benefits/apply`);
  const mobileResult = await SCAN.scanCurrentPage();

  await check('the same page at a different viewport is scanned again', () => {
    assert.ok(!mobileResult.skipped, 'mobile viewport must not be deduped against desktop');
    assert.strictEqual(scanFiles().length, 4);
  });

  const dark = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
  const darkPage = await dark.newPage();
  SCAN.setPageAccessor(() => darkPage);
  SCAN.setScenarioContext({ scenarioName: 'apply in dark mode', scenarioTags: ['@a11y'], featureUri: 'f' });
  await darkPage.goto(`${base}/benefits/apply`);
  const darkResult = await SCAN.scanCurrentPage();

  await check('the same page in a different theme is scanned again', () => {
    assert.ok(!darkResult.skipped, 'dark theme must not be deduped against light');
    assert.strictEqual(scanFiles().length, 5);
  });

  console.log('\n-- declared states are their own pages --');

  SCAN.setPageAccessor(() => page);
  const state1 = await visit(`${base}/benefits/apply`, 'open the help dialog', { stateLabel: 'help-dialog-open' });
  const state2 = await visit(`${base}/benefits/apply`, 'open the help dialog again', { stateLabel: 'help-dialog-open' });

  await check('a named state gets its own scan, and is then itself deduped', () => {
    assert.ok(!state1.skipped, 'a declared state must not be collapsed into the bare page');
    assert.ok(state2.skipped, 'the same declared state should dedupe on the second visit');
    assert.strictEqual(scanFiles().length, 6);
  });

  await check('force bypasses dedupe for a page that genuinely differs per scenario', async () => {
    const before = scanFiles().length;
    const forced = await visit(`${base}/benefits/apply`, 'per-claimant content', { force: true });
    assert.ok(!forced.skipped);
    assert.strictEqual(scanFiles().length, before + 1);
  });

  console.log('\n-- A11Y_DEDUPE=none --');

  await check('dedupe can be turned off per job', async () => {
    const out2 = path.join(T, 'coverage-test-nodedupe', 'a11y');
    fs.rmSync(out2, { recursive: true, force: true });
    const code = `
      process.env.A11Y_OUT_DIR = ${JSON.stringify(out2)};
      process.env.A11Y_MODE = 'all';
      process.env.A11Y_DEDUPE = 'none';
      process.env.A11Y_SHARD_ID = 'nodedupe';
      const { chromium } = require('playwright');
      const S = require(${JSON.stringify(path.resolve(__dirname, 'scan-build/dist/support/a11y'))});
      (async () => {
        const b = await chromium.launch();
        const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
        S.setPageAccessor(() => p);
        for (const n of [1, 2, 3]) {
          S.setScenarioContext({ scenarioName: 'visit ' + n, scenarioTags: ['@a11y'], featureUri: 'f' });
          await p.goto('${base}/benefits/apply');
          await S.scanCurrentPage();
        }
        await b.close();
      })();
    `;
    const f = path.join(T, 'nodedupe.js');
    fs.writeFileSync(f, code);
    // Must be ASYNC: the fixture server lives in this process, and execFileSync would
    // block its event loop so the child's requests would be refused.
    const { execFile } = require('child_process');
    await new Promise((resolve, reject) => {
      execFile('node', [f], { cwd: path.resolve(__dirname, '..') }, (err, _stdout, stderr) =>
        err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve()
      );
    });
    const n = fs.readdirSync(path.join(out2, 'scans')).filter((x) => x.endsWith('.json')).length;
    assert.strictEqual(n, 3, `expected 3 scans with dedupe off, got ${n}`);
  });

  console.log('\n-- cross-process contention (the EFS case) --');

  await check('two concurrent processes racing one page produce exactly one scan', async () => {
    const out3 = path.join(T, 'coverage-race', 'a11y');
    fs.rmSync(out3, { recursive: true, force: true });

    const worker = (shard) => `
      process.env.A11Y_OUT_DIR = ${JSON.stringify(out3)};
      process.env.A11Y_MODE = 'all';
      process.env.A11Y_DEDUPE = 'page';
      process.env.A11Y_SHARD_ID = '${shard}';
      const { chromium } = require('playwright');
      const S = require(${JSON.stringify(path.resolve(__dirname, 'scan-build/dist/support/a11y'))});
      (async () => {
        const b = await chromium.launch();
        const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
        S.setPageAccessor(() => p);
        S.setScenarioContext({ scenarioName: '${shard} scenario', scenarioTags: ['@a11y'], featureUri: 'f' });
        await p.goto('${base}/benefits/apply');
        const r = await S.scanCurrentPage();
        S.flushCoverage();
        process.stdout.write(JSON.stringify({ shard: '${shard}', skipped: !!r.skipped }));
        await b.close();
      })();
    `;

    const files = ['raceA', 'raceB', 'raceC', 'raceD'].map((s) => {
      const f = path.join(T, `${s}.js`);
      fs.writeFileSync(f, worker(s));
      return f;
    });

    // All four start at once, all target the same page. Exactly one must win the claim.
    const { execFile } = require('child_process');
    const runs = files.map(
      (f) =>
        new Promise((resolve) => {
          execFile('node', [f], { cwd: path.resolve(__dirname, '..') }, (err, stdout) => {
            try {
              resolve(JSON.parse(stdout.trim().split('\n').pop()));
            } catch {
              resolve({ shard: f, skipped: null, error: String(err) });
            }
          });
        })
    );
    const outcomes = await Promise.all(runs);
    const winners = outcomes.filter((o) => o.skipped === false);
    const n = fs.readdirSync(path.join(out3, 'scans')).filter((x) => x.endsWith('.json')).length;

    assert.strictEqual(winners.length, 1, `expected exactly 1 winner, got ${winners.length}: ${JSON.stringify(outcomes)}`);
    assert.strictEqual(n, 1, `expected exactly 1 scan artifact on disk, got ${n}`);
  });

  console.log('\n-- stale claim recovery --');

  await check('an abandoned claim is stolen so the page is not lost', async () => {
    const out4 = path.join(T, 'coverage-stale', 'a11y');
    fs.rmSync(out4, { recursive: true, force: true });
    const claims = path.join(out4, 'coverage', 'claims');
    fs.mkdirSync(claims, { recursive: true });

    const key = { pageKey: 'benefits-apply', viewport: 'desktop', theme: 'light' };
    const claimKey = SCAN.claimKeyFor(key);

    // A worker that claimed and died: no scanId, claimed well past the stale window.
    fs.writeFileSync(
      path.join(claims, `${claimKey}.json`),
      JSON.stringify({
        claimKey,
        ...key,
        canonicalPath: '/benefits/apply',
        claimedBy: { shardId: 'dead-node', pid: 999999, scenarioName: 'killed mid-scan', featureUri: 'f' },
        claimedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      })
    );

    const prev = process.env.A11Y_OUT_DIR;
    process.env.A11Y_OUT_DIR = out4;
    try {
      const outcome = SCAN.claimPage(key, { scenarioName: 'retry', featureUri: 'f', canonicalPath: '/benefits/apply' }, 120000);
      assert.strictEqual(outcome.claimed, true, 'a stale claim must be stealable');
      assert.ok(outcome.stolenFrom, 'the steal should record who abandoned it');
      assert.strictEqual(outcome.stolenFrom.claimedBy.shardId, 'dead-node');
    } finally {
      process.env.A11Y_OUT_DIR = prev;
    }
  });

  await check('a FRESH in-flight claim is NOT stolen', () => {
    const out5 = path.join(T, 'coverage-fresh', 'a11y');
    fs.rmSync(out5, { recursive: true, force: true });
    const claims = path.join(out5, 'coverage', 'claims');
    fs.mkdirSync(claims, { recursive: true });

    const key = { pageKey: 'reports-quarterly', viewport: 'desktop', theme: 'light' };
    const claimKey = SCAN.claimKeyFor(key);
    fs.writeFileSync(
      path.join(claims, `${claimKey}.json`),
      JSON.stringify({
        claimKey,
        ...key,
        canonicalPath: '/reports/quarterly',
        claimedBy: { shardId: 'busy-node', pid: 123, scenarioName: 'in progress', featureUri: 'f' },
        claimedAt: new Date().toISOString(),
      })
    );

    const prev = process.env.A11Y_OUT_DIR;
    process.env.A11Y_OUT_DIR = out5;
    try {
      const outcome = SCAN.claimPage(key, { scenarioName: 'retry', featureUri: 'f', canonicalPath: '/x' }, 120000);
      assert.strictEqual(outcome.claimed, false);
      assert.strictEqual(outcome.reason, 'in-progress');
    } finally {
      process.env.A11Y_OUT_DIR = prev;
    }
  });

  /* ------------------------------ triage reporting ------------------------------ */

  console.log('\n-- triage reports coverage --');

  SCAN.flushCoverage();
  await browser.close();
  server.close();

  await check('the triage stage reports pages covered and visits deduplicated', () => {
    execFileSync(
      'node',
      [
        path.resolve(__dirname, '../packages/a11y-triage/dist/cli.js'),
        'run',
        '--dry-run',
        '--repo-root',
        path.join(T, 'repo'),
        '--out',
        OUT,
        '--cache',
        path.join(T, 'coverage-cache'),
      ],
      { encoding: 'utf8' }
    );

    const s = JSON.parse(fs.readFileSync(path.join(OUT, 'triage-summary.json'), 'utf8'));
    assert.strictEqual(s.pageCoverage.enabled, true);
    assert.ok(s.pageCoverage.pagesCovered >= 6, `pagesCovered=${s.pageCoverage.pagesCovered}`);
    assert.ok(s.pageCoverage.repeatVisitsSkipped >= 6, `repeatVisitsSkipped=${s.pageCoverage.repeatVisitsSkipped}`);
    assert.strictEqual(s.pageCoverage.pagesClaimedButNotScanned, 0);

    const cov = JSON.parse(fs.readFileSync(path.join(OUT, 'page-coverage.json'), 'utf8'));
    assert.ok(Array.isArray(cov.pages) && cov.pages.length > 0);
    const apply = cov.pages.find((p) => p.canonicalPath === '/benefits/apply' && p.viewport === 'desktop' && p.theme === 'light');
    assert.ok(apply, 'the deduped page is missing from the coverage report');
    assert.ok(apply.repeatVisitsSkipped >= 2, `expected recorded skips, got ${apply.repeatVisitsSkipped}`);
    assert.ok(apply.firstScenario, 'the report must name which scenario actually covered the page');
  });

  await check('the review page states the coverage position', () => {
    const html = fs.readFileSync(path.join(OUT, 'review.html'), 'utf8');
    assert.ok(html.includes('Page coverage'), 'review page does not mention coverage');
    assert.ok(/repeat visit\(s\) from other scenarios were deduplicated/.test(html));
  });

  console.log(`\n${pass} passed, ${fails.length} failed`);
  if (fails.length) {
    for (const f of fails) console.log(`  - ${f}`);
    process.exit(1);
  }
})();
