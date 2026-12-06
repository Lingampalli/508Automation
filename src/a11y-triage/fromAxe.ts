import * as fs from 'fs';
import * as path from 'path';
import { parse as parseYaml } from 'yaml';
import {
  anchorFromHtml,
  buildFailureKey,
  canonicalPathFromUrl,
  computeFingerprint,
  contentHash,
  sanitisePageKey,
} from './identity.js';
import { listFiles, log, readJson } from './util.js';

/**
 * Adapter: raw axe-core output -> scan.v1 artifacts.
 *
 * For a team that already has its own axe-core integration and wants only the triage half.
 * The triage module has no code dependency on the scan layer at all; its only contract is
 * the JSON in <outDir>/scans/. This turns whatever your axe step already writes into that
 * JSON, so nothing about your existing Playwright or Cucumber code has to change.
 *
 * What it recovers from real axe output, which is more than it looks:
 *   - testEngine.version          -> tooling.axeCore
 *   - testEnvironment.windowWidth -> viewport, and a derived label
 *   - url, timestamp              -> page context
 *   - tags (wcag143 etc.)         -> mapped WCAG success criteria
 *   - node.html                   -> evidence markup, and a stable anchor when the element
 *                                    carries its own data-testid / id / name / aria-label
 *   - colour-contrast check data  -> synthesised computed styles (fg, bg, ratio, font), which
 *                                    is the single most valuable recovery, because contrast
 *                                    is the highest-volume rule
 *
 * What it CANNOT recover, because it needs the live page at scan time:
 *   - geometry, landmark context, the full ARIA snapshot, element screenshots
 *   - a stable anchor that required walking UP the DOM
 *
 * Those gaps are declared in the artifact (evidence.depth = 'partial' with a reason), and
 * the triage rubric is written to escalate rather than decide on partial evidence. So the
 * honest consequence of adapting instead of instrumenting is a higher NEEDS_HUMAN rate,
 * not wrong verdicts.
 */

export interface AxeNode {
  html?: string;
  target?: unknown;
  failureSummary?: string;
  any?: Array<{ id: string; impact?: string | null; message?: string; data?: unknown }>;
  all?: Array<{ id: string; impact?: string | null; message?: string; data?: unknown }>;
  none?: Array<{ id: string; impact?: string | null; message?: string; data?: unknown }>;
}

export interface AxeViolation {
  id: string;
  impact?: string | null;
  help?: string;
  helpUrl?: string;
  description?: string;
  tags?: string[];
  nodes?: AxeNode[];
}

export interface AxeResults {
  violations?: AxeViolation[];
  passes?: unknown[];
  incomplete?: unknown[];
  inapplicable?: unknown[];
  url?: string;
  timestamp?: string;
  testEngine?: { name?: string; version?: string };
  testEnvironment?: { windowWidth?: number; windowHeight?: number; userAgent?: string };
}

/** Per-page context the adapter cannot infer. All optional; sensible fallbacks apply. */
export interface AxeMeta {
  pageKey?: string;
  title?: string;
  theme?: string;
  locale?: string;
  viewportLabel?: string;
  viewportWidth?: number;
  viewportHeight?: number;
  scenarioName?: string;
  scenarioTags?: string[];
  featureUri?: string;
  stateLabel?: string;
  shardId?: string;
  /** Screenshot filenames, relative to <outDir>/screenshots, keyed by fingerprint or target. */
  screenshots?: Record<string, string>;
  fullScreenshot?: string;
}

export interface AdaptOptions {
  outDir: string;
  repoRoot: string;
  buildNumber: string;
  gitSha: string;
  gitBranch: string;
  environment: string;
  regressionType: string;
  jobName: string;
  defaultShardId: string;
  maxHtmlBytes: number;
}

/* ------------------------------- redaction -------------------------------- */

function compilePattern(raw: string): RegExp {
  let flags = 'g';
  let body = raw;
  const inline = /^\(\?([imsux]+)\)/.exec(body);
  if (inline) {
    body = body.slice(inline[0].length);
    if (inline[1].includes('i')) flags += 'i';
    if (inline[1].includes('s')) flags += 's';
  }
  return new RegExp(body, flags);
}

interface Redactor {
  apply(text: string): { text: string; hits: string[] };
  configured: boolean;
}

function buildRedactor(repoRoot: string): Redactor {
  const file = path.join(repoRoot, 'a11y', 'pii-fields.json');
  if (!fs.existsSync(file)) {
    log.warn(
      `REDACTION IS DISABLED: ${file} not found. Adapted evidence will carry page markup verbatim.`
    );
    return { configured: false, apply: (text) => ({ text, hits: [] }) };
  }
  const cfg = readJson<{
    attributeNames?: string[];
    inputNamePatterns?: string[];
    freeTextPatterns?: Array<{ name: string; pattern: string }>;
  }>(file);

  const attrs = (cfg.attributeNames ?? []).map((a) => a.toLowerCase());
  const fieldPatterns = (cfg.inputNamePatterns ?? []).map(compilePattern);
  const freeText = (cfg.freeTextPatterns ?? []).map((p) => ({ name: p.name, re: compilePattern(p.pattern) }));
  const PLACEHOLDER = '[REDACTED]';
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  return {
    configured: true,
    apply(text: string) {
      const hits = new Set<string>();
      let out = text;

      for (const attr of attrs) {
        out = out.replace(new RegExp(`(\\s${esc(attr)}\\s*=\\s*)(["'])(?:(?!\\2).)*\\2`, 'gi'), (_m, lead: string, q: string) => {
          hits.add(`attr:${attr}`);
          return `${lead}${q}${PLACEHOLDER}${q}`;
        });
      }

      out = out.replace(/<(input|textarea|select|option)\b[^>]*>/gi, (tag) => {
        const nm = /\b(?:name|id|data-field)\s*=\s*(["'])((?:(?!\1).)*)\1/i.exec(tag);
        if (!nm || !nm[2]) return tag;
        const sensitive = fieldPatterns.some((re) => {
          re.lastIndex = 0;
          return re.test(nm[2]);
        });
        if (!sensitive) return tag;
        hits.add(`field:${nm[2]}`);
        return tag.replace(/(\svalue\s*=\s*)(["'])(?:(?!\2).)*\2/gi, (_m, lead: string, q: string) => `${lead}${q}${PLACEHOLDER}${q}`);
      });

      for (const { name, re } of freeText) {
        re.lastIndex = 0;
        if (re.test(out)) {
          hits.add(`pattern:${name}`);
          re.lastIndex = 0;
          out = out.replace(re, PLACEHOLDER);
        }
      }
      return { text: out, hits: Array.from(hits).sort() };
    },
  };
}

/* ------------------------------- mapping ---------------------------------- */

export function wcagCriteriaFromTags(tags: string[]): string[] {
  const out = new Set<string>();
  for (const tag of tags) {
    const m = /^wcag(\d)(\d)(\d{1,2})$/.exec(tag);
    if (m) out.add(`${m[1]}.${m[2]}.${parseInt(m[3], 10)}`);
  }
  return Array.from(out).sort();
}

function viewportLabel(width: number): string {
  if (width >= 1280) return 'desktop';
  if (width >= 700) return 'tablet';
  return 'mobile';
}

function normaliseTarget(target: unknown): string[] {
  if (Array.isArray(target)) {
    return target.map((t) => (Array.isArray(t) ? t.join(' ') : String(t)));
  }
  if (target === undefined || target === null) return [];
  return [String(target)];
}

/** Builds a styles map from axe's own colour-contrast measurement. */
function stylesFromCheckData(ruleId: string, node: AxeNode): Record<string, string> {
  const styles: Record<string, string> = {};
  if (ruleId !== 'color-contrast' && ruleId !== 'color-contrast-enhanced') return styles;

  const datum = [...(node.any ?? []), ...(node.all ?? [])].find(
    (c) => c.id === 'color-contrast' || c.id === 'color-contrast-enhanced'
  );
  const d = datum?.data as
    | { fgColor?: string; bgColor?: string; contrastRatio?: number; fontSize?: string; fontWeight?: string; expectedContrastRatio?: string }
    | undefined;
  if (!d) return styles;

  if (d.fgColor) styles.color = d.fgColor;
  if (d.bgColor) {
    styles['background-color'] = d.bgColor;
    styles['x-effective-background-color'] = d.bgColor;
  }
  if (d.fontSize) styles['font-size'] = d.fontSize;
  if (d.fontWeight) styles['font-weight'] = d.fontWeight;
  if (typeof d.contrastRatio === 'number') styles['x-measured-contrast-ratio'] = String(d.contrastRatio);
  if (d.expectedContrastRatio) styles['x-required-contrast-ratio'] = d.expectedContrastRatio;
  styles['x-source'] = 'axe check data (no live computed styles available)';
  return styles;
}

/** Parses what ARIA state is visible in the static markup axe supplied. */
function ariaFromHtml(html: string): {
  role: string | null;
  tag: string;
  attributes: Record<string, string>;
  accessibleName: string | null;
  disabled: boolean;
  ariaHidden: boolean;
  focusable: boolean;
  tabIndex: number | null;
} {
  const tagM = /^<\s*([a-z0-9-]+)/i.exec(html);
  const tag = tagM ? tagM[1].toLowerCase() : '';
  const attributes: Record<string, string> = {};
  const attrRe = /\s([a-z-]+)(?:\s*=\s*("([^"]*)"|'([^']*)'))?/gi;
  const keep = ['role', 'alt', 'title', 'type', 'disabled', 'readonly', 'required', 'tabindex', 'lang', 'for', 'placeholder', 'hidden', 'contenteditable', 'inert', 'open'];
  let m: RegExpExecArray | null;
  const head = html.slice(0, html.indexOf('>') + 1 || html.length);
  while ((m = attrRe.exec(head)) !== null) {
    const name = m[1].toLowerCase();
    if (name.startsWith('aria-') || keep.includes(name)) {
      attributes[name] = (m[3] ?? m[4] ?? '').slice(0, 200);
    }
  }
  const ti = attributes.tabindex !== undefined ? parseInt(attributes.tabindex, 10) : NaN;
  return {
    role: attributes.role ?? null,
    tag,
    attributes,
    accessibleName: attributes['aria-label'] || attributes.alt || attributes.title || null,
    disabled: 'disabled' in attributes || attributes['aria-disabled'] === 'true',
    ariaHidden: attributes['aria-hidden'] === 'true',
    focusable: !isNaN(ti) && ti >= 0,
    tabIndex: isNaN(ti) ? null : ti,
  };
}

const PARTIAL_REASON =
  'adapted from raw axe output: no live page was available, so geometry, landmark context, ' +
  'the full accessibility tree and ancestor-derived anchors were not captured';

export interface AdaptResult {
  scanId: string;
  file: string;
  pageKey: string;
  violations: number;
  nodes: number;
  redactionConfigured: boolean;
  anchoredNodes: number;
  unanchoredNodes: number;
}

export function adaptAxeResults(
  results: AxeResults,
  meta: AxeMeta,
  opts: AdaptOptions,
  redactor: Redactor,
  sourceName: string
): AdaptResult {
  const url = results.url ?? '';
  const stateLabel = meta.stateLabel ?? '';
  const canonicalPath = canonicalPathFromUrl(url);
  const basePageKey =
    meta.pageKey ??
    (url ? sanitisePageKey(canonicalPath === '/' ? 'root' : canonicalPath) : sanitisePageKey(sourceName));
  const pageKey = stateLabel ? `${basePageKey}__${sanitisePageKey(stateLabel, 24)}` : basePageKey;

  const width = meta.viewportWidth ?? results.testEnvironment?.windowWidth ?? 0;
  const height = meta.viewportHeight ?? results.testEnvironment?.windowHeight ?? 0;
  const vpLabel = meta.viewportLabel ?? viewportLabel(width);
  const theme = meta.theme ?? 'unknown';
  const shardId = meta.shardId ?? opts.defaultShardId;

  let anchoredNodes = 0;
  let unanchoredNodes = 0;

  const violations = (results.violations ?? []).map((v) => {
    const ruleId = String(v.id);
    const tags = (v.tags ?? []).map(String);
    const nodes = (v.nodes ?? []).map((n) => {
      const target = normaliseTarget(n.target);
      const checks = {
        any: (n.any ?? []).map((c) => ({ id: String(c.id), impact: c.impact ?? null, message: String(c.message ?? ''), data: c.data ?? null })),
        all: (n.all ?? []).map((c) => ({ id: String(c.id), impact: c.impact ?? null, message: String(c.message ?? ''), data: c.data ?? null })),
        none: (n.none ?? []).map((c) => ({ id: String(c.id), impact: c.impact ?? null, message: String(c.message ?? ''), data: c.data ?? null })),
      };
      const failureKey = buildFailureKey(checks);

      let html = String(n.html ?? '');
      let truncated = false;
      if (html.length > opts.maxHtmlBytes) {
        html = html.slice(0, opts.maxHtmlBytes);
        truncated = true;
      }
      const red = redactor.apply(html);
      const redSummary = redactor.apply(String(n.failureSummary ?? ''));

      const stableAnchor = anchorFromHtml(red.text, target[target.length - 1]);
      if (stableAnchor) anchoredNodes += 1;
      else unanchoredNodes += 1;

      const styles = stylesFromCheckData(ruleId, n);
      const fingerprint = computeFingerprint({ ruleId, target, stableAnchor, anchorPath: '', failureKey });

      const crop = meta.screenshots?.[fingerprint] ?? meta.screenshots?.[target[target.length - 1]] ?? null;

      return {
        fingerprint,
        target,
        frameChain: target.length > 1 ? target.slice(0, -1) : [],
        html: red.text,
        failureSummary: redSummary.text,
        failureKey,
        checks,
        evidence: {
          depth: 'partial' as const,
          partialReason: PARTIAL_REASON,
          outerHtml: red.text,
          outerHtmlTruncated: truncated,
          contentHash: contentHash(red.text, styles),
          stableAnchor,
          anchorPath: '',
          landmarkChain: [],
          aria: ariaFromHtml(red.text),
          parentAria: null,
          styles,
          geometry: null,
          redactedFields: Array.from(new Set([...red.hits, ...redSummary.hits])).sort(),
        },
        screenshots: { full: meta.fullScreenshot ?? null, crop },
      };
    });

    return {
      ruleId,
      impact: (v.impact ?? null) as 'critical' | 'serious' | 'moderate' | 'minor' | null,
      help: String(v.help ?? ''),
      helpUrl: String(v.helpUrl ?? ''),
      description: String(v.description ?? ''),
      tags,
      wcagCriteria: wcagCriteriaFromTags(tags),
      nodes,
      nodeCountTotal: (v.nodes ?? []).length,
      nodeCountCaptured: nodes.length,
    };
  });

  const scanId = [
    sanitisePageKey(pageKey, 60),
    vpLabel,
    sanitisePageKey(theme, 12),
    sanitisePageKey(shardId, 20),
    String(Date.now()).slice(-6),
  ].join('__');

  const artifact = {
    schemaVersion: 'scan.v1' as const,
    scanId,
    run: {
      buildNumber: opts.buildNumber,
      shardId,
      jobName: opts.jobName,
      nodeName: process.env.NODE_NAME ?? process.env.HOSTNAME ?? 'adapter',
      gitSha: opts.gitSha,
      gitBranch: opts.gitBranch,
      environment: opts.environment,
      regressionType: opts.regressionType,
      startedAt: results.timestamp ?? new Date().toISOString(),
    },
    page: {
      pageKey,
      canonicalPath,
      url,
      urlPath: url.split('?')[0].split('#')[0],
      title: meta.title ?? '',
      viewport: { width, height, label: vpLabel },
      theme,
      locale: meta.locale ?? 'unknown',
      scenarioName: meta.scenarioName ?? sourceName,
      scenarioTags: meta.scenarioTags ?? [],
      featureUri: meta.featureUri ?? sourceName,
      stateLabel,
      capturedAt: results.timestamp ?? new Date().toISOString(),
    },
    // Honest about what the adapter cannot know: it did not settle the page, it was not there.
    settle: {
      domContentLoaded: false,
      networkIdle: false,
      networkIdleTimedOut: false,
      fontsReady: false,
      animationsDisabled: false,
      quietPeriodMs: 0,
      durationMs: 0,
    },
    tooling: {
      axeCore: results.testEngine?.version ?? 'unknown',
      axePlaywright: 'n/a (adapted from raw axe output)',
      playwright: 'unknown',
      scanLayer: 'adapter-1.0.0',
      rulesetProfileVersion: 'external',
      rulesetTags: [],
      disabledRules: [],
    },
    scope: { include: [], exclude: [] },
    violations,
    passCount: (results.passes ?? []).length,
    incompleteCount: (results.incomplete ?? []).length,
    inapplicableCount: (results.inapplicable ?? []).length,
    notScannable: [],
    screenshotBudget: { max: 0, used: 0, skipped: 0 },
    durationMs: 0,
  };

  const dir = path.join(opts.outDir, 'scans');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${scanId}.json`);
  fs.writeFileSync(file, JSON.stringify(artifact, null, 2), 'utf8');

  return {
    scanId,
    file,
    pageKey,
    violations: violations.length,
    nodes: violations.reduce((n, v) => n + v.nodes.length, 0),
    redactionConfigured: redactor.configured,
    anchoredNodes,
    unanchoredNodes,
  };
}

/* ------------------------------ file ingest ------------------------------- */

/** Pulls AxeResults out of whatever wrapper a team happens to have written. */
export function extractResults(doc: unknown): Array<{ results: AxeResults; meta: AxeMeta }> {
  const asMeta = (o: Record<string, unknown>): AxeMeta => {
    const m: AxeMeta = {};
    for (const k of ['pageKey', 'title', 'theme', 'locale', 'viewportLabel', 'scenarioName', 'featureUri', 'stateLabel', 'shardId', 'fullScreenshot'] as const) {
      if (typeof o[k] === 'string') (m as Record<string, unknown>)[k] = o[k];
    }
    for (const k of ['viewportWidth', 'viewportHeight'] as const) {
      if (typeof o[k] === 'number') (m as Record<string, unknown>)[k] = o[k];
    }
    if (Array.isArray(o.scenarioTags)) m.scenarioTags = (o.scenarioTags as unknown[]).map(String);
    if (o.screenshots && typeof o.screenshots === 'object') m.screenshots = o.screenshots as Record<string, string>;
    return m;
  };

  if (Array.isArray(doc)) {
    return doc.flatMap((d) => extractResults(d));
  }
  if (!doc || typeof doc !== 'object') return [];

  const o = doc as Record<string, unknown>;
  if (Array.isArray(o.violations)) {
    return [{ results: o as AxeResults, meta: asMeta(o) }];
  }
  // Common wrappers: { results: AxeResults, ...meta } or { axeResults: ... } or { data: ... }
  for (const key of ['results', 'axeResults', 'axe', 'data', 'report']) {
    const inner = o[key];
    if (inner && typeof inner === 'object') {
      const nested = extractResults(inner);
      if (nested.length) return nested.map((n) => ({ results: n.results, meta: { ...asMeta(o), ...n.meta } }));
    }
  }
  return [];
}

export interface IngestAxeSummary {
  filesRead: number;
  filesSkipped: Array<{ file: string; reason: string }>;
  artifactsWritten: AdaptResult[];
  totalNodes: number;
  anchoredNodes: number;
  unanchoredNodes: number;
  redactionConfigured: boolean;
}

export function ingestAxeDirectory(inputPath: string, opts: AdaptOptions): IngestAxeSummary {
  const redactor = buildRedactor(opts.repoRoot);
  const stat = fs.existsSync(inputPath) ? fs.statSync(inputPath) : null;
  if (!stat) throw new Error(`No such path: ${inputPath}`);

  const files = stat.isDirectory() ? listFiles(inputPath, '.json') : [inputPath];
  const summary: IngestAxeSummary = {
    filesRead: 0,
    filesSkipped: [],
    artifactsWritten: [],
    totalNodes: 0,
    anchoredNodes: 0,
    unanchoredNodes: 0,
    redactionConfigured: redactor.configured,
  };

  for (const file of files) {
    const base = path.basename(file, '.json');
    if (base.endsWith('.meta')) continue;

    let doc: unknown;
    try {
      doc = readJson<unknown>(file);
    } catch (err) {
      summary.filesSkipped.push({ file: path.basename(file), reason: `unreadable JSON: ${(err as Error).message}` });
      continue;
    }

    const found = extractResults(doc);
    if (!found.length) {
      summary.filesSkipped.push({
        file: path.basename(file),
        reason: 'no axe results found (expected a "violations" array, or a wrapper with one under results/axeResults/axe/data/report)',
      });
      continue;
    }

    // Optional sidecar: <name>.meta.json or <name>.meta.yaml next to the results.
    let sidecar: AxeMeta = {};
    for (const ext of ['.meta.json', '.meta.yaml', '.meta.yml']) {
      const candidate = path.join(path.dirname(file), `${base}${ext}`);
      if (fs.existsSync(candidate)) {
        try {
          const raw = fs.readFileSync(candidate, 'utf8');
          sidecar = (ext === '.meta.json' ? JSON.parse(raw) : parseYaml(raw)) as AxeMeta;
        } catch (err) {
          log.warn(`sidecar ${path.basename(candidate)} ignored: ${(err as Error).message}`);
        }
        break;
      }
    }

    summary.filesRead += 1;
    for (const { results, meta } of found) {
      const merged: AxeMeta = { ...sidecar, ...meta };
      const r = adaptAxeResults(results, merged, opts, redactor, base);
      summary.artifactsWritten.push(r);
      summary.totalNodes += r.nodes;
      summary.anchoredNodes += r.anchoredNodes;
      summary.unanchoredNodes += r.unanchoredNodes;
    }
  }

  return summary;
}
