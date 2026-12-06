import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_PAGE_IDENTITY, type PageIdentityConfig } from './pageIdentity.js';

export interface DisabledRule {
  rule: string;
  reason: string;
  approvedBy: string;
  approvedOn?: string;
}

export interface Ruleset {
  profileVersion: string;
  standard: string;
  tags: string[];
  disabledRules: DisabledRule[];
  visualRules: string[];
  styleProbes: Record<string, string[]>;
}

export interface A11yConfig {
  configVersion: string;
  scan: {
    mode: 'tagged' | 'all' | 'off';
    /** 'page' = scan each page+viewport+theme once per build. 'none' = scan every candidate. */
    dedupe: 'page' | 'none';
    pageIdentity: PageIdentityConfig;
    coverage: { staleClaimMs: number };
    maxHtmlBytes: number;
    maxScreenshotNodes: number;
    maxEvidenceNodesPerViolation: number;
    disableAnimations: boolean;
    settle: {
      domContentLoadedTimeoutMs: number;
      networkIdleTimeoutMs: number;
      fontsReadyTimeoutMs: number;
      quietPeriodMs: number;
      requireNetworkIdle: boolean;
    };
    screenshots: {
      enabled: boolean;
      fullPage: boolean;
      cropPaddingPx: number;
      highlightColor: string;
      highlightWidthPx: number;
      maxCropWidthPx: number;
      maxCropHeightPx: number;
    };
  };
}

export interface PiiFields {
  attributeNames: string[];
  inputNamePatterns: string[];
  textSelectors: string[];
  freeTextPatterns: Array<{ name: string; pattern: string }>;
}

function repoRoot(): string {
  // Resolved WITHOUT __dirname, which does not exist in an ES module. Order:
  //   1. A11Y_REPO_ROOT, if it names a folder that really holds a11y/config.json
  //   2. walk up from the working directory (in Jenkins, cwd IS the workspace root)
  //   3. cwd, so getConfig's own readJson throws naming the exact path it tried
  const explicit = process.env.A11Y_REPO_ROOT;
  if (explicit && fs.existsSync(path.join(explicit, 'a11y', 'config.json'))) return explicit;

  let dir = process.cwd();
  for (let i = 0; i < 10; i += 1) {
    if (fs.existsSync(path.join(dir, 'a11y', 'config.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}


function readJson<T>(rel: string, fallback: T | null): T {
  const file = path.join(repoRoot(), rel);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch (err) {
    if (fallback !== null) return fallback;
    throw new Error(`[a11y] Could not read required config ${rel} (looked at ${file}): ${(err as Error).message}`);
  }
}

let cachedConfig: A11yConfig | null = null;
let cachedRuleset: Ruleset | null = null;
let cachedPii: PiiFields | null = null;

export function getConfig(): A11yConfig {
  if (!cachedConfig) {
    cachedConfig = readJson<A11yConfig>(path.join('a11y', 'config.json'), null);

    const envMode = process.env.A11Y_MODE;
    if (envMode === 'tagged' || envMode === 'all' || envMode === 'off') {
      cachedConfig.scan.mode = envMode;
    }

    // Dedupe is orthogonal to mode, so a job can compose them:
    //   regression: A11Y_MODE=all    A11Y_DEDUPE=page  -> every page, once each
    //   smoke:      A11Y_MODE=tagged A11Y_DEDUPE=none  -> named scenarios, every time
    const envDedupe = process.env.A11Y_DEDUPE;
    if (envDedupe === 'page' || envDedupe === 'none') {
      cachedConfig.scan.dedupe = envDedupe;
    }

    // Defaults for config files written before page coverage existed.
    cachedConfig.scan.dedupe = cachedConfig.scan.dedupe ?? 'page';
    cachedConfig.scan.pageIdentity = { ...DEFAULT_PAGE_IDENTITY, ...(cachedConfig.scan.pageIdentity ?? {}) };
    cachedConfig.scan.coverage = { ...(cachedConfig.scan.coverage ?? {}), staleClaimMs: cachedConfig.scan.coverage?.staleClaimMs ?? 120000 };
  }
  return cachedConfig;
}

export function getRuleset(): Ruleset {
  if (!cachedRuleset) {
    const raw = readJson<Ruleset>(path.join('a11y', 'ruleset.json'), null);
    validateRuleset(raw);
    cachedRuleset = raw;
  }
  return cachedRuleset;
}

let warnedMissingPii = false;

export function getPiiFields(): PiiFields {
  if (!cachedPii) {
    const file = path.join(repoRoot(), 'a11y', 'pii-fields.json');
    if (!fs.existsSync(file)) {
      // Defaulting to empty would disable redaction with no error and no sign in the
      // artifacts - page markup, accessible names and axe failure prose would all be
      // written verbatim. That is a security control switching itself off quietly, so it
      // gets said out loud once per process.
      if (!warnedMissingPii) {
        warnedMissingPii = true;
        // eslint-disable-next-line no-console
        console.warn(
          `[a11y] REDACTION IS DISABLED: ${file} not found.\n` +
            '       Evidence will be written to artifacts with no field or pattern redaction.\n' +
            '       Copy a11y/pii-fields.json to your repo root, or add an empty one deliberately.'
        );
      }
      cachedPii = { attributeNames: [], inputNamePatterns: [], textSelectors: [], freeTextPatterns: [] };
      return cachedPii;
    }
    cachedPii = readJson<PiiFields>(path.join('a11y', 'pii-fields.json'), {
      attributeNames: [],
      inputNamePatterns: [],
      textSelectors: [],
      freeTextPatterns: [],
    });
  }
  return cachedPii;
}

/** True when redaction is configured. Used by the self check. */
export function hasPiiConfig(): boolean {
  return fs.existsSync(path.join(repoRoot(), 'a11y', 'pii-fields.json'));
}

/** Enforces the S1.3 contract: no rule may be disabled without a reason and an approver. */
export function validateRuleset(rs: Ruleset): void {
  const problems: string[] = [];
  if (!Array.isArray(rs.tags) || rs.tags.length === 0) problems.push('tags must be a non-empty array');
  for (const entry of rs.disabledRules ?? []) {
    if (typeof entry === 'string') {
      problems.push(`disabledRules entry "${entry}" is a bare string; it must be an object with reason and approvedBy`);
      continue;
    }
    if (!entry.rule) problems.push('a disabledRules entry has no rule id');
    if (!entry.reason || entry.reason.trim().length < 10) {
      problems.push(`disabledRules["${entry.rule}"] needs a reason of at least 10 characters`);
    }
    if (!entry.approvedBy) problems.push(`disabledRules["${entry.rule}"] needs approvedBy`);
  }
  if (problems.length) {
    throw new Error(`[a11y] a11y/ruleset.json is invalid:\n  - ${problems.join('\n  - ')}`);
  }
}

export function styleProbesFor(ruleId: string): string[] {
  const rs = getRuleset();
  const specific = rs.styleProbes[ruleId] ?? [];
  const base = rs.styleProbes._default ?? [];
  return Array.from(new Set([...base, ...specific]));
}

export function isVisualRule(ruleId: string): boolean {
  return getRuleset().visualRules.includes(ruleId);
}

/**
 * Where artifacts go. In Jenkins this is set explicitly by the stage so child jobs all
 * write into the parent build's folder on EFS; we never try to reconstruct that path.
 */
export function outputDir(): string {
  const explicit = process.env.A11Y_OUT_DIR;
  if (explicit && explicit.trim()) return explicit.trim();
  return path.join(process.cwd(), 'artifacts', 'a11y');
}

export function shardId(): string {
  return process.env.A11Y_SHARD_ID || process.env.CUCUMBER_TAG || 'local';
}
