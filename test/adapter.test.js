/* Fingerprint parity + the raw-axe adapter.
 *
 * The question that matters: if a team adapts raw axe output now and adopts the full scan
 * layer later, do the fingerprints match? If not, every suppression, cache entry and Jira
 * link silently re-mints on the day they switch.
 *
 * Also asserts the duplicated identity algorithms in src/support/a11y and src/a11y-triage
 * cannot drift apart.
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { chromium } = require('playwright');

const SCAN = require('../dist/support/a11y');
const TRIAGE = require('../dist/a11y-triage/index.js');

const T = process.argv[2];
const OUT_SCAN = path.join(T, 'parity', 'scan', 'a11y');
const OUT_ADAPT = path.join(T, 'parity', 'adapt', 'a11y');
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
  console.log('\n-- algorithm parity: scan layer vs triage module --');

  await check('computeFingerprint agrees on identical inputs', () => {
    const cases = [
      { ruleId: 'color-contrast', target: ['p[data-testid="x"]'], stableAnchor: 'testid=x', anchorPath: '', failureKey: 'color-contrast' },
      { ruleId: 'button-name', target: ['#main > button:nth-child(3)'], stableAnchor: null, anchorPath: '', failureKey: 'aria-label,button-has-visible-text' },
      { ruleId: 'label', target: ['iframe#f', 'input#q'], stableAnchor: 'id=q', anchorPath: 'span:nth-of-type(2)', failureKey: 'implicit-label' },
    ];
    for (const c of cases) {
      assert.strictEqual(
        TRIAGE.computeFingerprint(c),
        SCAN.computeFingerprint(c),
        `diverged for ${c.ruleId}`
      );
    }
  });

  await check('normaliseSelector, contentHash and buildFailureKey all agree', () => {
    const sels = ['#A > DIV:nth-child(4) span', 'p[id="gen-123"]', 'main  >  section:nth-of-type(2)'];
    for (const s of sels) assert.strictEqual(TRIAGE.normaliseSelector(s), SCAN.normaliseSelector(s), s);

    const html = '<button  id="x"   class="a">Go</button>';
    const styles = { color: 'rgb(1,2,3)', 'font-size': '14px' };
    assert.strictEqual(TRIAGE.contentHash(html, styles), SCAN.contentHash(html, styles));

    const checks = { any: [{ id: 'b' }, { id: 'a' }], all: [{ id: 'c' }], none: [] };
    assert.strictEqual(TRIAGE.buildFailureKey(checks), SCAN.buildFailureKey(checks));
  });

  await check('volatile-id detection agrees', () => {
    for (const v of ['12345', 'mui-1', ':r3a:', 'login-submit', 'applicantSsn', 'a1b2c3d4e5f6g7', '']) {
      assert.strictEqual(TRIAGE.isVolatileIdentifier(v), SCAN.isVolatileIdentifier(v), `diverged for ${JSON.stringify(v)}`);
    }
  });

  /* ------------- the real question: same page, both routes ------------- */

  console.log('\n-- same page via the full scan layer and via the adapter --');

  fs.rmSync(path.join(T, 'parity'), { recursive: true, force: true });

  // Route 1: the full scan layer against a live page.
  process.env.A11Y_OUT_DIR = OUT_SCAN;
  process.env.A11Y_MODE = 'all';
  process.env.A11Y_DEDUPE = 'none';
  process.env.A11Y_SHARD_ID = 'smoke';

  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  SCAN.setPageAccessor(() => page);
  SCAN.setScenarioContext({ scenarioName: 'parity', scenarioTags: ['@a11y'], featureUri: 'f' });
  await page.goto(FIXTURE);
  await SCAN.scanCurrentPage({ pageKey: 'fixture' });

  // Route 2: raw axe on the same page, then the adapter.
  const AxeM = require('@axe-core/playwright');
  const AxeBuilder = AxeM.AxeBuilder || AxeM.default;
  const raw = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'section508']).analyze();
  await browser.close();

  const rawDir = path.join(T, 'parity', 'raw');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.writeFileSync(path.join(rawDir, 'fixture.json'), JSON.stringify(raw, null, 2));

  TRIAGE.ingestAxeDirectory(rawDir, {
    outDir: OUT_ADAPT,
    repoRoot: path.join(T, 'repo'),
    buildNumber: 'parity',
    gitSha: 'x',
    gitBranch: 'x',
    environment: 'test',
    regressionType: 'smoke',
    jobName: 'parity',
    defaultShardId: 'smoke',
    maxHtmlBytes: 4096,
  });

  const readOne = (dir) => {
    const f = fs.readdirSync(path.join(dir, 'scans')).filter((x) => x.endsWith('.json'))[0];
    return JSON.parse(fs.readFileSync(path.join(dir, 'scans', f), 'utf8'));
  };
  const scanArt = readOne(OUT_SCAN);
  const adaptArt = readOne(OUT_ADAPT);

  const index = (art) => {
    const m = new Map();
    for (const v of art.violations) for (const n of v.nodes) m.set(`${v.ruleId}|${n.target.join(' ')}`, n);
    return m;
  };
  const scanNodes = index(scanArt);
  const adaptNodes = index(adaptArt);

  await check('both routes find the same rules and nodes', () => {
    assert.deepStrictEqual(
      adaptArt.violations.map((v) => v.ruleId).sort(),
      scanArt.violations.map((v) => v.ruleId).sort()
    );
    assert.strictEqual(adaptNodes.size, scanNodes.size, `${adaptNodes.size} adapted vs ${scanNodes.size} scanned`);
  });

  await check('fingerprints MATCH for every node whose element carries its own identifier', () => {
    let matched = 0;
    const mismatches = [];
    for (const [key, scanNode] of scanNodes) {
      const adaptNode = adaptNodes.get(key);
      if (!adaptNode) continue;
      // Parity is expected exactly when the scan layer found the anchor ON the element,
      // which is the case the adapter can also see from axe's html.
      if (scanNode.evidence.stableAnchor && scanNode.evidence.anchorPath === '') {
        if (scanNode.fingerprint === adaptNode.fingerprint) matched += 1;
        else mismatches.push(`${key}: scan=${scanNode.fingerprint} adapt=${adaptNode.fingerprint} anchor=${scanNode.evidence.stableAnchor}`);
      }
    }
    assert.ok(matched > 0, 'no element-anchored nodes to compare');
    assert.deepStrictEqual(mismatches, [], `element-anchored fingerprints diverged:\n       ${mismatches.join('\n       ')}`);
    console.log(`       ${matched} element-anchored node(s) matched exactly`);
  });

  await check('nodes needing an ancestor walk are reported as divergent, not silently wrong', () => {
    const needWalk = [...scanNodes.entries()].filter(
      ([, n]) => n.evidence.stableAnchor && n.evidence.anchorPath !== ''
    );
    for (const [key, scanNode] of needWalk) {
      const adaptNode = adaptNodes.get(key);
      if (!adaptNode) continue;
      // The adapter cannot see ancestors, so it must NOT claim it did.
      assert.strictEqual(adaptNode.evidence.anchorPath, '', key);
      assert.strictEqual(adaptNode.evidence.depth, 'partial', key);
    }
    console.log(`       ${needWalk.length} node(s) would need an ancestor walk`);
  });

  await check('the adapter declares every gap instead of faking it', () => {
    for (const v of adaptArt.violations) {
      for (const n of v.nodes) {
        assert.strictEqual(n.evidence.depth, 'partial');
        assert.ok(n.evidence.partialReason.includes('no live page'), n.evidence.partialReason);
        assert.strictEqual(n.evidence.geometry, null, 'geometry must be null, not invented');
        assert.deepStrictEqual(n.evidence.landmarkChain, [], 'landmark chain must be empty, not invented');
        assert.strictEqual(n.evidence.parentAria, null);
      }
    }
    assert.strictEqual(adaptArt.settle.domContentLoaded, false, 'the adapter did not settle the page and must not claim it did');
    assert.ok(adaptArt.tooling.axePlaywright.startsWith('n/a'), adaptArt.tooling.axePlaywright);
  });

  await check('contrast measurements are recovered from axe check data', () => {
    const cc = adaptArt.violations.find((v) => v.ruleId === 'color-contrast');
    assert.ok(cc, 'no color-contrast violation');
    const n = cc.nodes[0];
    assert.ok(n.evidence.styles.color, 'no foreground colour recovered');
    assert.ok(n.evidence.styles['x-effective-background-color'], 'no backdrop recovered');
    assert.ok(n.evidence.styles['x-measured-contrast-ratio'], 'no measured ratio recovered');
    assert.ok(n.evidence.styles['x-required-contrast-ratio'], 'no required ratio recovered');
  });

  await check('aria state visible in the markup is parsed out', () => {
    const anyNode = [...adaptNodes.values()].find((n) => n.evidence.aria.attributes['aria-disabled']);
    assert.ok(anyNode, 'aria-disabled was not parsed from the markup');
    assert.strictEqual(anyNode.evidence.aria.disabled, true);
  });

  await check('axe version and viewport are carried over from the raw output', () => {
    assert.strictEqual(adaptArt.tooling.axeCore, raw.testEngine.version);
    assert.strictEqual(adaptArt.page.viewport.width, raw.testEnvironment.windowWidth);
    assert.strictEqual(adaptArt.page.viewport.label, 'desktop');
  });

  await check('redaction runs on adapted evidence too', () => {
    const txt = JSON.stringify(adaptArt);
    assert.ok(!txt.includes('123-45-6789'), 'an SSN survived adapter redaction');
    assert.ok(!txt.includes('caseworker.jane'), 'an email survived adapter redaction');
    assert.ok(txt.includes('[REDACTED]'), 'nothing was redacted');
  });

  /* ---------------------- the adapted artifacts actually triage ---------------------- */

  console.log('\n-- adapted artifacts through the real triage pipeline --');

  await check('ingest accepts adapted artifacts with zero rejections', () => {
    const ing = TRIAGE.ingestScans(path.join(OUT_ADAPT, 'scans'));
    assert.strictEqual(ing.rejected.length, 0, JSON.stringify(ing.rejected, null, 2));
    assert.ok(ing.groups.length > 0);
  });

  await check('a full triage run succeeds on adapter output', () => {
    const { execFileSync } = require('child_process');
    const out = execFileSync(
      'node',
      [
        path.resolve(__dirname, '../dist/a11y-triage/cli.js'),
        'run', '--dry-run',
        '--repo-root', path.join(T, 'repo'),
        '--out', OUT_ADAPT,
        '--cache', path.join(T, 'parity', 'cache'),
      ],
      { encoding: 'utf8' }
    );
    assert.ok(out.includes('review page:'), out);
    assert.ok(fs.existsSync(path.join(OUT_ADAPT, 'review.html')));
    const res = TRIAGE.verifyAuditLog(path.join(OUT_ADAPT, 'audit-log.jsonl'));
    assert.ok(res.ok, 'audit chain from adapted artifacts did not verify');
  });

  await check('visual rules get no image, so the prompt forbids appearance-based dismissal', () => {
    const v = JSON.parse(fs.readFileSync(path.join(OUT_ADAPT, 'verdicts.json'), 'utf8'));
    const cc = v.verdicts.find((x) => x.ruleId === 'color-contrast');
    assert.ok(cc, 'no color-contrast verdict');
    assert.strictEqual(cc.provenance.imageAttached, false, 'the adapter had no crop to attach');
  });

  /* ------------------------------ wrapper tolerance ------------------------------ */

  console.log('\n-- tolerates the shapes teams actually write --');

  await check('bare AxeResults, an array, and common wrappers are all recognised', () => {
    const one = { violations: [], url: 'https://p/x' };
    for (const [label, doc] of [
      ['bare', one],
      ['array', [one, one]],
      ['{results}', { results: one, pageKey: 'k' }],
      ['{axeResults}', { axeResults: one }],
      ['{data}', { data: one }],
      ['{report}', { report: one }],
    ]) {
      const found = TRIAGE.extractResults(doc);
      assert.ok(found.length >= 1, `${label} was not recognised`);
    }
    assert.strictEqual(TRIAGE.extractResults({ nothing: true }).length, 0, 'a non-axe document must not be accepted');
  });

  await check('embedded metadata on a wrapper is picked up', () => {
    const found = TRIAGE.extractResults({ results: { violations: [], url: 'https://p/x' }, pageKey: 'checkout', theme: 'dark', viewportWidth: 390 });
    assert.strictEqual(found[0].meta.pageKey, 'checkout');
    assert.strictEqual(found[0].meta.theme, 'dark');
    assert.strictEqual(found[0].meta.viewportWidth, 390);
  });

  await check('a file with no axe results is skipped with a reason, not crashed on', () => {
    const d = path.join(T, 'parity', 'junk');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'notaxe.json'), JSON.stringify({ hello: 'world' }));
    const s = TRIAGE.ingestAxeDirectory(d, {
      outDir: path.join(T, 'parity', 'junkout'), repoRoot: path.join(T, 'repo'),
      buildNumber: 'x', gitSha: 'x', gitBranch: 'x', environment: 'x',
      regressionType: 'x', jobName: 'x', defaultShardId: 'x', maxHtmlBytes: 4096,
    });
    assert.strictEqual(s.artifactsWritten.length, 0);
    assert.strictEqual(s.filesSkipped.length, 1);
    assert.ok(s.filesSkipped[0].reason.includes('violations'), s.filesSkipped[0].reason);
  });

  console.log(`\n${pass} passed, ${fails.length} failed`);
  if (fails.length) {
    for (const f of fails) console.log(`  - ${f}`);
    process.exit(1);
  }
})();
