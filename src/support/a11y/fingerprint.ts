import { createHash } from 'crypto';
import type { CheckDatum } from './types.js';

/**
 * Violation identity (S1.6).
 *
 * fingerprint = sha256( ruleId | anchoredSelector | stableAnchor | failureKey )[0:16]
 *
 * Design notes, because the trade-offs here are load-bearing:
 *
 *  - The fingerprint must NOT include measured values (contrast ratios, colour values).
 *    If it did, nudging a colour from 2.5:1 to 3.0:1 - still failing - would mint a new
 *    identity and orphan the Jira ticket. Measured values live in contentHash instead,
 *    which drives cache invalidation only.
 *
 *  - failureKey is the sorted list of failed CHECK ids, not axe's human failureSummary.
 *    Check ids are stable across axe patch releases; the prose is not.
 *
 *  - The selector is anchored to the nearest ancestor carrying a stable identifier, so
 *    inserting a sibling above the node does not change its identity. Volatile
 *    framework-generated ids are rejected as anchors.
 */

const VOLATILE_ID_PATTERNS: RegExp[] = [
  /\d{4,}/,
  /^[0-9a-f]{8}-[0-9a-f]{4}-/i,
  /^:r[0-9a-z]+:$/i,
  /^(mui|radix|headlessui|ember|react-aria|ui-id|cdk|ng-|aria-auto)/i,
  /^[a-z]?[0-9a-f]{10,}$/i,
];

export function isVolatileIdentifier(value: string | null | undefined): boolean {
  if (!value) return true;
  const v = value.trim();
  if (!v) return true;
  return VOLATILE_ID_PATTERNS.some((re) => re.test(v));
}

export function sha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * Normalises markup before hashing so that insignificant differences - whitespace runs,
 * attribute order, framework-generated ids - do not churn the content hash.
 */
export function normaliseHtml(html: string): string {
  return html
    .replace(/\s+/g, ' ')
    .replace(/\s(id|for|aria-labelledby|aria-describedby|aria-controls|aria-owns)="[^"]*"/gi, (m, attr) => ` ${attr}="*"`)
    .replace(/\s(data-reactid|data-v-[0-9a-f]+|data-svelte-h)="[^"]*"/gi, '')
    .replace(/>\s+</g, '><')
    .trim()
    .toLowerCase();
}

export function contentHash(outerHtml: string, styles: Record<string, string>): string {
  const styleKey = Object.keys(styles)
    .sort()
    .map((k) => `${k}:${styles[k]}`)
    .join(';');
  return sha256(`${normaliseHtml(outerHtml)}||${styleKey}`).slice(0, 32);
}

/**
 * Strips positional noise from a raw axe selector so it can act as a fallback when no
 * stable ancestor exists. Keeps structure, drops exact child indices beyond the leaf.
 */
export function normaliseSelector(target: string): string {
  return target
    .split(/\s*>\s*|\s+/)
    .map((seg) =>
      seg
        .replace(/:nth-child\((\d+)\)/g, ':nth-child(n)')
        .replace(/:nth-of-type\((\d+)\)/g, ':nth-of-type(n)')
        .replace(/\[id="[^"]*"\]/g, '[id]')
        .toLowerCase()
    )
    .join('>');
}

export function buildFailureKey(checks: { any: CheckDatum[]; all: CheckDatum[]; none: CheckDatum[] }): string {
  const ids = [
    ...checks.any.map((c) => c.id),
    ...checks.all.map((c) => c.id),
    ...checks.none.map((c) => c.id),
  ];
  return Array.from(new Set(ids)).sort().join(',');
}

export interface FingerprintInput {
  ruleId: string;
  /** Raw axe target selectors. Last entry is the in-document selector. */
  target: string[];
  /** Stable ancestor key discovered in the browser, e.g. 'testid=login-submit'. */
  stableAnchor: string | null;
  /** Path from the stable anchor down to the node, e.g. 'div:nth-of-type(2)>span'. */
  anchorPath: string;
  failureKey: string;
}

export function computeFingerprint(input: FingerprintInput): string {
  const leafSelector = input.target.length ? input.target[input.target.length - 1] : '';
  // When a stable anchor exists, identity rides on anchor + short path and the raw
  // selector is ignored entirely. That is what makes it survive sibling churn.
  const selectorPart = input.stableAnchor
    ? `${input.stableAnchor}>>${input.anchorPath.toLowerCase()}`
    : normaliseSelector(leafSelector);

  // Frame depth matters: the same selector inside a different frame is a different node.
  const framePart = input.target.length > 1 ? input.target.slice(0, -1).map(normaliseSelector).join('|') : '';

  return sha256([input.ruleId, selectorPart, framePart, input.failureKey].join('|')).slice(0, 16);
}
