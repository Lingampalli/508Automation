import { createHash } from 'crypto';

/**
 * Identity algorithms, owned by the triage module.
 *
 * These are deliberately duplicated from the scan layer rather than imported, because the
 * triage module has to stand alone: a team that already has its own axe-core integration
 * should be able to take this module and nothing else. `test/fingerprint-parity.test.js`
 * asserts the two implementations agree on the same inputs, so the duplication cannot
 * drift silently.
 *
 * Why identity matters here: the fingerprint is what deduplicates findings across pages,
 * keys the verdict cache, keys suppressions and keys Jira issues. If it changes, every one
 * of those links breaks. So it must be computed the same way no matter which front end
 * produced the scan.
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

export function normaliseHtml(html: string): string {
  return html
    .replace(/\s+/g, ' ')
    .replace(/\s(id|for|aria-labelledby|aria-describedby|aria-controls|aria-owns)="[^"]*"/gi, (_m, attr: string) => ` ${attr}="*"`)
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

export function buildFailureKey(checks: {
  any?: Array<{ id: string }>;
  all?: Array<{ id: string }>;
  none?: Array<{ id: string }>;
}): string {
  const ids = [
    ...(checks.any ?? []).map((c) => c.id),
    ...(checks.all ?? []).map((c) => c.id),
    ...(checks.none ?? []).map((c) => c.id),
  ];
  return Array.from(new Set(ids)).sort().join(',');
}

export interface FingerprintInput {
  ruleId: string;
  target: string[];
  stableAnchor: string | null;
  anchorPath: string;
  failureKey: string;
}

export function computeFingerprint(input: FingerprintInput): string {
  const leafSelector = input.target.length ? input.target[input.target.length - 1] : '';
  const selectorPart = input.stableAnchor
    ? `${input.stableAnchor}>>${input.anchorPath.toLowerCase()}`
    : normaliseSelector(leafSelector);
  const framePart = input.target.length > 1 ? input.target.slice(0, -1).map(normaliseSelector).join('|') : '';
  return sha256([input.ruleId, selectorPart, framePart, input.failureKey].join('|')).slice(0, 16);
}

/**
 * Recovers a stable anchor from the markup axe gives us.
 *
 * The scan layer finds an anchor by walking UP the live DOM. From a static html string we
 * can only inspect the element itself — so this matches the scan layer exactly when the
 * offending element carries its own identifier, and returns null when an ancestor walk
 * would have been needed. That difference is stated in the docs, because it is the one
 * place adapter-produced fingerprints can differ from scan-layer ones.
 */
export function anchorFromHtml(html: string, target?: string): string | null {
  const attr = (name: string): string | null => {
    const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(html);
    return m ? (m[2] ?? m[3] ?? '').trim() || null : null;
  };

  const testid = attr('data-testid') || attr('data-test-id') || attr('data-test') || attr('data-qa');
  if (testid) return `testid=${testid.slice(0, 80)}`;

  const id = attr('id');
  if (id && !isVolatileIdentifier(id)) return `id=${id.slice(0, 80)}`;

  const name = attr('name');
  if (name && !isVolatileIdentifier(name)) return `name=${name.slice(0, 80)}`;

  const ariaLabel = attr('aria-label');
  if (ariaLabel) return `arialabel=${ariaLabel.slice(0, 60)}`;

  // axe's own selector often carries the identifier even when the truncated html does not.
  if (target) {
    const sel = /\[data-testid="([^"]+)"\]/i.exec(target);
    if (sel) return `testid=${sel[1].slice(0, 80)}`;
  }

  const tag = /^<\s*([a-z0-9-]+)/i.exec(html);
  if (tag) {
    const t = tag[1].toLowerCase();
    if (['main', 'nav', 'header', 'footer', 'aside'].includes(t)) return `tag=${t}`;
  }
  return null;
}

/** Collapses identifier-like path segments so /application/12345 and /67890 are one page. */
const PATH_ID_PATTERNS: RegExp[] = [
  /^\d+$/,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{16,}$/i,
  /^[0-9A-HJKMNP-TV-Z]{26}$/,
  /^\d{4}-\d{2}-\d{2}$/,
  /^[A-Za-z]{1,6}[-_]?\d{4,}$/,
  /^(?=(?:[^0-9]*\d){6,})[A-Za-z0-9_-]{6,}$/,
];

export function canonicalPathFromUrl(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url).pathname || '/';
  } catch {
    return url.slice(0, 120);
  }
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '') || '/';
  const segments = pathname.split('/').map((seg) => {
    if (!seg) return seg;
    if (seg.includes('@')) return ':id';
    return PATH_ID_PATTERNS.some((re) => re.test(seg)) ? ':id' : seg;
  });
  return segments.join('/') || '/';
}

export function sanitisePageKey(input: string, max = 72): string {
  const cleaned = input
    .replace(/^https?:\/\//, '')
    .replace(/[^a-zA-Z0-9._:-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
  return (cleaned || 'root').slice(0, max);
}
