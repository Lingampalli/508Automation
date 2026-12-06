import * as fs from 'fs';
import * as path from 'path';
import { AuditLog } from './auditLog.js';
import { BedrockTransport, DryRunTransport, FatalBedrockError, MAX_IMAGE_BYTES, SchemaRepairFailure, type Transport } from './bedrock.js';
import { Budget } from './budget.js';
import { VerdictCache, type CacheKeyInput } from './cache.js';
import type { ResolvedOptions } from './config.js';
import { ingestScans, type FindingGroup } from './ingest.js';
import { buildQueue, type QueueItem } from './queue.js';
import { readPageCoverage } from './coverage.js';
import { buildUserMessage, loadSystemPrompt } from './prompt.js';
import { renderReviewPage } from './reviewPage.js';
import type { EffectiveStatus, ModelVerdict, Provenance, StoredVerdict, TriageSummary } from './schema.js';
import { enforceVerdictInvariants } from './schema.js';
import { coverageFor, daysToExpiry, loadSuppressions, type Coverage } from './suppressions.js';
import { createLimiter, listFiles, log, readJson, writeJson } from './util.js';

const VERDICT_SCHEMA_VERSION = 'verdict.v1';

export interface RunResult {
  summary: TriageSummary;
  verdicts: StoredVerdict[];
  queue: QueueItem[];
  outputs: { verdicts: string; summary: string; review: string; queue: string; coverage: string; audit: string };
}

interface Ctx {
  opts: ResolvedOptions;
  prompt: ReturnType<typeof loadSystemPrompt>;
  transport: Transport;
  budget: Budget;
  cache: VerdictCache;
  audit: AuditLog;
  buildNumber: string;
  visualRules: Set<string>;
}

function resolveImage(ctx: Ctx, group: FindingGroup): { buffer: Buffer | null; attached: boolean; note?: string } {
  if (!ctx.opts.config.triage.attachImages) return { buffer: null, attached: false, note: 'images disabled by config' };
  if (!ctx.visualRules.has(group.ruleId)) return { buffer: null, attached: false };

  const crop = group.representative.node.screenshots.crop;
  if (!crop) return { buffer: null, attached: false, note: 'no crop was captured for this node' };

  const file = path.join(ctx.opts.screenshotsDir, crop);
  if (!fs.existsSync(file)) return { buffer: null, attached: false, note: `crop missing from pack: ${crop}` };

  const buf = fs.readFileSync(file);
  if (buf.byteLength > MAX_IMAGE_BYTES) {
    // Crops are bounded at capture time by scan.screenshots.maxCropWidthPx/maxCropHeightPx.
    // If one still lands here, lower those caps rather than resizing in this stage - there
    // is no image library in the triage container by design.
    return { buffer: null, attached: false, note: `crop is ${buf.byteLength} bytes, over the ${MAX_IMAGE_BYTES} ceiling` };
  }
  return { buffer: buf, attached: true };
}

function degradedVerdict(reason: string, group: FindingGroup): ModelVerdict {
  return {
    verdict: 'NEEDS_HUMAN',
    confidence: 0,
    severity: (group.axeImpact as ModelVerdict['severity']) ?? 'moderate',
    wcagCriteria: group.wcagCriteriaFromAxe,
    rationale: `No machine verdict was produced for this finding: ${reason}. It is escalated rather than dismissed.`,
    userImpact: 'Not assessed by the model. A reviewer must judge the impact.',
    proposedFix: { summary: 'Not assessed.', before: group.representative.node.evidence.outerHtml, after: '', fileHint: '', tradeoffs: [] },
    effort: 'M',
    falsePositiveClass: '',
  };
}

async function processGroup(ctx: Ctx, group: FindingGroup): Promise<StoredVerdict> {
  const { opts, prompt } = ctx;
  const image = resolveImage(ctx, group);

  const cacheKey: CacheKeyInput = {
    fingerprint: group.fingerprint,
    contentHash: group.contentHash,
    promptHash: prompt.hash,
    promptVersion: prompt.version,
    modelId: opts.modelId || 'dry-run',
    imageAttached: image.attached,
    verdictSchemaVersion: VERDICT_SCHEMA_VERSION,
  };

  const base = {
    fingerprint: group.fingerprint,
    ruleId: group.ruleId,
    axeImpact: group.axeImpact,
    help: group.help,
    helpUrl: group.helpUrl,
    wcagCriteriaFromAxe: group.wcagCriteriaFromAxe,
    contentHash: group.contentHash,
    occurrences: group.occurrences,
    occurrenceCount: group.occurrences.length,
    effectiveStatus: 'OPEN' as EffectiveStatus,
  };

  const hit = ctx.cache.get(cacheKey);
  if (hit) {
    // Invariants are re-applied on read: a cached dismissal written under an older floor
    // must not become binding just because it is in the cache.
    const enforced = enforceVerdictInvariants(hit.verdict);
    const provenance: Provenance = {
      ...hit.provenance,
      cached: true,
      cachedFromBuild: hit.provenance.buildNumber ?? hit.provenance.cachedFromBuild,
      buildNumber: ctx.buildNumber,
      ...(enforced.escalated ? { degradedReason: 'cached dismissal escalated by the confidence floor' } : {}),
    };
    ctx.audit.append('VERDICT_CACHED', {
      fingerprint: group.fingerprint,
      decidedBy: `model:${provenance.modelId}@${provenance.promptVersion}`,
      to: enforced.verdict.verdict,
      meta: {
        rule: group.ruleId,
        cachedFromBuild: provenance.cachedFromBuild,
        occurrences: group.occurrences.length,
        escalatedByFloor: enforced.escalated,
      },
    });
    return { ...base, verdict: enforced.verdict, provenance };
  }

  // Budget exhausted: escalate, never dismiss, never spend.
  if (!ctx.budget.canProceed()) {
    const reason = `run budget exhausted (${ctx.budget.snapshot().exhaustedReason})`;
    const verdict = degradedVerdict(reason, group);
    const provenance: Provenance = {
      modelId: opts.modelId || 'dry-run',
      region: opts.region,
      promptVersion: prompt.version,
      promptHash: prompt.hash,
      schemaVersion: VERDICT_SCHEMA_VERSION,
      imageAttached: false,
      cached: false,
      buildNumber: ctx.buildNumber,
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 0,
      attempts: 0,
      decidedAt: new Date().toISOString(),
      degradedReason: reason,
    };
    ctx.audit.append('VERDICT_DEGRADED', {
      fingerprint: group.fingerprint,
      to: 'NEEDS_HUMAN',
      meta: { rule: group.ruleId, reason },
    });
    return { ...base, verdict, provenance };
  }

  const userText = buildUserMessage(group, image.attached);

  try {
    const result = await ctx.transport.invoke(prompt.text, userText, image.buffer);
    ctx.budget.record(result.inputTokens, result.outputTokens);
    const enforced = enforceVerdictInvariants(result.verdict);

    const provenance: Provenance = {
      modelId: opts.modelId || 'dry-run',
      region: opts.region,
      promptVersion: prompt.version,
      promptHash: prompt.hash,
      schemaVersion: VERDICT_SCHEMA_VERSION,
      // What actually reached the model, not what we meant to send.
      imageAttached: image.attached && !result.downgrades?.imageDropped,
      cached: false,
      buildNumber: ctx.buildNumber,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      latencyMs: result.latencyMs,
      attempts: result.attempts,
      decidedAt: new Date().toISOString(),
      ...(() => {
        // Record what weakened this verdict, worst first. A dismissal the floor caught, an
        // image the model refused, and an image we never had are all different stories.
        const reasons: string[] = [];
        if (enforced.escalated) reasons.push('dismissal escalated by the confidence floor');
        if (result.downgrades?.imageDropped) reasons.push('model rejected the image; judged from markup only');
        else if (image.note) reasons.push(`image not attached: ${image.note}`);
        if (result.downgrades?.toolChoiceRelaxed) reasons.push('model rejected a forced toolChoice; relaxed to any');
        return reasons.length ? { degradedReason: reasons.join('; ') } : {};
      })(),
    };

    // Provenance transcript (S4.5 groundwork, written from Phase 2 so it is never retrofitted).
    // The transcript keeps the model's RAW answer; the enforced verdict is what we act on.
    writeJson(path.join(opts.outDir, 'triage', `${group.fingerprint}.json`), {
      fingerprint: group.fingerprint,
      rule: group.ruleId,
      request: result.request,
      response: result.rawResponse,
      enforcedVerdict: enforced.verdict,
      escalatedByFloor: enforced.escalated,
      provenance,
      userMessage: userText,
      imageFile: image.attached ? group.representative.node.screenshots.crop : null,
    });

    ctx.audit.append('VERDICT', {
      fingerprint: group.fingerprint,
      decidedBy: `model:${provenance.modelId}@${prompt.version}`,
      from: enforced.escalated ? result.verdict.verdict : null,
      to: enforced.verdict.verdict,
      meta: {
        rule: group.ruleId,
        severity: enforced.verdict.severity,
        confidence: enforced.verdict.confidence,
        escalatedByFloor: enforced.escalated,
        imageAttached: image.attached,
        occurrences: group.occurrences.length,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
      },
    });

    // The RAW model verdict is cached; invariants are re-applied on every read.
    ctx.cache.put(cacheKey, result.verdict, provenance);
    return { ...base, verdict: enforced.verdict, provenance };
  } catch (err) {
    if (err instanceof FatalBedrockError) throw err;

    const reason =
      err instanceof SchemaRepairFailure
        ? `model output failed schema validation (${err.issues.slice(0, 2).join('; ')})`
        : `model call failed: ${(err as Error).message}`;

    const verdict = degradedVerdict(reason, group);
    const provenance: Provenance = {
      modelId: opts.modelId || 'dry-run',
      region: opts.region,
      promptVersion: prompt.version,
      promptHash: prompt.hash,
      schemaVersion: VERDICT_SCHEMA_VERSION,
      imageAttached: image.attached,
      cached: false,
      buildNumber: ctx.buildNumber,
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 0,
      attempts: 0,
      decidedAt: new Date().toISOString(),
      degradedReason: reason,
    };

    log.warn(`${group.fingerprint} (${group.ruleId}): ${reason} -> escalated to NEEDS_HUMAN`);
    ctx.audit.append('VERDICT_DEGRADED', {
      fingerprint: group.fingerprint,
      to: 'NEEDS_HUMAN',
      meta: { rule: group.ruleId, reason },
    });
    // A degraded verdict is deliberately NOT cached; the next run should try again.
    return { ...base, verdict, provenance };
  }
}

export async function runTriage(opts: ResolvedOptions, transportOverride?: Transport): Promise<RunResult> {
  log.step('Ingesting scan artifacts');
  const ingest = ingestScans(opts.scansDir);
  log.info(
    `  ${ingest.scans.length} scan(s) from ${ingest.shardsSeen.length} shard(s); ` +
      `${ingest.groups.length} unique finding(s) across ` +
      `${ingest.groups.reduce((n, g) => n + g.occurrences.length, 0)} occurrence(s)`
  );

  if (ingest.rejected.length) {
    for (const r of ingest.rejected) log.warn(`  rejected ${r.file}: ${r.reason}`);
  }

  // Missing-shard detection. Child jobs each drop a shard manifest into the parent folder;
  // if a node died before writing its scans we want that stated, not inferred from a
  // suspiciously clean report.
  const shardFiles = listFiles(path.join(opts.outDir, 'shards'), '.json');
  const manifestShards = new Set<string>();
  for (const f of shardFiles) {
    try {
      manifestShards.add(readJson<{ run: { shardId: string } }>(f).run.shardId);
    } catch {
      /* ignore unreadable manifest */
    }
  }
  if (opts.expectedShards !== null && manifestShards.size < opts.expectedShards) {
    log.warn(
      `Expected ${opts.expectedShards} shard(s) but only ${manifestShards.size} reported ` +
        `(${Array.from(manifestShards).join(', ') || 'none'}). Some child jobs may have failed before writing scans.`
    );
  }

  const buildNumber = ingest.scans[0]?.run.buildNumber ?? process.env.A11Y_BUILD_NUMBER ?? process.env.BUILD_NUMBER ?? 'unknown';
  const gitSha = ingest.scans[0]?.run.gitSha ?? process.env.GIT_COMMIT ?? 'unknown';
  const environment = ingest.scans[0]?.run.environment ?? process.env.TEST_ENV ?? 'unknown';

  const prompt = loadSystemPrompt(opts.repoRoot);
  log.info(`  prompt ${prompt.version} (${prompt.hash}) from ${path.relative(opts.repoRoot, prompt.file)}`);

  const t = opts.config.triage;
  const transport: Transport =
    transportOverride ??
    (opts.dryRun
      ? new DryRunTransport()
      : new BedrockTransport({
          region: opts.region,
          endpoint: opts.endpoint,
          modelId: opts.modelId,
          guardrail: opts.guardrail,
          inference: t.inference,
          retry: t.retry,
          schemaRepairAttempts: t.schemaRepairAttempts,
          supportsForcedToolChoice: t.supportsForcedToolChoice,
          supportsImages: t.supportsImages,
        }));

  const budget = new Budget(t.budget);
  const cache = new VerdictCache(opts.cacheDir);
  const audit = new AuditLog(path.join(opts.outDir, 'audit-log.jsonl'), { buildNumber, gitSha }, true);

  audit.append('RUN_STARTED', {
    meta: {
      scans: ingest.scans.length,
      shards: ingest.shardsSeen,
      uniqueFindings: ingest.groups.length,
      modelId: opts.dryRun ? 'dry-run' : opts.modelId,
      region: opts.region,
      endpoint: opts.endpoint ?? 'default',
      promptVersion: prompt.version,
      promptHash: prompt.hash,
      rulesetProfile: opts.ruleset.profileVersion,
      cacheEnabled: cache.enabled,
      dryRun: opts.dryRun,
    },
  });

  const ctx: Ctx = {
    opts,
    prompt,
    transport,
    budget,
    cache,
    audit,
    buildNumber,
    visualRules: new Set(opts.ruleset.visualRules ?? []),
  };

  log.step(`Triaging ${ingest.groups.length} unique finding(s) with concurrency ${opts.concurrency}`);
  const limit = createLimiter(Math.max(1, opts.concurrency));
  const verdicts = await Promise.all(ingest.groups.map((g) => limit(() => processGroup(ctx, g))));
  log.info(`  ${budget.report()}  cache hit rate ${(cache.hitRate() * 100).toFixed(0)}%`);

  /* ----------------------- Phase 3: apply governance ----------------------- */

  log.step('Applying suppressions');
  const sup = loadSuppressions(opts.repoRoot, opts.approvers, opts.config.governance);
  log.info(`  ${sup.active.length} active, ${sup.expired.length} expired, ${sup.invalid.length} invalid`);

  for (const e of sup.expired) {
    audit.append('SUPPRESSION_EXPIRED', {
      fingerprint: e.fingerprint,
      meta: { rule: e.rule, expiredOn: e.expiresOn, approvedBy: e.approvedBy },
    });
  }
  for (const bad of sup.invalid) {
    const fp = (bad.record as { fingerprint?: string } | null)?.fingerprint ?? null;
    audit.append('SUPPRESSION_REJECTED', { fingerprint: fp, meta: { problems: bad.problems } });
    log.warn(`  suppression ${fp ?? '(no fingerprint)'} rejected: ${bad.problems.join('; ')}`);
  }

  const groupIndex = new Map(ingest.groups.map((g) => [g.fingerprint, g]));
  const coverages = new Map<string, Coverage>();

  for (const v of verdicts) {
    const group = groupIndex.get(v.fingerprint);
    const coverage = group ? coverageFor(group, sup.active) : null;
    if (coverage) coverages.set(v.fingerprint, coverage);

    if (coverage?.fullyCovered && coverage.applied) {
      v.effectiveStatus = 'SUPPRESSED';
      v.suppression = {
        approvedBy: coverage.applied.approvedBy,
        approvedOn: coverage.applied.approvedOn,
        expiresOn: coverage.applied.expiresOn,
        justification: coverage.applied.justification,
        daysToExpiry: daysToExpiry(coverage.applied),
      };
      audit.append('SUPPRESSION_APPLIED', {
        fingerprint: v.fingerprint,
        decidedBy: coverage.applied.approvedBy.join('+'),
        from: v.verdict.verdict,
        to: 'SUPPRESSED',
        meta: { rule: v.ruleId, expiresOn: coverage.applied.expiresOn, daysToExpiry: v.suppression.daysToExpiry },
      });
      continue;
    }

    if (coverage?.partial) {
      audit.append('SUPPRESSION_PARTIAL', {
        fingerprint: v.fingerprint,
        meta: { rule: v.ruleId, covered: coverage.coveredCount, total: coverage.totalCount },
      });
    }

    if (v.verdict.verdict === 'CONFIRMED') {
      v.effectiveStatus = 'OPEN';
    } else {
      v.effectiveStatus = 'PENDING_REVIEW';
      audit.append('QUEUED_FOR_REVIEW', {
        fingerprint: v.fingerprint,
        to: v.verdict.verdict,
        meta: { rule: v.ruleId, severity: v.verdict.severity, confidence: v.verdict.confidence },
      });
    }
  }

  const queue = buildQueue(verdicts, groupIndex, coverages, opts);

  /* ----------------------------- gate preview ----------------------------- */

  const failOn = new Set(opts.config.gatePreview.failOnSeverities);
  const gateReasons: string[] = [];
  const openBySeverity: Record<string, number> = {};
  for (const v of verdicts) {
    if (v.effectiveStatus !== 'OPEN') continue;
    const sev = v.verdict.severity;
    openBySeverity[sev] = (openBySeverity[sev] ?? 0) + 1;
  }
  for (const sev of Object.keys(openBySeverity)) {
    if (failOn.has(sev)) gateReasons.push(`${openBySeverity[sev]} open ${sev} finding(s)`);
  }

  const byVerdict: Record<string, number> = {};
  for (const v of verdicts) byVerdict[v.verdict.verdict] = (byVerdict[v.verdict.verdict] ?? 0) + 1;

  const coverage = readPageCoverage(opts.outDir);
  if (coverage.enabled) {
    log.step('Page coverage');
    log.info(
      `  ${coverage.pagesCovered} page state(s) scanned; ${coverage.repeatVisitsSkipped} repeat visit(s) deduplicated ` +
        `(${Math.round((1 - coverage.dedupeRatio) * 100)}% of candidate visits skipped)`
    );
    if (coverage.routesCollapsed.length) {
      log.info(`  ${coverage.routesCollapsed.length} distinct route(s) after id normalisation`);
    }
    for (const orphan of coverage.pagesClaimedButNotScanned) {
      log.warn(
        `  NO EVIDENCE for ${orphan.pageKey} (${orphan.viewport}/${orphan.theme}): claimed by ` +
          `${orphan.scannedBy} but the scan never completed. That page is uncovered in this build.`
      );
    }
  }

  const summary: TriageSummary = {
    generatedAt: new Date().toISOString(),
    buildNumber,
    gitSha,
    environment,
    scansIngested: ingest.scans.length,
    scansRejected: ingest.rejected,
    shardsSeen: ingest.shardsSeen,
    uniqueFindings: ingest.groups.length,
    totalOccurrences: ingest.groups.reduce((n, g) => n + g.occurrences.length, 0),
    byVerdict,
    bySeverityOpen: openBySeverity,
    cache: { hits: cache.hits, misses: cache.misses },
    budget: {
      inputTokens: budget.snapshot().inputTokens,
      outputTokens: budget.snapshot().outputTokens,
      estimatedCostUsd: budget.snapshot().estimatedCostUsd,
      exhausted: budget.snapshot().exhausted,
      exhaustedAfter: budget.snapshot().exhaustedAfter,
    },
    gatePreview: { wouldFail: gateReasons.length > 0, reasons: gateReasons },
    reviewQueueSize: queue.length,
    suppressions: { active: sup.active.length, expired: sup.expired.length, invalid: sup.invalid.length },
    pageCoverage: {
      enabled: coverage.enabled,
      pagesCovered: coverage.pagesCovered,
      repeatVisitsSkipped: coverage.repeatVisitsSkipped,
      dedupeRatio: coverage.dedupeRatio,
      pagesClaimedButNotScanned: coverage.pagesClaimedButNotScanned.length,
      routesCollapsed: coverage.routesCollapsed.length,
    },
  };

  audit.append('GATE_PREVIEW', {
    to: summary.gatePreview.wouldFail ? 'FAIL' : 'PASS',
    meta: { reasons: gateReasons, failOnSeverities: Array.from(failOn), note: 'preview only; the gate lands in Phase 5' },
  });
  audit.append('RUN_COMPLETED', { meta: { byVerdict, reviewQueueSize: queue.length, notScannable: ingest.notScannable.length } });
  await audit.close();

  /* ------------------------------- outputs -------------------------------- */

  const outputs = {
    verdicts: path.join(opts.outDir, 'verdicts.json'),
    summary: path.join(opts.outDir, 'triage-summary.json'),
    review: path.join(opts.outDir, 'review.html'),
    queue: path.join(opts.outDir, 'review-queue.json'),
    coverage: path.join(opts.outDir, 'page-coverage.json'),
    audit: audit.path,
  };

  writeJson(outputs.coverage, { generatedAt: summary.generatedAt, buildNumber, ...coverage });

  writeJson(outputs.verdicts, {
    schemaVersion: VERDICT_SCHEMA_VERSION,
    buildNumber,
    gitSha,
    generatedAt: summary.generatedAt,
    notScannable: ingest.notScannable,
    verdicts,
  });
  writeJson(outputs.summary, summary);
  writeJson(outputs.queue, { generatedAt: summary.generatedAt, buildNumber, items: queue });
  fs.mkdirSync(opts.outDir, { recursive: true });
  fs.writeFileSync(outputs.review, renderReviewPage(summary, queue), 'utf8');

  return { summary, verdicts, queue, outputs };
}
