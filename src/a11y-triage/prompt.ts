import * as fs from 'fs';
import * as path from 'path';
import type { FindingGroup } from './ingest.js';
import { sha256 } from './util.js';

/**
 * Prompt loading and user-message construction.
 *
 * The prompt is a versioned file in the repository, not a string literal, for two
 * reasons: the version id goes into every verdict and every evidence pack, and a change
 * to it has to be reviewable as a diff by the accessibility SME who owns the rubric.
 */

export interface LoadedPrompt {
  version: string;
  hash: string;
  text: string;
  file: string;
}

export function loadSystemPrompt(repoRoot: string, version = 'v1'): LoadedPrompt {
  const file = path.join(repoRoot, 'a11y', 'prompts', `triage.system.${version}.md`);
  if (!fs.existsSync(file)) {
    throw new Error(`Triage prompt not found at ${file}. The prompt is required and is never defaulted.`);
  }
  const raw = fs.readFileSync(file, 'utf8');

  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  let declaredVersion = version;
  let body = raw;
  if (fm) {
    body = raw.slice(fm[0].length);
    const m = /promptVersion:\s*(\S+)/.exec(fm[1]);
    if (m) declaredVersion = m[1];
  }

  return { version: declaredVersion, hash: sha256(body).slice(0, 16), text: body.trim(), file };
}

function fmtStyles(styles: Record<string, string>): string {
  const keys = Object.keys(styles).sort();
  if (!keys.length) return '  (none captured)';
  return keys.map((k) => `  ${k}: ${styles[k] || '(empty)'}`).join('\n');
}

function fmtAria(label: string, aria: FindingGroup['representative']['node']['evidence']['aria'] | null): string {
  if (!aria) return `${label}: (none)`;
  const attrs = Object.keys(aria.attributes).sort().map((k) => `${k}="${aria.attributes[k]}"`).join(' ');
  return [
    `${label}:`,
    `  tag: ${aria.tag}`,
    `  role: ${aria.role ?? '(none)'}`,
    `  accessible name: ${aria.accessibleName === null ? '(none)' : JSON.stringify(aria.accessibleName)}`,
    `  disabled: ${aria.disabled}   aria-hidden: ${aria.ariaHidden}   focusable: ${aria.focusable}   tabindex: ${aria.tabIndex ?? '(none)'}`,
    `  attributes: ${attrs || '(none)'}`,
  ].join('\n');
}

function fmtChecks(node: FindingGroup['representative']['node']): string {
  const lines: string[] = [];
  const push = (kind: string, list: typeof node.checks.any): void => {
    for (const c of list) {
      lines.push(`  [${kind}] ${c.id}: ${c.message}`);
      if (c.data !== null && c.data !== undefined) {
        const json = JSON.stringify(c.data);
        lines.push(`      data: ${json.length > 900 ? `${json.slice(0, 900)}...(truncated)` : json}`);
      }
    }
  };
  push('any', node.checks.any);
  push('all', node.checks.all);
  push('none', node.checks.none);
  return lines.length ? lines.join('\n') : '  (no check detail supplied by axe)';
}

export function buildUserMessage(group: FindingGroup, imageAttached: boolean): string {
  const node = group.representative.node;
  const scan = group.representative.scan;
  const ev = node.evidence;

  const pages = Array.from(new Set(group.occurrences.map((o) => o.pageKey)));
  const viewports = Array.from(new Set(group.occurrences.map((o) => o.viewport)));
  const themes = Array.from(new Set(group.occurrences.map((o) => o.theme)));

  const landmark = ev.landmarkChain.length
    ? [ev.aria.tag, ...ev.landmarkChain.map((l) => `${l.tag}${l.role ? `[role=${l.role}]` : ''}${l.label ? `[label="${l.label}"]` : ''}`)].join(' -> ')
    : `${ev.aria.tag} -> (no landmark ancestor found)`;

  const geo = ev.geometry
    ? `${ev.geometry.width}x${ev.geometry.height} at (${ev.geometry.x},${ev.geometry.y}); visible: ${ev.geometry.visible}; in viewport: ${ev.geometry.inViewport}`
    : '(not measurable)';

  return [
    '# Finding',
    `rule: ${group.ruleId}`,
    `axe impact: ${group.axeImpact ?? '(none reported)'}`,
    `axe help: ${group.help}`,
    `axe description: ${group.description}`,
    `criteria mapped from axe tags: ${group.wcagCriteriaFromAxe.join(', ') || '(none - may be best-practice only)'}`,
    `reference: ${group.helpUrl}`,
    '',
    '# Where it occurs',
    `occurrences: ${group.occurrences.length} across ${pages.length} page state(s)`,
    `page keys: ${pages.slice(0, 12).join(', ')}${pages.length > 12 ? ` (+${pages.length - 12} more)` : ''}`,
    `viewports: ${viewports.join(', ')}    themes: ${themes.join(', ')}`,
    `example url: ${scan.page.url}`,
    `example scenario: ${scan.page.scenarioName}`,
    node.frameChain.length ? `frame chain: ${node.frameChain.join(' >> ')} (this node is inside an embedded frame)` : 'frame chain: (top-level document)',
    '',
    '# axe check detail',
    fmtChecks(node),
    `failed check ids: ${node.failureKey || '(none)'}`,
    `axe failure summary: ${node.failureSummary.replace(/\n/g, ' | ') || '(none)'}`,
    '',
    '# Offending markup (redacted; may be truncated)',
    '```html',
    ev.outerHtml || node.html || '(markup unavailable)',
    '```',
    ev.outerHtmlTruncated ? 'NOTE: markup was truncated at the capture limit.' : '',
    '',
    '# ARIA and state',
    fmtAria('node', ev.aria),
    fmtAria('parent', ev.parentAria),
    '',
    '# Landmark context',
    `  ${landmark}`,
    '',
    '# Computed styles at scan time',
    fmtStyles(ev.styles),
    '',
    '# Geometry',
    `  ${geo}`,
    '',
    '# Evidence completeness',
    `  depth: ${ev.depth}${ev.partialReason ? ` (${ev.partialReason})` : ''}`,
    `  stable anchor: ${ev.stableAnchor ?? '(none found - identity falls back to the raw selector)'}`,
    `  screenshot attached to this request: ${imageAttached ? 'yes' : 'no'}`,
    `  redacted fields present: ${ev.redactedFields.length ? ev.redactedFields.join(', ') : 'none'}`,
    `  page settled: domContentLoaded=${scan.settle.domContentLoaded} networkIdle=${scan.settle.networkIdle} fontsReady=${scan.settle.fontsReady}`,
    '',
    ev.depth === 'partial'
      ? 'The evidence above is incomplete. Unless the finding is decidable from what is present, return NEEDS_HUMAN.'
      : '',
    !imageAttached && ['color-contrast', 'color-contrast-enhanced', 'link-in-text-block'].includes(group.ruleId)
      ? 'No image was attached for a visually-determined rule. Do not return FALSE_POSITIVE on the basis of appearance you cannot see.'
      : '',
    '',
    'Decide the verdict and call record_verdict exactly once.',
  ]
    .filter((l) => l !== '')
    .join('\n');
}
