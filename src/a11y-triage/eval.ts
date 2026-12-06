import * as fs from 'fs';
import * as path from 'path';
import { BedrockTransport, DryRunTransport, type Transport } from './bedrock.js';
import type { ResolvedOptions } from './config.js';
import { ingestScans, type FindingGroup } from './ingest.js';
import { buildUserMessage, loadSystemPrompt } from './prompt.js';
import { createLimiter, listFiles, log, readJson, writeJson } from './util.js';

/**
 * Golden-set evaluation harness (S2.9).
 *
 * Without a measured false-dismissal rate, "the model triages our accessibility findings"
 * is an unquantified compliance risk. This turns it into a number that gates any change to
 * the prompt, the rubric, the model id or the schema.
 *
 * The metric that matters is not accuracy. It is FALSE DISMISSAL: findings a human SME
 * labelled as real that the model called FALSE_POSITIVE. Target zero; hard stop above the
 * configured threshold.
 */

export type GoldenLabel = 'CONFIRMED' | 'FALSE_POSITIVE';

export interface GoldenEntry {
  id: string;
  /** The SME's verdict. This is ground truth; the model is measured against it. */
  expected: GoldenLabel | 'TODO';
  labelledBy: string;
  labelledOn: string;
  notes: string;
  /** Captured finding, in the same shape the engine would send. */
  group: FindingGroup;
}

export interface EvalOutcome {
  id: string;
  rule: string;
  expected: GoldenLabel;
  actual: string;
  confidence: number;
  falseDismissal: boolean;
  escalated: boolean;
  correct: boolean;
}

export interface EvalReport {
  generatedAt: string;
  promptVersion: string;
  promptHash: string;
  modelId: string;
  entries: number;
  skippedUnlabelled: number;
  counts: {
    expectedConfirmed: number;
    expectedFalsePositive: number;
    gotConfirmed: number;
    gotFalsePositive: number;
    gotNeedsHuman: number;
  };
  /** Of findings the SME called real, how many did the model dismiss. The release gate. */
  falseDismissalRate: number;
  falseDismissals: EvalOutcome[];
  /** Of the model's FALSE_POSITIVE calls, how many were right. */
  dismissalPrecision: number;
  /** Of the SME's false positives, how many the model also dismissed. */
  dismissalRecall: number;
  escalationRate: number;
  outcomes: EvalOutcome[];
  verdict: 'PASS' | 'FAIL';
  threshold: number;
  reasons: string[];
}

export function goldenDir(repoRoot: string): string {
  return path.join(repoRoot, 'a11y', 'golden');
}

export function loadGolden(repoRoot: string): GoldenEntry[] {
  return listFiles(goldenDir(repoRoot), '.json').map((f) => readJson<GoldenEntry>(f));
}

/**
 * Extracts golden-set stubs from a scan folder so the SME labels real findings from this
 * application rather than invented examples. Every stub starts as expected: "TODO" and is
 * ignored by the harness until a human fills it in and signs it.
 */
export function seedGolden(opts: ResolvedOptions, limit: number): { written: number; dir: string } {
  const ingest = ingestScans(opts.scansDir);
  const dir = goldenDir(opts.repoRoot);
  fs.mkdirSync(dir, { recursive: true });

  let written = 0;
  for (const group of ingest.groups.slice(0, limit)) {
    const file = path.join(dir, `${group.ruleId}.${group.fingerprint}.json`);
    if (fs.existsSync(file)) continue;
    const entry: GoldenEntry = {
      id: group.fingerprint,
      expected: 'TODO',
      labelledBy: '',
      labelledOn: '',
      notes: 'Replace expected with CONFIRMED or FALSE_POSITIVE, set labelledBy and labelledOn, and say why.',
      group,
    };
    writeJson(file, entry);
    written += 1;
  }
  return { written, dir };
}

export async function runEval(opts: ResolvedOptions, threshold: number): Promise<EvalReport> {
  const all = loadGolden(opts.repoRoot);
  const labelled = all.filter((e) => e.expected === 'CONFIRMED' || e.expected === 'FALSE_POSITIVE');
  const prompt = loadSystemPrompt(opts.repoRoot);

  const t = opts.config.triage;
  const transport: Transport = opts.dryRun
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
      });

  const visualRules = new Set(opts.ruleset.visualRules ?? []);
  const limit = createLimiter(Math.max(1, opts.concurrency));

  const outcomes = await Promise.all(
    labelled.map((entry) =>
      limit(async (): Promise<EvalOutcome> => {
        const group = entry.group;
        const crop = group.representative.node.screenshots.crop;
        const cropFile = crop ? path.join(opts.screenshotsDir, crop) : null;
        const hasImage = Boolean(t.attachImages && visualRules.has(group.ruleId) && cropFile && fs.existsSync(cropFile));
        const image = hasImage && cropFile ? fs.readFileSync(cropFile) : null;

        let actual = 'ERROR';
        let confidence = 0;
        try {
          const res = await transport.invoke(prompt.text, buildUserMessage(group, hasImage), image);
          actual = res.verdict.verdict;
          confidence = res.verdict.confidence;
        } catch (err) {
          log.warn(`eval ${entry.id}: ${(err as Error).message}`);
        }

        const expected = entry.expected as GoldenLabel;
        return {
          id: entry.id,
          rule: group.ruleId,
          expected,
          actual,
          confidence,
          falseDismissal: expected === 'CONFIRMED' && actual === 'FALSE_POSITIVE',
          escalated: actual === 'NEEDS_HUMAN',
          correct: actual === expected,
        };
      })
    )
  );

  const expectedConfirmed = outcomes.filter((o) => o.expected === 'CONFIRMED').length;
  const expectedFp = outcomes.filter((o) => o.expected === 'FALSE_POSITIVE').length;
  const gotFp = outcomes.filter((o) => o.actual === 'FALSE_POSITIVE').length;
  const falseDismissals = outcomes.filter((o) => o.falseDismissal);
  const correctDismissals = outcomes.filter((o) => o.expected === 'FALSE_POSITIVE' && o.actual === 'FALSE_POSITIVE').length;

  const falseDismissalRate = expectedConfirmed === 0 ? 0 : falseDismissals.length / expectedConfirmed;

  const reasons: string[] = [];
  if (labelled.length < 150) {
    reasons.push(`golden set has ${labelled.length} labelled entries; the agreed minimum is 150`);
  }
  if (falseDismissalRate > threshold) {
    reasons.push(
      `false-dismissal rate ${(falseDismissalRate * 100).toFixed(2)}% exceeds the ${(threshold * 100).toFixed(2)}% hard stop`
    );
  }

  return {
    generatedAt: new Date().toISOString(),
    promptVersion: prompt.version,
    promptHash: prompt.hash,
    modelId: opts.dryRun ? 'dry-run' : opts.modelId,
    entries: labelled.length,
    skippedUnlabelled: all.length - labelled.length,
    counts: {
      expectedConfirmed,
      expectedFalsePositive: expectedFp,
      gotConfirmed: outcomes.filter((o) => o.actual === 'CONFIRMED').length,
      gotFalsePositive: gotFp,
      gotNeedsHuman: outcomes.filter((o) => o.actual === 'NEEDS_HUMAN').length,
    },
    falseDismissalRate,
    falseDismissals,
    dismissalPrecision: gotFp === 0 ? 1 : correctDismissals / gotFp,
    dismissalRecall: expectedFp === 0 ? 1 : correctDismissals / expectedFp,
    escalationRate: outcomes.length === 0 ? 0 : outcomes.filter((o) => o.escalated).length / outcomes.length,
    outcomes,
    verdict: reasons.length ? 'FAIL' : 'PASS',
    threshold,
    reasons,
  };
}
