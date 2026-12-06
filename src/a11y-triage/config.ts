import * as fs from 'fs';
import * as path from 'path';
import { readJson } from './util.js';

export interface TriageConfigFile {
  configVersion: string;
  triage: {
    modelIdEnv: string;
    regionEnv: string;
    endpointEnv: string;
    guardrail: { enabled: boolean; identifierEnv: string; versionEnv: string };
    inference: { temperature: number; topP: number; maxTokens: number };
    concurrency: number;
    retry: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number };
    schemaRepairAttempts: number;
    attachImages: boolean;
    supportsForcedToolChoice?: boolean;
    supportsImages?: boolean;
    budget: {
      maxInputTokensPerRun: number;
      maxOutputTokensPerRun: number;
      maxEstimatedCostUsdPerRun: number;
      pricing: { inputUsdPer1kTokens: number; outputUsdPer1kTokens: number };
    };
    cache: { enabled: boolean; dirEnv: string };
  };
  governance: {
    maxSuppressionDays: number;
    policy: Record<string, { requiredRoles: string[] }>;
  };
  gatePreview: { failOnSeverities: string[] };
}

export interface RulesetFile {
  profileVersion: string;
  tags: string[];
  visualRules: string[];
  disabledRules: Array<{ rule: string; reason: string; approvedBy: string }>;
}

export interface ApproversFile {
  approvers: Array<{ id: string; name: string; roles: string[] }>;
}

export interface ResolvedOptions {
  repoRoot: string;
  scansDir: string;
  outDir: string;
  screenshotsDir: string;
  cacheDir: string | null;
  modelId: string;
  region: string;
  endpoint: string | null;
  guardrail: { id: string; version: string } | null;
  concurrency: number;
  dryRun: boolean;
  expectedShards: number | null;
  failOnGate: boolean;
  config: TriageConfigFile;
  ruleset: RulesetFile;
  approvers: ApproversFile;
}

export interface CliFlags {
  repoRoot?: string;
  scans?: string;
  out?: string;
  cache?: string;
  model?: string;
  region?: string;
  endpoint?: string;
  concurrency?: string;
  dryRun?: boolean;
  expectedShards?: string;
  failOnGate?: boolean;
}

function findRepoRoot(start: string): string {
  let dir = path.resolve(start);
  for (let i = 0; i < 10; i += 1) {
    if (fs.existsSync(path.join(dir, 'a11y', 'config.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `Could not locate a11y/config.json starting from ${start}. Pass --repo-root explicitly.`
  );
}

export function resolveOptions(flags: CliFlags, requireModel: boolean): ResolvedOptions {
  const repoRoot = findRepoRoot(flags.repoRoot ?? process.cwd());
  const config = readJson<TriageConfigFile>(path.join(repoRoot, 'a11y', 'config.json'));
  const ruleset = readJson<RulesetFile>(path.join(repoRoot, 'a11y', 'ruleset.json'));
  const approvers = fs.existsSync(path.join(repoRoot, 'a11y', 'approvers.json'))
    ? readJson<ApproversFile>(path.join(repoRoot, 'a11y', 'approvers.json'))
    : { approvers: [] };

  const outDir = path.resolve(flags.out ?? process.env.A11Y_OUT_DIR ?? path.join(repoRoot, 'artifacts', 'a11y'));
  const scansDir = path.resolve(flags.scans ?? path.join(outDir, 'scans'));

  const t = config.triage;
  const modelId = flags.model ?? process.env[t.modelIdEnv] ?? '';
  if (requireModel && !modelId) {
    throw new Error(
      `No Bedrock model configured. Set ${t.modelIdEnv} to a model id or an inference profile ARN, ` +
        'or pass --model. Nothing is defaulted here on purpose: the model identity is recorded in ' +
        'every verdict and in the evidence pack, so it must be a deliberate choice.'
    );
  }

  const region = flags.region ?? process.env[t.regionEnv] ?? process.env.AWS_DEFAULT_REGION ?? '';
  if (requireModel && !region) {
    throw new Error(`No AWS region configured. Set ${t.regionEnv} or pass --region.`);
  }

  const endpoint = flags.endpoint ?? process.env[t.endpointEnv] ?? null;

  let guardrail: { id: string; version: string } | null = null;
  if (t.guardrail.enabled) {
    const id = process.env[t.guardrail.identifierEnv];
    const version = process.env[t.guardrail.versionEnv];
    if (!id || !version) {
      throw new Error(
        `triage.guardrail.enabled is true but ${t.guardrail.identifierEnv} / ${t.guardrail.versionEnv} are not set.`
      );
    }
    guardrail = { id, version };
  }

  const cacheDir = t.cache.enabled ? flags.cache ?? process.env[t.cache.dirEnv] ?? path.join(outDir, 'cache') : null;

  return {
    repoRoot,
    scansDir,
    outDir,
    screenshotsDir: path.join(outDir, 'screenshots'),
    cacheDir: cacheDir ? path.resolve(cacheDir) : null,
    modelId,
    region,
    endpoint,
    guardrail,
    concurrency: flags.concurrency ? parseInt(flags.concurrency, 10) : t.concurrency,
    dryRun: Boolean(flags.dryRun),
    expectedShards: flags.expectedShards ? parseInt(flags.expectedShards, 10) : null,
    failOnGate: Boolean(flags.failOnGate),
    config,
    ruleset,
    approvers,
  };
}
