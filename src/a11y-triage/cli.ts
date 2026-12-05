#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { verifyAuditLog } from './auditLog';
import { resolveOptions, type CliFlags } from './config';
import { runTriage } from './engine';
import { runEval, seedGolden } from './eval';
import { ingestAxeDirectory } from './fromAxe';
import { computeScanReport, renderScanReport } from './scanReport';
import { ingestScans } from './ingest';
import { loadSuppressions } from './suppressions';
import { log, setQuiet, writeJson } from './util';

/**
 * a11y-triage CLI.
 *
 * Exit codes:
 *   0  success
 *   1  a command-level failure (bad config, unreachable Bedrock, invalid suppressions,
 *      broken audit chain, failed evaluation)
 *   2  the gate preview would fail AND --fail-on-gate was passed
 *
 * `run` exits 0 on findings by default. The build gate belongs to Phase 5; until then this
 * stage reports and never blocks, which is what lets the programme go live without
 * breaking every team's pipeline on day one.
 */

const USAGE = `
a11y-triage <command> [options]

Commands
  run                   Triage all scans in --scans, apply suppressions, write the pack outputs
  scan-report           Render every raw violation to scan-report.html BEFORE triage, so the
                        triage result can be compared against its input. No model calls.
  ingest-axe            Convert raw axe-core JSON into scan.v1 artifacts (use this when you
                        already have your own axe integration and want only the triage half)
  preflight             Prove Bedrock reachability, auth and model access before a real run
  validate-scans        Schema-validate scan artifacts and report what would be rejected
  validate-ruleset      Enforce the "no rule disabled without reason + approver" contract
  validate-suppressions Validate a11y/suppressions.yaml against the approval policy
  verify-audit          Recompute the audit log hash chain
  review                Re-render review.html from an existing verdicts.json, no model calls
  eval                  Run the golden-set evaluation harness
  eval-seed             Extract golden-set stubs from a scan folder for SME labelling

Options
  --out <dir>           The a11y folder in the parent build directory (or A11Y_OUT_DIR)
  --scans <dir>         Scan artifacts (default <out>/scans)
  --axe <path>          ingest-axe only: a raw axe JSON file, or a directory of them
  --shard <id>          ingest-axe only: shard id stamped into adapted artifacts
  --repo-root <dir>     Repo root holding a11y/ (default: discovered upward from cwd)
  --cache <dir>         Verdict cache on EFS (or A11Y_CACHE_DIR)
  --model <id|arn>      Bedrock model id or inference profile ARN (or A11Y_BEDROCK_MODEL_ID)
  --region <region>     AWS region (or AWS_REGION)
  --endpoint <url>      bedrock-runtime VPC endpoint (or A11Y_BEDROCK_ENDPOINT)
  --concurrency <n>     Parallel model calls (default from a11y/config.json)
  --expected-shards <n> Warn if fewer child shards reported than this
  --threshold <0..1>    eval only: false-dismissal hard stop (default 0.01)
  --limit <n>           eval-seed only: how many stubs to write (default 200)
  --dry-run             No model calls; every finding becomes NEEDS_HUMAN
  --fail-on-gate        Exit 2 when the gate preview would fail
  --quiet
`;

function parseArgs(argv: string[]): { command: string; flags: CliFlags & Record<string, string | boolean> } {
  const command = argv[0] ?? '';
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2).replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { command, flags: flags as CliFlags & Record<string, string | boolean> };
}

/**
 * Reports whether the host the SDK will dial resolves inside the VPC.
 *
 * The usual confusion with a bedrock-runtime interface endpoint is that when "Private DNS
 * names enabled" is on - the console default - the public hostname resolves to the
 * endpoint's private addresses, so nothing needs configuring and setting an explicit
 * endpoint is a no-op. When it is off, the public hostname resolves publicly and the
 * endpoint-specific vpce DNS name must be set. A resolver lookup distinguishes the two in
 * one line, from the machine that actually matters.
 */
async function reportDnsPosture(endpoint: string | null, region: string): Promise<void> {
  const host = endpoint
    ? (() => {
        try {
          return new URL(endpoint).hostname;
        } catch {
          return endpoint;
        }
      })()
    : `bedrock-runtime.${region}.amazonaws.com`;

  // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
  const dns = require('dns') as typeof import('dns');
  let addresses: string[];
  try {
    addresses = await new Promise<string[]>((resolve, reject) => {
      dns.resolve4(host, (err, addrs) => (err ? reject(err) : resolve(addrs)));
    });
  } catch (err) {
    log.info(`  dns:      ${host} -> NOT RESOLVABLE (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
    log.warn('This host does not resolve from here. If you expect a VPC interface endpoint, check that it');
    log.warn('exists in this VPC and that the subnet uses the VPC resolver.');
    return;
  }

  const isPrivate = (ip: string): boolean =>
    /^10\./.test(ip) ||
    /^192\.168\./.test(ip) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);

  const priv = addresses.filter(isPrivate);
  log.info(`  dns:      ${host} -> ${addresses.slice(0, 3).join(', ')}${addresses.length > 3 ? ' …' : ''}`);

  if (priv.length === addresses.length) {
    log.info(`  routing:  private addresses only - traffic stays inside the VPC${endpoint ? '' : ' via private DNS on your interface endpoint'}`);
  } else if (priv.length > 0) {
    log.warn(`routing: mixed private and public addresses for ${host}; verify which the agents actually use`);
  } else {
    log.info('  routing:  PUBLIC addresses - this call will egress to the internet');
    if (!endpoint) {
      log.warn('No VPC interface endpoint is in play. That is fine if your agents have NAT egress. If they');
      log.warn('do not, this will fail as a connection timeout: create a com.amazonaws.' + region + '.bedrock-runtime');
      log.warn('interface endpoint, or set A11Y_BEDROCK_ENDPOINT to its vpce DNS name.');
    }
  }
}

/**
 * Probes the two model capabilities this pipeline actually depends on.
 *
 * Models differ here and the docs do not always say. Finding out in preflight costs two
 * tiny calls; finding out mid-run costs a whole regression's worth of degraded verdicts.
 */
async function probeCapabilities(client: BedrockRuntimeClient, modelId: string): Promise<void> {
  log.step('Capability probe');

  const toolSpec = {
    name: 'probe',
    description: 'Probe tool.',
    inputSchema: { json: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } as unknown as never },
  };

  // 1. Forced toolChoice - how structured output is guaranteed.
  let forcedOk = false;
  try {
    const res = await client.send(
      new ConverseCommand({
        modelId,
        messages: [{ role: 'user', content: [{ text: 'Call the probe tool with ok=true.' }] }],
        inferenceConfig: { maxTokens: 64, temperature: 0 },
        toolConfig: { tools: [{ toolSpec }], toolChoice: { tool: { name: 'probe' } } },
      })
    );
    forcedOk = Boolean(res.output?.message?.content?.some((c) => 'toolUse' in c && c.toolUse));
    log.info(`  forced toolChoice:  ${forcedOk ? 'supported' : 'accepted but no tool call came back'}`);
  } catch (err) {
    log.info(`  forced toolChoice:  REJECTED (${(err as { name?: string }).name ?? 'error'})`);
    log.warn('Set triage.supportsForcedToolChoice=false in a11y/config.json. The transport will relax to');
    log.warn('toolChoice:{any:{}} on its own, but declaring it saves a wasted round trip per finding.');
  }

  // 2. Image input - needed to judge contrast and target-size by appearance.
  // Smallest valid 1x1 PNG.
  const onePx = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'base64'
  );
  try {
    await client.send(
      new ConverseCommand({
        modelId,
        messages: [
          { role: 'user', content: [{ text: 'Reply with: ok' }, { image: { format: 'png', source: { bytes: new Uint8Array(onePx) } } }] },
        ],
        inferenceConfig: { maxTokens: 16, temperature: 0 },
      })
    );
    log.info('  image input:        supported');
  } catch (err) {
    const name = (err as { name?: string }).name ?? 'error';
    log.info(`  image input:        REJECTED (${name}) - this is a TEXT-ONLY model`);
    log.warn('Set triage.supportsImages=false in a11y/config.json. Visual rules (colour-contrast,');
    log.warn('target-size) will then be escalated rather than judged by appearance, which is correct:');
    log.warn('the rubric forbids dismissing a visual finding the model could not see.');
  }
}

async function cmdPreflight(flags: CliFlags): Promise<number> {
  const opts = resolveOptions(flags, true);
  log.step('Bedrock preflight');
  log.info(`  region:   ${opts.region}`);
  log.info(`  endpoint: ${opts.endpoint ?? '(SDK default: bedrock-runtime.' + opts.region + '.amazonaws.com)'}`);
  log.info(`  model:    ${opts.modelId}`);
  log.info(
    `  guardrail: ${
      opts.guardrail
        ? `${opts.guardrail.id} v${opts.guardrail.version}`
        : 'disabled (triage.guardrail.enabled is false - no guardrail id or version is needed)'
    }`
  );
  log.info(
    `  model caps: forcedToolChoice=${opts.config.triage.supportsForcedToolChoice !== false} ` +
      `images=${opts.config.triage.supportsImages !== false}`
  );
  log.info(`  caller:   ${process.env.AWS_ACCESS_KEY_ID ? 'STATIC KEYS PRESENT IN ENV' : 'instance profile / role chain'}`);

  if (process.env.AWS_ACCESS_KEY_ID) {
    log.warn('AWS_ACCESS_KEY_ID is set in this environment. Phase 5 forbids static keys on this path;');
    log.warn('confirm this is a developer machine and not a Jenkins agent.');
  }

  // Resolve the host the SDK will actually dial and say whether it lands inside the VPC.
  // This answers the question people otherwise go hunting through the console for: is my
  // interface endpoint being used, or am I about to egress to the internet?
  await reportDnsPosture(opts.endpoint, opts.region);

  const client = new BedrockRuntimeClient({
    region: opts.region,
    ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
    maxAttempts: 2,
  });

  try {
    const started = Date.now();
    const res = await client.send(
      new ConverseCommand({
        modelId: opts.modelId,
        messages: [{ role: 'user', content: [{ text: 'Reply with the single word: ready' }] }],
        inferenceConfig: { maxTokens: 16, temperature: 0 },
      })
    );
    const text = res.output?.message?.content?.find((c) => 'text' in c)?.text ?? '';
    log.info(`  OK in ${Date.now() - started}ms. Model replied: ${JSON.stringify(text.trim())}`);
    log.info(`  tokens: in=${res.usage?.inputTokens ?? 0} out=${res.usage?.outputTokens ?? 0}`);

    await probeCapabilities(client, opts.modelId);
    return 0;
  } catch (err) {
    const name = (err as { name?: string }).name ?? 'Error';
    log.error(`Preflight failed (${name}): ${(err as Error).message}`);
    log.error('');
    log.error('Checklist:');
    log.error('  1. Is the bedrock-runtime VPC interface endpoint reachable from this subnet?');
    log.error('  2. Does the agent role allow bedrock:InvokeModel and bedrock:Converse on this model ARN?');
    log.error('  3. Is model access enabled for this model in this region?');
    log.error('  4. If --model is an inference profile ARN, does its region match --region?');
    return 1;
  }
}

async function cmdRun(flags: CliFlags & Record<string, string | boolean>): Promise<number> {
  const opts = resolveOptions(flags, !flags.dryRun);
  fs.mkdirSync(opts.outDir, { recursive: true });

  const result = await runTriage(opts);
  const s = result.summary;

  log.step('Summary');
  log.info(`  scans ingested:    ${s.scansIngested}${s.scansRejected.length ? ` (${s.scansRejected.length} rejected)` : ''}`);
  log.info(`  unique findings:   ${s.uniqueFindings} across ${s.totalOccurrences} occurrence(s)`);
  log.info(`  verdicts:          ${Object.entries(s.byVerdict).map(([k, v]) => `${k}=${v}`).join(' ') || 'none'}`);
  log.info(`  open by severity:  ${Object.entries(s.bySeverityOpen).map(([k, v]) => `${k}=${v}`).join(' ') || 'none'}`);
  log.info(`  review queue:      ${s.reviewQueueSize}`);
  log.info(`  suppressions:      ${s.suppressions.active} active, ${s.suppressions.expired} expired, ${s.suppressions.invalid} invalid`);
  log.info(`  cache:             ${s.cache.hits} hit / ${s.cache.misses} miss`);
  log.info(`  gate preview:      ${s.gatePreview.wouldFail ? `WOULD FAIL - ${s.gatePreview.reasons.join('; ')}` : 'would pass'}`);
  log.info('');
  log.info(`  review page:  ${result.outputs.review}`);
  log.info(`  verdicts:     ${result.outputs.verdicts}`);
  log.info(`  summary:      ${result.outputs.summary}`);
  log.info(`  audit log:    ${result.outputs.audit}`);

  if (s.suppressions.invalid > 0) {
    log.error('');
    log.error(`${s.suppressions.invalid} suppression(s) were rejected and had NO effect. Fix a11y/suppressions.yaml.`);
    return 1;
  }

  if (flags.failOnGate && s.gatePreview.wouldFail) return 2;
  return 0;
}

/**
 * ingest-axe: the entry point for a team that already has its own axe-core integration.
 *
 * No scan layer, no hooks, no pageRef wiring. Point this at whatever axe JSON your suite
 * already writes and it produces the scan.v1 artifacts the triage stage consumes.
 */
function cmdIngestAxe(flags: CliFlags & Record<string, string | boolean>): number {
  const opts = resolveOptions(flags, false);
  const input = typeof flags.axe === 'string' ? flags.axe : '';
  if (!input) {
    log.error('ingest-axe needs --axe <file-or-directory> pointing at your raw axe JSON.');
    return 1;
  }

  const summary = ingestAxeDirectory(input, {
    outDir: opts.outDir,
    repoRoot: opts.repoRoot,
    buildNumber: process.env.A11Y_BUILD_NUMBER ?? process.env.BUILD_NUMBER ?? 'local',
    gitSha: process.env.GIT_COMMIT ?? 'unknown',
    gitBranch: process.env.GIT_BRANCH ?? process.env.BRANCH_NAME ?? 'unknown',
    environment: process.env.TEST_ENV ?? process.env.ENVIRONMENT ?? 'unknown',
    regressionType: process.env.REGRESSION_TYPE ?? 'unknown',
    jobName: process.env.JOB_NAME ?? 'local',
    defaultShardId: typeof flags.shard === 'string' ? flags.shard : process.env.A11Y_SHARD_ID ?? 'adapted',
    maxHtmlBytes: 4096,
  });

  log.step('Adapted raw axe output to scan.v1');
  log.info(`  files read:        ${summary.filesRead}`);
  log.info(`  artifacts written: ${summary.artifactsWritten.length} -> ${path.join(opts.outDir, 'scans')}`);
  log.info(`  violation nodes:   ${summary.totalNodes}`);
  log.info(
    `  stable anchors:    ${summary.anchoredNodes} of ${summary.totalNodes} ` +
      `(${summary.totalNodes ? Math.round((summary.anchoredNodes / summary.totalNodes) * 100) : 0}%)`
  );

  for (const s of summary.filesSkipped) log.warn(`  skipped ${s.file}: ${s.reason}`);

  if (!summary.redactionConfigured) {
    log.warn('  redaction was DISABLED for this ingest - a11y/pii-fields.json was not found');
  }
  if (summary.unanchoredNodes > 0) {
    log.info('');
    log.info(
      `  ${summary.unanchoredNodes} node(s) had no stable anchor, so their identity falls back to the`
    );
    log.info('  raw CSS selector and will change if the DOM shifts around them. Adding data-testid to');
    log.info('  those components, or capturing evidence from the live page, fixes it permanently.');
  }
  if (!summary.artifactsWritten.length) {
    log.error('Nothing was adapted. Check --axe points at axe JSON containing a "violations" array.');
    return 1;
  }

  log.info('');
  log.info(`  next: node dist/a11y-triage/cli.js run --out ${opts.outDir}`);
  return 0;
}

/**
 * scan-report: the pre-triage snapshot.
 *
 * Built on ingestScans - the same function the engine calls - so the page shows exactly the
 * findings, groupings and occurrence counts triage will act on. A difference between this
 * page and review.html is therefore always a triage decision, never a difference in how the
 * two pages happened to read the artifacts.
 */
function cmdScanReport(flags: CliFlags): number {
  const opts = resolveOptions(flags, false);
  const ingest = ingestScans(opts.scansDir);

  if (!ingest.scans.length) {
    log.error(`No scan artifacts found in ${opts.scansDir}`);
    for (const r of ingest.rejected) log.error(`  rejected ${r.file}: ${r.reason}`);
    return 1;
  }

  const stats = computeScanReport(ingest, opts);
  const html = renderScanReport(stats, ingest, opts);

  fs.mkdirSync(opts.outDir, { recursive: true });
  const htmlFile = path.join(opts.outDir, 'scan-report.html');
  const jsonFile = path.join(opts.outDir, 'scan-report.json');
  fs.writeFileSync(htmlFile, html, 'utf8');
  writeJson(jsonFile, stats);

  log.step('Scan report (before triage)');
  log.info(`  scans ingested:    ${stats.scansIngested}${stats.scansRejected.length ? ` (${stats.scansRejected.length} rejected)` : ''}`);
  log.info(`  unique findings:   ${stats.uniqueFindings} across ${stats.totalOccurrences} occurrence(s)`);
  log.info(`  by axe impact:     ${Object.entries(stats.byImpact).map(([k, v]) => `${k}=${v}`).join(' ') || 'none'}`);
  log.info(`  rules involved:    ${stats.byRule.length}`);
  log.info(`  WCAG criteria:     ${stats.byCriterion.map((c) => c.criterion).join(', ') || 'none mapped'}`);

  const q = stats.quality;
  if (q.partialEvidence || q.noStableAnchor || q.visualRulesWithoutImage || q.notScannable || q.screenshotBudgetSkipped) {
    log.info('');
    log.info('  scan quality:');
    if (q.partialEvidence) log.info(`    ${q.partialEvidence} finding(s) with partial evidence -> triage will escalate these`);
    if (q.noStableAnchor) log.info(`    ${q.noStableAnchor} finding(s) with no stable anchor -> identity will churn on DOM shifts`);
    if (q.visualRulesWithoutImage) log.info(`    ${q.visualRulesWithoutImage} visual-rule finding(s) with no image -> expect NEEDS_HUMAN`);
    if (q.screenshotBudgetSkipped) log.info(`    ${q.screenshotBudgetSkipped} node(s) dropped by the screenshot budget`);
    if (q.notScannable) log.info(`    ${q.notScannable} frame(s) could not be scanned`);
  }

  log.info('');
  log.info(`  report: ${htmlFile}`);
  log.info(`  json:   ${jsonFile}`);
  if (!stats.triageHasRun) {
    log.info('');
    log.info(`  next: node dist/a11y-triage/cli.js run --out ${opts.outDir}`);
    log.info('        then compare scan-report.html against review.html');
  }
  return 0;
}

function cmdValidateScans(flags: CliFlags): number {  const opts = resolveOptions(flags, false);
  const ingest = ingestScans(opts.scansDir);
  log.info(`${ingest.scans.length} valid, ${ingest.rejected.length} rejected in ${opts.scansDir}`);
  for (const r of ingest.rejected) log.error(`  ${r.file}: ${r.reason}`);
  for (const ns of ingest.notScannable) log.warn(`  not scannable in ${ns.scanId}: ${ns.kind} - ${ns.reason}`);
  return ingest.rejected.length ? 1 : 0;
}

function cmdValidateRuleset(flags: CliFlags): number {
  const opts = resolveOptions(flags, false);
  const problems: string[] = [];
  for (const d of opts.ruleset.disabledRules ?? []) {
    if (!d.rule) problems.push('a disabledRules entry has no rule id');
    if (!d.reason || d.reason.trim().length < 10) problems.push(`${d.rule}: reason must be at least 10 characters`);
    if (!d.approvedBy) problems.push(`${d.rule}: approvedBy is required`);
  }
  if (!opts.ruleset.tags?.length) problems.push('tags must be a non-empty array');

  if (problems.length) {
    for (const p of problems) log.error(`  ${p}`);
    return 1;
  }
  log.info(
    `ruleset ${opts.ruleset.profileVersion} OK: ${opts.ruleset.tags.join(', ')}; ` +
      `${(opts.ruleset.disabledRules ?? []).length} rule(s) disabled with justification`
  );
  return 0;
}

function cmdValidateSuppressions(flags: CliFlags): number {
  const opts = resolveOptions(flags, false);
  const sup = loadSuppressions(opts.repoRoot, opts.approvers, opts.config.governance);
  if (!sup.exists) {
    log.info(`No suppressions file at ${sup.file}; nothing to validate.`);
    return 0;
  }
  log.info(`${sup.active.length} active, ${sup.expired.length} expired, ${sup.invalid.length} invalid`);
  for (const e of sup.expired) {
    log.warn(`  EXPIRED ${e.fingerprint} (${e.rule}) lapsed ${e.expiresOn}; the finding is open again`);
  }
  for (const bad of sup.invalid) {
    const fp = (bad.record as { fingerprint?: string } | null)?.fingerprint ?? '(no fingerprint)';
    log.error(`  INVALID ${fp}`);
    for (const p of bad.problems) log.error(`    - ${p}`);
  }
  return sup.invalid.length ? 1 : 0;
}

function cmdVerifyAudit(flags: CliFlags): number {
  const opts = resolveOptions(flags, false);
  const file = path.join(opts.outDir, 'audit-log.jsonl');
  if (!fs.existsSync(file)) {
    log.error(`No audit log at ${file}`);
    return 1;
  }
  const res = verifyAuditLog(file);
  if (res.ok) {
    log.info(`Audit chain verified: ${res.records} record(s), no breaks.`);
    return 0;
  }
  log.error(`Audit chain FAILED verification across ${res.records} record(s):`);
  for (const p of res.problems) log.error(`  seq ${p.seq}: ${p.problem}`);
  return 1;
}

function cmdReview(flags: CliFlags): number {
  const opts = resolveOptions(flags, false);
  const summaryFile = path.join(opts.outDir, 'triage-summary.json');
  const queueFile = path.join(opts.outDir, 'review-queue.json');
  if (!fs.existsSync(summaryFile) || !fs.existsSync(queueFile)) {
    log.error(`Need both ${summaryFile} and ${queueFile}. Run "a11y-triage run" first.`);
    return 1;
  }
  // Lazy import to keep the render path free of engine dependencies.
  // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
  const { renderReviewPage } = require('./reviewPage');
  const summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
  const queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
  const out = path.join(opts.outDir, 'review.html');
  fs.writeFileSync(out, renderReviewPage(summary, queue.items ?? []), 'utf8');
  log.info(`Re-rendered ${out}`);
  return 0;
}

async function cmdEval(flags: CliFlags & Record<string, string | boolean>): Promise<number> {
  const opts = resolveOptions(flags, !flags.dryRun);
  const threshold = flags.threshold ? parseFloat(String(flags.threshold)) : 0.01;
  const report = await runEval(opts, threshold);

  const out = path.join(opts.outDir, 'eval-report.json');
  writeJson(out, report);

  log.step(`Golden-set evaluation (${report.entries} labelled entries)`);
  log.info(`  prompt ${report.promptVersion} (${report.promptHash})  model ${report.modelId}`);
  log.info(`  expected: ${report.counts.expectedConfirmed} confirmed, ${report.counts.expectedFalsePositive} false positive`);
  log.info(`  model:    ${report.counts.gotConfirmed} confirmed, ${report.counts.gotFalsePositive} false positive, ${report.counts.gotNeedsHuman} needs-human`);
  log.info(`  FALSE-DISMISSAL RATE: ${(report.falseDismissalRate * 100).toFixed(2)}% (hard stop ${(threshold * 100).toFixed(2)}%)`);
  log.info(`  dismissal precision:  ${(report.dismissalPrecision * 100).toFixed(1)}%`);
  log.info(`  dismissal recall:     ${(report.dismissalRecall * 100).toFixed(1)}%`);
  log.info(`  escalation rate:      ${(report.escalationRate * 100).toFixed(1)}%`);
  log.info(`  report: ${out}`);

  if (report.falseDismissals.length) {
    log.error('');
    log.error('False dismissals - the model called these real findings false positives:');
    for (const fd of report.falseDismissals) {
      log.error(`  ${fd.id} (${fd.rule}) at confidence ${fd.confidence.toFixed(2)}`);
    }
  }
  for (const r of report.reasons) log.error(`  ${r}`);

  return report.verdict === 'PASS' ? 0 : 1;
}

function cmdEvalSeed(flags: CliFlags & Record<string, string | boolean>): number {
  const opts = resolveOptions(flags, false);
  const limit = flags.limit ? parseInt(String(flags.limit), 10) : 200;
  const res = seedGolden(opts, limit);
  log.info(`Wrote ${res.written} golden-set stub(s) to ${res.dir}`);
  log.info('Each starts as expected: "TODO" and is ignored by the harness until an SME labels it.');
  return 0;
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (flags.quiet) setQuiet(true);

  if (!command || command === 'help' || flags.help) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(command ? 0 : 1);
  }

  let code = 0;
  try {
    switch (command) {
      case 'run':
        code = await cmdRun(flags);
        break;
      case 'preflight':
        code = await cmdPreflight(flags);
        break;
      case 'scan-report':
        code = cmdScanReport(flags);
        break;
      case 'ingest-axe':
        code = cmdIngestAxe(flags);
        break;
      case 'validate-scans':
        code = cmdValidateScans(flags);
        break;
      case 'validate-ruleset':
        code = cmdValidateRuleset(flags);
        break;
      case 'validate-suppressions':
        code = cmdValidateSuppressions(flags);
        break;
      case 'verify-audit':
        code = cmdVerifyAudit(flags);
        break;
      case 'review':
        code = cmdReview(flags);
        break;
      case 'eval':
        code = await cmdEval(flags);
        break;
      case 'eval-seed':
        code = cmdEvalSeed(flags);
        break;
      default:
        log.error(`Unknown command "${command}"`);
        process.stdout.write(`${USAGE}\n`);
        code = 1;
    }
  } catch (err) {
    log.error((err as Error).message);
    if (process.env.A11Y_DEBUG) log.error((err as Error).stack ?? '');
    code = 1;
  }
  process.exit(code);
}

void main();
