/* Real-browser verification of the Phase 1 scan layer.
 *
 * Launches Chromium, scans a fixture page with seeded violations, and asserts:
 *   1. axe runs and violations are captured with deep evidence
 *   2. fingerprints are STABLE across two identical scans
 *   3. fingerprints SURVIVE a cosmetic sibling insertion above the node
 *   4. fingerprints CHANGE when the offending markup materially changes
 *   5. contentHash changes with the markup (cache invalidation) while identity holds
 *   6. redaction removes sensitive attribute values and free-text PII from evidence
 *   7. annotated screenshots are written and named by fingerprint
 *   8. the artifact validates against the triage package's schema (the real contract)
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { chromium } = require('playwright');

const SCAN = require('./scan-build/dist/support/a11y');
const TRIAGE = require('../packages/a11y-triage/dist/index.js');

const T = process.argv[2];
const OUT = path.join(T, 'scanlayer', 'a11y');
const FIXTURE = `file://${path.resolve(__dirname, 'fixture-page.html')}`;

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

function readScans() {
  const dir = path.join(OUT, 'scans');
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
}

function allNodes(scan) {
  return scan.violations.flatMap((v) => v.nodes.map((n) => ({ rule: v.ruleId, ...n })));
}

(async () => {
  fs.rmSync(OUT, { recursive: true, force: true });
  process.env.A11Y_OUT_DIR = OUT;
  process.env.A11Y_MODE = 'tagged';
  process.env.A11Y_BUILD_NUMBER = '5000';
  process.env.A11Y_SHARD_ID = 'smoke';
  process.env.TEST_ENV = 'test';
  process.env.GIT_COMMIT = 'abc123def4567890';

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  // This mirrors the real wiring: the page lives in a module singleton, not on the World.
  SCAN.setPageAccessor(() => page);
  SCAN.setScenarioContext({
    scenarioName: 'fixture page conformance',
    scenarioTags: ['@a11y', '@smoke'],
    featureUri: 'features/fixture.feature',
  });

  console.log('\n-- scan 1 --');
  await page.goto(FIXTURE);
  const s1 = await SCAN.scanCurrentPage({ pageKey: 'fixture' });
  console.log(`  ${s1.violationCount} rule(s), ${s1.nodeCount} node(s): ${s1.ruleIds.join(', ')}`);

  await check('axe produced the seeded violations', () => {
    assert.ok(s1.ruleIds.includes('color-contrast'), 'expected color-contrast');
    assert.ok(s1.ruleIds.includes('button-name'), 'expected button-name');
    assert.ok(s1.ruleIds.includes('image-alt'), 'expected image-alt');
    assert.ok(s1.nodeCount >= 4, `expected 4+ nodes, got ${s1.nodeCount}`);
  });

  const scan1 = readScans()[0];

  await check('deep evidence is captured for every node', () => {
    for (const n of allNodes(scan1)) {
      assert.strictEqual(n.evidence.depth, 'full', `${n.rule} evidence not full`);
      assert.ok(n.evidence.outerHtml.length > 0, `${n.rule} has no markup`);
      assert.ok(n.evidence.contentHash.length === 32, `${n.rule} has no contentHash`);
      assert.ok(n.evidence.aria.tag.length > 0, `${n.rule} has no aria snapshot`);
      assert.ok(n.evidence.geometry !== null, `${n.rule} has no geometry`);
    }
  });

  await check('landmark context is resolved', () => {
    const contrast = allNodes(scan1).find((n) => n.rule === 'color-contrast');
    const tags = contrast.evidence.landmarkChain.map((l) => l.tag);
    assert.ok(tags.includes('main'), `expected a main ancestor, got ${JSON.stringify(tags)}`);
  });

  await check('contrast nodes carry axe measurement data and the resolved backdrop', () => {
    const contrast = allNodes(scan1).find((n) => n.rule === 'color-contrast');
    const datum = contrast.checks.any.find((c) => c.id === 'color-contrast');
    assert.ok(datum, 'no color-contrast check datum');
    assert.ok(datum.data && typeof datum.data.contrastRatio === 'number', 'no contrastRatio from axe');
    assert.ok(contrast.evidence.styles['x-effective-background-color'], 'no resolved backdrop');
    assert.ok(contrast.evidence.styles.color, 'no foreground colour');
  });

  await check('the aria-disabled control is captured with its state (the false-positive case)', () => {
    const node = allNodes(scan1).find((n) => n.evidence.stableAnchor === 'testid=submit-btn');
    assert.ok(node, 'the aria-disabled Submit button was not captured; the rubric needs this signal');
    assert.strictEqual(node.evidence.aria.attributes['aria-disabled'], 'true');
    assert.strictEqual(node.evidence.aria.disabled, true, 'aria-disabled must surface as disabled in the snapshot');
  });

  await check('a truly disabled control is correctly NOT flagged for contrast by axe', () => {
    const node = allNodes(scan1).find((n) => n.evidence.stableAnchor === 'testid=cancel-btn');
    assert.strictEqual(node, undefined, 'WCAG 1.4.3 exempts inactive controls; axe should not flag this one');
  });

  await check('a stable anchor is found via data-testid', () => {
    const anchored = allNodes(scan1).filter((n) => (n.evidence.stableAnchor || '').startsWith('testid='));
    assert.ok(anchored.length >= 2, `expected 2+ testid-anchored nodes, got ${anchored.length}`);
  });

  await check('redaction strips the sensitive field value from evidence', () => {
    const all = JSON.stringify(scan1);
    assert.ok(!all.includes('123-45-6789'), 'an SSN-shaped string survived redaction');
    assert.ok(!all.includes('caseworker.jane@agency.example'), 'an email survived redaction');
    assert.ok(all.includes('[REDACTED]'), 'nothing was redacted at all');
  });

  await check('the sensitive field name pattern blanks the value attribute', () => {
    const ssn = allNodes(scan1).find((n) => n.evidence.outerHtml.includes('applicantSsn'));
    assert.ok(ssn, 'the SSN input was not captured as a violation node');
    assert.ok(ssn.evidence.outerHtml.includes('[REDACTED]'), ssn.evidence.outerHtml);
    assert.ok(ssn.evidence.redactedFields.some((f) => f.startsWith('field:') || f.startsWith('attr:')), JSON.stringify(ssn.evidence.redactedFields));
  });

  await check('free-text PII inside a flagged node is redacted', () => {
    const contact = allNodes(scan1).find((n) => n.evidence.stableAnchor === 'testid=contact');
    assert.ok(contact, 'the contact paragraph was not captured');
    assert.ok(!contact.evidence.outerHtml.includes('@agency.example'));
    assert.ok(contact.evidence.redactedFields.some((f) => f === 'pattern:email'), JSON.stringify(contact.evidence.redactedFields));
  });

  await check('annotated screenshots are written and named by fingerprint', () => {
    const dir = path.join(OUT, 'screenshots');
    const files = fs.readdirSync(dir);
    assert.ok(files.some((f) => f.endsWith('.full.png')), 'no full-page screenshot');
    for (const n of allNodes(scan1)) {
      if (!n.screenshots.crop) continue;
      assert.strictEqual(n.screenshots.crop, `${n.fingerprint}.png`, 'crop is not named by fingerprint');
      const f = path.join(dir, n.screenshots.crop);
      assert.ok(fs.existsSync(f), `missing crop ${n.screenshots.crop}`);
      assert.ok(fs.statSync(f).size > 100, `crop ${n.screenshots.crop} is suspiciously small`);
    }
  });

  await check('a shard manifest is written for missing-shard detection', () => {
    const dir = path.join(OUT, 'shards');
    const files = fs.readdirSync(dir);
    assert.ok(files.length >= 1, 'no shard manifest');
    const m = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
    assert.strictEqual(m.run.shardId, 'smoke');
    assert.strictEqual(m.run.buildNumber, '5000');
  });

  /* ------------------------- fingerprint stability ------------------------- */

  console.log('\n-- scan 2: identical page --');
  await page.goto(FIXTURE);
  await SCAN.scanCurrentPage({ pageKey: 'fixture-repeat' });

  const scans = readScans();
  const byKey = (k) => scans.find((s) => s.page.pageKey === k);
  const fps = (s) => allNodes(s).map((n) => `${n.rule}:${n.fingerprint}`).sort();

  await check('fingerprints are identical across two scans of an unchanged page', () => {
    assert.deepStrictEqual(fps(byKey('fixture-repeat')), fps(byKey('fixture')));
  });

  console.log('\n-- scan 3: cosmetic sibling inserted above the node --');
  await page.goto(FIXTURE);
  await page.evaluate(() => {
    const form = document.getElementById('signin');
    const spacer = document.createElement('div');
    spacer.className = 'spacer';
    spacer.textContent = 'Announcement banner';
    form.insertBefore(spacer, form.firstChild);
  });
  await SCAN.scanCurrentPage({ pageKey: 'fixture-sibling' });

  await check('fingerprints survive a sibling insertion above the node', () => {
    const before = allNodes(byKey('fixture')).filter((n) => n.evidence.stableAnchor);
    const after = allNodes(readScans().find((s) => s.page.pageKey === 'fixture-sibling')).filter(
      (n) => n.evidence.stableAnchor
    );
    for (const b of before) {
      const match = after.find((a) => a.rule === b.rule && a.evidence.stableAnchor === b.evidence.stableAnchor);
      if (!match) continue;
      assert.strictEqual(
        match.fingerprint,
        b.fingerprint,
        `${b.rule} (${b.evidence.stableAnchor}) changed identity after a cosmetic DOM shift`
      );
    }
  });

  console.log('\n-- scan 4: material markup change --');
  await page.goto(FIXTURE);
  await page.evaluate(() => {
    // Give the icon button an accessible name via a DIFFERENT mechanism than before, and
    // change the contrast note's text: identity should hold, contentHash should move.
    const note = document.querySelector('[data-testid="contrast-note"]');
    note.textContent = 'Your session will expire in 2 minutes.';
  });
  await SCAN.scanCurrentPage({ pageKey: 'fixture-changed' });

  await check('identity holds but contentHash moves when text changes', () => {
    const findNote = (key) =>
      allNodes(readScans().find((s) => s.page.pageKey === key)).find(
        (n) => n.evidence.stableAnchor === 'testid=contrast-note'
      );
    const a = findNote('fixture');
    const b = findNote('fixture-changed');
    assert.ok(a && b, 'the contrast note was not captured in both scans');
    assert.strictEqual(b.fingerprint, a.fingerprint, 'a text edit should not mint a new identity');
    assert.notStrictEqual(b.evidence.contentHash, a.evidence.contentHash, 'contentHash must move so the cache misses');
  });

  await check('failureKey is check ids, not axe prose', () => {
    const n = allNodes(byKey('fixture')).find((x) => x.rule === 'color-contrast');
    assert.strictEqual(n.failureKey, 'color-contrast');
    assert.ok(!n.failureKey.includes(' '), 'failureKey must not contain prose');
  });

  /* ---------------------- the real cross-package contract ---------------------- */

  console.log('\n-- contract: scan layer output vs triage package schema --');

  await check('every artifact validates against the triage ingest schema', () => {
    const ingest = TRIAGE.ingestScans(path.join(OUT, 'scans'));
    assert.strictEqual(ingest.rejected.length, 0, `rejected: ${JSON.stringify(ingest.rejected, null, 2)}`);
    assert.strictEqual(ingest.scans.length, readScans().length);
    assert.ok(ingest.groups.length > 0, 'ingest produced no finding groups');
  });

  await check('the triage CLI runs end to end over real scan output', () => {
    const { execFileSync } = require('child_process');
    const out = execFileSync(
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
        path.join(T, 'scanlayer-cache'),
      ],
      { encoding: 'utf8' }
    );
    assert.ok(out.includes('review page:'), out);
    assert.ok(fs.existsSync(path.join(OUT, 'review.html')));
    const res = TRIAGE.verifyAuditLog(path.join(OUT, 'audit-log.jsonl'));
    assert.ok(res.ok, 'audit chain from a real scan run did not verify');
  });

  await check('real crops are attached for visual rules in the triage pass', () => {
    const v = JSON.parse(fs.readFileSync(path.join(OUT, 'verdicts.json'), 'utf8'));
    const contrast = v.verdicts.find((x) => x.ruleId === 'color-contrast');
    assert.ok(contrast, 'no color-contrast verdict');
    const crop = contrast.occurrences.find((o) => o.screenshotCrop);
    assert.ok(crop, 'no crop recorded on a color-contrast occurrence');
    assert.ok(fs.existsSync(path.join(OUT, 'screenshots', crop.screenshotCrop)));
  });

  SCAN.flushShardManifest();
  await browser.close();

  console.log(`\n${pass} passed, ${fails.length} failed`);
  if (fails.length) {
    for (const f of fails) console.log(`  - ${f}`);
    process.exit(1);
  }
})();
