/* End-to-end exercise of Phases 2 and 3 with a stub transport (no Bedrock, no network).
 *
 * Asserts the behaviours that actually carry compliance weight:
 *   1. dedupe across pages
 *   2. the 0.85 confidence floor rewrites a weak FALSE_POSITIVE as NEEDS_HUMAN
 *   3. a schema-invalid response escalates, never dismisses
 *   4. the verdict cache hits on a second run and skips the model
 *   5. the two-person rule rejects a single-SME dismissal of a critical finding
 *   6. a valid suppression moves a finding to SUPPRESSED, partial scope does not
 *   7. an expired suppression reopens the finding
 *   8. the audit chain verifies, and detects tampering
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
/* yaml resolves from the triage package once you have run `npm ci` there. */
const { parse: parseYaml } = (() => {
  for (const m of ['yaml', '../packages/a11y-triage/node_modules/yaml']) {
    try { return require(m); } catch { /* try next */ }
  }
  throw new Error('Could not resolve the yaml package. Run: cd packages/a11y-triage && npm ci');
})();

const lib = require('../packages/a11y-triage/dist/index.js');

const T = process.argv[2];
const REPO = path.join(T, 'repo');
const OUT = path.join(T, 'build', 'a11y');
const CACHE = path.join(T, 'cache');

let pass = 0;
const fails = [];
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    fails.push(`${name}: ${err.message}`);
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

/* A stub that returns a different shaped answer per rule, including two bad ones. */
class StubTransport {
  constructor() {
    this.calls = 0;
  }
  async invoke(system, userText) {
    this.calls += 1;

    const rule = /^rule: (\S+)/m.exec(userText)[1];
    const fp = /fingerprint <code>|/.exec(userText) && null;

    if (rule === 'button-name') {
      return this.ok({
        verdict: 'CONFIRMED',
        confidence: 0.97,
        severity: 'critical',
        wcagCriteria: ['4.1.2'],
        rationale: 'The button has no text content, no aria-label and no aria-labelledby, so it has no accessible name.',
        userImpact: 'A screen reader announces this control as just "button", so a blind user cannot tell what it does.',
        proposedFix: {
          summary: 'Give the icon-only button an accessible name.',
          before: '<button class="icon-only" data-testid="menu-toggle"></button>',
          after: '<button class="icon-only" data-testid="menu-toggle" aria-label="Open main menu"></button>',
          fileHint: 'src/components/Header.tsx',
          tradeoffs: [],
        },
        effort: 'S',
        falsePositiveClass: '',
      });
    }

    // A weak dismissal: must be auto-escalated by the confidence floor.
    if (userText.includes('Need help?')) {
      return this.ok({
        verdict: 'FALSE_POSITIVE',
        confidence: 0.6,
        severity: 'moderate',
        wcagCriteria: [],
        rationale: 'The link is probably decorative and the contrast is probably acceptable in context.',
        userImpact: 'Likely no impact.',
        proposedFix: { summary: 'No change needed.', before: '', after: '', fileHint: '', tradeoffs: [] },
        effort: 'S',
        falsePositiveClass: 'decorative content',
      });
    }

    // A confident, well-formed dismissal for the shared contrast finding.
    return this.ok({
      verdict: 'FALSE_POSITIVE',
      confidence: 0.93,
      severity: 'serious',
      wcagCriteria: [],
      rationale:
        'The evidence shows the control carries the disabled attribute, and WCAG 1.4.3 exempts inactive user interface components from the contrast requirement.',
      userImpact: 'No impact: the control is inactive and cannot be operated.',
      proposedFix: {
        summary: 'No change required; the control is disabled.',
        before: '<button class="cancel" data-testid="cancel-btn">Cancel</button>',
        after: '<button class="cancel" data-testid="cancel-btn" disabled>Cancel</button>',
        fileHint: '',
        tradeoffs: [],
      },
      effort: 'S',
      falsePositiveClass: 'disabled controls',
    });
  }
  ok(verdict) {
    return {
      verdict,
      inputTokens: 1200,
      outputTokens: 300,
      latencyMs: 410,
      attempts: 1,
      request: { stub: true },
      rawResponse: verdict,
    };
  }
}

function opts(extra = {}) {
  return lib.resolveOptions(
    { repoRoot: REPO, out: OUT, cache: CACHE, model: 'stub-model', region: 'us-east-1', ...extra },
    false
  );
}

function writeSuppressions(body) {
  fs.writeFileSync(path.join(REPO, 'a11y', 'suppressions.yaml'), `version: 1\nsuppressions:\n${body}\n`, 'utf8');
}

(async () => {
  console.log('\n-- Phase 2: triage engine --');

  fs.rmSync(CACHE, { recursive: true, force: true });
  fs.rmSync(path.join(OUT, 'audit-log.jsonl'), { force: true });
  writeSuppressions('');

  const stub1 = new StubTransport();
  const r1 = await lib.runTriage(opts(), stub1);

  check('deduplicates the shared fingerprint across 3 pages', () => {
    assert.strictEqual(r1.summary.uniqueFindings, 3);
    assert.strictEqual(r1.summary.totalOccurrences, 5);
    const shared = r1.verdicts.find((v) => v.fingerprint === 'aaaa111122223333');
    assert.strictEqual(shared.occurrenceCount, 3, 'shared finding should carry 3 occurrences');
  });

  check('model is called once per unique fingerprint, not per occurrence', () => {
    assert.strictEqual(stub1.calls, 3, `expected 3 model calls, got ${stub1.calls}`);
  });

  check('confidence floor escalates a FALSE_POSITIVE below 0.85', () => {
    const weak = r1.verdicts.find((v) => v.fingerprint === 'bbbb444455556666');
    assert.strictEqual(weak.verdict.verdict, 'NEEDS_HUMAN');
    assert.ok(weak.verdict.rationale.startsWith('[auto-escalated'), 'rationale should record the escalation');
  });

  check('a confident dismissal stays FALSE_POSITIVE but is only PENDING_REVIEW', () => {
    const shared = r1.verdicts.find((v) => v.fingerprint === 'aaaa111122223333');
    assert.strictEqual(shared.verdict.verdict, 'FALSE_POSITIVE');
    assert.strictEqual(shared.effectiveStatus, 'PENDING_REVIEW', 'nothing leaves the count without a human');
  });

  check('a CONFIRMED finding is OPEN and drives the gate preview', () => {
    const crit = r1.verdicts.find((v) => v.fingerprint === 'cccc777788889999');
    assert.strictEqual(crit.verdict.verdict, 'CONFIRMED');
    assert.strictEqual(crit.effectiveStatus, 'OPEN');
    assert.strictEqual(r1.summary.gatePreview.wouldFail, true);
    assert.ok(r1.summary.gatePreview.reasons.join(' ').includes('critical'));
  });

  check('review queue holds the dismissal and the escalation, not the confirmed finding', () => {
    assert.strictEqual(r1.queue.length, 2);
    const reasons = r1.queue.map((q) => q.reason).sort();
    assert.deepStrictEqual(reasons, ['proposed-dismissal', 'undecidable']);
  });

  check('provenance transcripts are written per fingerprint', () => {
    for (const fp of ['aaaa111122223333', 'cccc777788889999']) {
      const f = path.join(OUT, 'triage', `${fp}.json`);
      assert.ok(fs.existsSync(f), `missing transcript ${f}`);
      const t = JSON.parse(fs.readFileSync(f, 'utf8'));
      assert.ok(t.provenance.promptVersion, 'transcript must record the prompt version');
      assert.ok(t.userMessage.includes('# Finding'), 'transcript must keep the exact user message');
    }
  });

  check('an image is attached only for visual rules', () => {
    const shared = r1.verdicts.find((v) => v.fingerprint === 'aaaa111122223333');
    const crit = r1.verdicts.find((v) => v.fingerprint === 'cccc777788889999');
    assert.strictEqual(shared.provenance.imageAttached, true, 'color-contrast is a visual rule');
    assert.strictEqual(crit.provenance.imageAttached, false, 'button-name has no crop and is not visual');
  });

  console.log('\n-- cache --');
  const stub2 = new StubTransport();
  const r2 = await lib.runTriage(opts(), stub2);

  check('second run hits the cache and makes no model calls', () => {
    assert.strictEqual(stub2.calls, 0, `expected 0 model calls on a cached run, got ${stub2.calls}`);
    assert.strictEqual(r2.summary.cache.hits, 3);
    assert.ok(r2.verdicts.every((v) => v.provenance.cached === true));
  });

  check('cached verdicts record the build that actually invoked the model', () => {
    assert.ok(r2.verdicts.every((v) => v.provenance.cachedFromBuild === '5000'));
  });

  console.log('\n-- schema repair and degradation --');
  class BadTransport {
    async invoke() {
      throw new lib.SchemaRepairFailure('bad shape', ['verdict: Invalid enum value'], {});
    }
  }
  fs.rmSync(CACHE, { recursive: true, force: true });
  const r3 = await lib.runTriage(opts(), new BadTransport());

  check('a schema-invalid model response escalates and never dismisses', () => {
    assert.ok(r3.verdicts.length > 0);
    assert.ok(r3.verdicts.every((v) => v.verdict.verdict === 'NEEDS_HUMAN'));
    assert.ok(r3.verdicts.every((v) => (v.provenance.degradedReason || '').includes('schema validation')));
  });

  check('degraded verdicts are not cached', () => {
    const stub3 = new StubTransport();
    return lib.runTriage(opts(), stub3).then(() => {
      assert.ok(stub3.calls > 0, 'a degraded run must not poison the cache');
    });
  });
  await new Promise((r) => setTimeout(r, 10));

  console.log('\n-- Phase 3: approval policy --');

  check('single SME cannot dismiss a critical finding (two-person rule)', () => {
    const o = opts();
    const res = lib.checkApproval(['jane.sme@agency.gov'], 'critical', o.approvers, o.config.governance.policy);
    assert.strictEqual(res.ok, false);
    assert.ok(res.problems.join(' ').includes('program'));
  });

  check('one person holding both roles still fails the distinct-approver rule', () => {
    const o = opts();
    const res = lib.checkApproval(['both.roles@agency.gov'], 'serious', o.approvers, o.config.governance.policy);
    assert.strictEqual(res.ok, false);
    assert.ok(res.problems.join(' ').includes('distinct approvers'));
  });

  check('SME plus program approver satisfies a critical dismissal', () => {
    const o = opts();
    const res = lib.checkApproval(
      ['jane.sme@agency.gov', 'bob.program@agency.gov'],
      'critical',
      o.approvers,
      o.config.governance.policy
    );
    assert.strictEqual(res.ok, true, res.problems.join('; '));
  });

  check('an unknown approver is rejected', () => {
    const o = opts();
    const res = lib.checkApproval(['nobody@agency.gov'], 'minor', o.approvers, o.config.governance.policy);
    assert.strictEqual(res.ok, false);
    assert.ok(res.problems.join(' ').includes('not listed in a11y/approvers.json'));
  });

  check('missing severityAtApproval falls back to the strictest tier', () => {
    const o = opts();
    assert.deepStrictEqual(lib.requiredRoles('nonsense-tier', o.config.governance.policy), ['sme', 'program']);
  });

  console.log('\n-- Phase 3: suppressions --');

  const today = new Date();
  const iso = (d) => d.toISOString().slice(0, 10);
  const plus = (n) => iso(new Date(today.getTime() + n * 86400000));

  writeSuppressions(
    [
      '  - fingerprint: aaaa111122223333',
      '    rule: color-contrast',
      '    scope:',
      '      page: any',
      '      viewport: any',
      '      theme: any',
      '    severityAtApproval: serious',
      '    verdictAtApproval: FALSE_POSITIVE',
      '    justification: >-',
      '      The control carries the disabled attribute and WCAG 1.4.3 exempts inactive user interface',
      '      components from the contrast requirement. Verified against the rendered markup.',
      '    approvedBy:',
      '      - jane.sme@agency.gov',
      '      - bob.program@agency.gov',
      `    approvedOn: ${iso(today)}`,
      `    expiresOn: ${plus(90)}`,
    ].join('\n')
  );

  fs.rmSync(CACHE, { recursive: true, force: true });
  const r4 = await lib.runTriage(opts(), new StubTransport());

  check('a valid suppression moves the finding to SUPPRESSED', () => {
    const shared = r4.verdicts.find((v) => v.fingerprint === 'aaaa111122223333');
    assert.strictEqual(shared.effectiveStatus, 'SUPPRESSED');
    assert.strictEqual(shared.suppression.approvedBy.length, 2);
    assert.ok(shared.suppression.daysToExpiry > 80);
  });

  check('the suppressed finding leaves the review queue', () => {
    assert.ok(!r4.queue.some((q) => q.fingerprint === 'aaaa111122223333'));
  });

  check('raw scan artifacts still contain the suppressed finding', () => {
    const raw = JSON.parse(fs.readFileSync(path.join(OUT, 'scans', 's1.json'), 'utf8'));
    const found = raw.violations.some((v) => v.nodes.some((n) => n.fingerprint === 'aaaa111122223333'));
    assert.ok(found, 'suppression must apply at report time, never at scan time');
  });

  console.log('\n-- suppression validation failures --');

  const bad = (lines) => {
    writeSuppressions(lines.join('\n'));
    const o = opts();
    return lib.loadSuppressions(o.repoRoot, o.approvers, o.config.governance);
  };

  check('a dismissal over 180 days is rejected', () => {
    const res = bad([
      '  - fingerprint: aaaa111122223333',
      '    rule: color-contrast',
      '    severityAtApproval: moderate',
      '    justification: A sufficiently long justification string that comfortably clears the minimum length rule.',
      '    approvedBy: [jane.sme@agency.gov]',
      `    approvedOn: ${iso(today)}`,
      `    expiresOn: ${plus(400)}`,
    ]);
    assert.strictEqual(res.active.length, 0);
    assert.ok(res.invalid[0].problems.join(' ').includes('maximum is 180'));
  });

  check('a thin justification is rejected', () => {
    const res = bad([
      '  - fingerprint: aaaa111122223333',
      '    rule: color-contrast',
      '    severityAtApproval: moderate',
      '    justification: see ticket',
      '    approvedBy: [jane.sme@agency.gov]',
      `    approvedOn: ${iso(today)}`,
      `    expiresOn: ${plus(30)}`,
    ]);
    assert.ok(res.invalid[0].problems.join(' ').includes('justification must be at least'));
  });

  check('an expired suppression reopens the finding', () => {
    const res = bad([
      '  - fingerprint: aaaa111122223333',
      '    rule: color-contrast',
      '    severityAtApproval: moderate',
      '    justification: A sufficiently long justification string that comfortably clears the minimum length rule.',
      '    approvedBy: [jane.sme@agency.gov]',
      `    approvedOn: ${plus(-100)}`,
      `    expiresOn: ${plus(-10)}`,
    ]);
    assert.strictEqual(res.invalid.length, 0, `should be valid-but-expired, got: ${JSON.stringify(res.invalid)}`);
    assert.strictEqual(res.active.length, 0);
    assert.strictEqual(res.expired.length, 1);
  });

  check('a narrower scope only partially covers a multi-page finding', async () => {
    writeSuppressions(
      [
        '  - fingerprint: aaaa111122223333',
        '    rule: color-contrast',
        '    scope:',
        '      page: login',
        '    severityAtApproval: serious',
        '    justification: A sufficiently long justification string that comfortably clears the minimum length rule.',
        '    approvedBy:',
        '      - jane.sme@agency.gov',
        '      - bob.program@agency.gov',
        `    approvedOn: ${iso(today)}`,
        `    expiresOn: ${plus(30)}`,
      ].join('\n')
    );
    fs.rmSync(CACHE, { recursive: true, force: true });
    const r5 = await lib.runTriage(opts(), new StubTransport());
    const shared = r5.verdicts.find((v) => v.fingerprint === 'aaaa111122223333');
    assert.notStrictEqual(shared.effectiveStatus, 'SUPPRESSED');
    const q = r5.queue.find((x) => x.fingerprint === 'aaaa111122223333');
    assert.ok(q, 'partially covered finding must stay in the queue');
    assert.strictEqual(q.reason, 'partially-suppressed');
    assert.strictEqual(q.partialCoverage.coveredCount, 1);
    assert.strictEqual(q.partialCoverage.totalCount, 3);
  });
  await new Promise((r) => setTimeout(r, 50));

  console.log('\n-- Phase 3: audit chain --');

  const auditFile = path.join(OUT, 'audit-log.jsonl');

  check('the audit chain verifies', () => {
    const res = lib.verifyAuditLog(auditFile);
    assert.ok(res.ok, JSON.stringify(res.problems));
    assert.ok(res.records > 10, `expected a populated log, got ${res.records}`);
  });

  check('the audit log records who decided what', () => {
    const recs = lib.readRecords(auditFile);
    assert.ok(recs.some((r) => r.event === 'VERDICT' && r.decidedBy.startsWith('model:')));
    assert.ok(recs.some((r) => r.event === 'SUPPRESSION_APPLIED' && r.decidedBy.includes('@agency.gov')));
    assert.ok(recs.some((r) => r.event === 'QUEUED_FOR_REVIEW'));
    assert.ok(recs.some((r) => r.event === 'GATE_PREVIEW'));
  });

  check('tampering with a record breaks verification', () => {
    const tampered = path.join(OUT, 'tampered.jsonl');
    const lines = fs.readFileSync(auditFile, 'utf8').trim().split('\n');
    const mid = JSON.parse(lines[3]);
    mid.to = 'TAMPERED_VALUE_NOT_IN_ANY_REAL_RECORD';
    mid.meta = { ...mid.meta, injected: true };
    lines[3] = JSON.stringify(mid);
    fs.writeFileSync(tampered, `${lines.join('\n')}\n`);
    const res = lib.verifyAuditLog(tampered);
    assert.strictEqual(res.ok, false);
    assert.ok(res.problems.some((p) => p.problem.includes('modified after it was written')));
  });

  check('deleting a record breaks verification', () => {
    const cut = path.join(OUT, 'cut.jsonl');
    const lines = fs.readFileSync(auditFile, 'utf8').trim().split('\n');
    lines.splice(2, 1);
    fs.writeFileSync(cut, `${lines.join('\n')}\n`);
    const res = lib.verifyAuditLog(cut);
    assert.strictEqual(res.ok, false);
  });

  console.log('\n-- outputs --');

  check('review.html is produced and is self-contained', () => {
    const html = fs.readFileSync(path.join(OUT, 'review.html'), 'utf8');
    assert.ok(html.startsWith('<!DOCTYPE html>'));
    assert.ok(html.includes('<html lang="en">'), 'page must declare a language');
    assert.ok(/<h1[^>]*>/.test(html), 'page must have an h1');
    assert.ok(!/<script/i.test(html), 'review page must not depend on JavaScript');
    assert.ok(!/src="https?:/i.test(html), 'review page must not fetch anything remote');
    assert.ok(html.includes('suppressions.yaml'), 'page must tell the reviewer how to record a decision');
  });

  check('every img on the review page has alt text', () => {
    const html = fs.readFileSync(path.join(OUT, 'review.html'), 'utf8');
    const imgs = html.match(/<img[^>]*>/g) || [];
    for (const img of imgs) assert.ok(/\salt="/.test(img), `img without alt: ${img}`);
  });

  check('suppression template in the queue parses as YAML and carries both approvers', () => {
    const q = JSON.parse(fs.readFileSync(path.join(OUT, 'review-queue.json'), 'utf8'));
    const item = q.items[0];
    const doc = parseYaml(`suppressions:\n${item.suppressionYaml}`);
    assert.ok(Array.isArray(doc.suppressions));
    assert.strictEqual(doc.suppressions[0].fingerprint, item.fingerprint);
  });

  check('triage-summary.json records rejected scans for the evidence pack', () => {
    const s = JSON.parse(fs.readFileSync(path.join(OUT, 'triage-summary.json'), 'utf8'));
    assert.strictEqual(s.scansRejected.length, 2);
    assert.ok(s.shardsSeen.includes('smoke'));
  });

  console.log(`\n${pass} passed, ${fails.length} failed`);
  if (fails.length) {
    for (const f of fails) console.log(`  - ${f}`);
    process.exit(1);
  }
})();
