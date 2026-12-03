/**
 * Page identity (what counts as "the same page").
 *
 * Scenario-driven suites visit the same page from many directions, and a regression suite
 * will hit /application/12345, /application/67890 and /application/00042 as three URLs
 * that are one page for accessibility purposes. Without normalisation, page-level dedupe
 * would still scan each of them, and the report would list thousands of "pages".
 *
 * Two mechanisms, patterns first:
 *   1. routePatterns  - explicit, e.g. '/application/:id/documents'. Exact and readable.
 *   2. collapseIdSegments - heuristic: any path segment that looks like an identifier
 *      becomes ':id'.
 *
 * Normalisation is deliberately conservative. Collapsing too eagerly merges genuinely
 * different pages and silently drops coverage, which is worse than scanning one page
 * twice. Anything ambiguous is left alone.
 */

export interface PageIdentityConfig {
  collapseIdSegments: boolean;
  routePatterns: string[];
  ignoreQuery: boolean;
  ignoreFragment: boolean;
  stripTrailingSlash: boolean;
  /** Query parameters that DO change the page, e.g. ['tab', 'step', 'view']. */
  significantQueryParams: string[];
}

export const DEFAULT_PAGE_IDENTITY: PageIdentityConfig = {
  collapseIdSegments: true,
  routePatterns: [],
  ignoreQuery: true,
  ignoreFragment: true,
  stripTrailingSlash: true,
  significantQueryParams: [],
};

const ID_PATTERNS: RegExp[] = [
  /^\d+$/,                                                              // 12345
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,    // uuid
  /^[0-9a-f]{16,}$/i,                                                   // long hex / mongo id
  /^[0-9A-HJKMNP-TV-Z]{26}$/,                                           // ulid
  /^\d{4}-\d{2}-\d{2}$/,                                                // 2026-03-14
  /^[A-Za-z]{1,6}[-_]?\d{4,}$/,                                         // APP-2024001, CASE12345
  /^(?=(?:[^0-9]*\d){6,})[A-Za-z0-9_-]{6,}$/,                           // 6+ digits anywhere
];

export function looksLikeIdentifier(segment: string): boolean {
  if (!segment) return false;
  if (segment.includes('@')) return true; // an email in the path
  return ID_PATTERNS.some((re) => re.test(segment));
}

/** Compiles '/application/:id/documents' into a matcher that returns the pattern itself. */
function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':')) return '[^/]+';
      if (seg === '*') return '[^/]*';
      if (seg === '**') return '.*';
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return new RegExp(`^${escaped}/?$`);
}

let compiledPatterns: Array<{ pattern: string; re: RegExp }> | null = null;
let compiledFor: string[] | null = null;

function patterns(cfg: PageIdentityConfig): Array<{ pattern: string; re: RegExp }> {
  if (!compiledPatterns || compiledFor !== cfg.routePatterns) {
    compiledPatterns = cfg.routePatterns.map((p) => ({ pattern: p, re: patternToRegExp(p) }));
    compiledFor = cfg.routePatterns;
  }
  return compiledPatterns;
}

export interface CanonicalPath {
  path: string;
  /** How it was derived, so the report can explain itself. */
  source: 'route-pattern' | 'collapsed' | 'literal' | 'non-url';
  /** Segments that were collapsed, for the coverage report. */
  collapsed: string[];
}

export function canonicalPagePath(url: string, cfg: PageIdentityConfig = DEFAULT_PAGE_IDENTITY): CanonicalPath {
  let pathname: string;
  let search = '';
  try {
    const u = new URL(url);
    pathname = u.pathname || '/';
    search = u.search;
  } catch {
    return { path: url.slice(0, 120), source: 'non-url', collapsed: [] };
  }

  if (cfg.stripTrailingSlash && pathname.length > 1) pathname = pathname.replace(/\/+$/, '') || '/';

  // Significant query params join the identity, so ?tab=documents is its own page.
  let suffix = '';
  if (!cfg.ignoreQuery || cfg.significantQueryParams.length) {
    try {
      const params = new URLSearchParams(search);
      const keep = cfg.ignoreQuery ? cfg.significantQueryParams : Array.from(params.keys()).sort();
      const parts: string[] = [];
      for (const key of keep) {
        const value = params.get(key);
        if (value !== null) parts.push(`${key}=${value}`);
      }
      if (parts.length) suffix = `?${parts.sort().join('&')}`;
    } catch {
      /* malformed query */
    }
  }

  const match = patterns(cfg).find((p) => p.re.test(pathname));
  if (match) return { path: `${match.pattern}${suffix}`, source: 'route-pattern', collapsed: [] };

  if (!cfg.collapseIdSegments) {
    return { path: `${pathname}${suffix}`, source: 'literal', collapsed: [] };
  }

  const collapsed: string[] = [];
  const segments = pathname.split('/').map((seg) => {
    if (looksLikeIdentifier(seg)) {
      collapsed.push(seg);
      return ':id';
    }
    return seg;
  });

  const out = segments.join('/') || '/';
  return {
    path: `${out}${suffix}`,
    source: collapsed.length ? 'collapsed' : 'literal',
    collapsed,
  };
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

/**
 * The page key used everywhere: artifact names, the coverage ledger, the report.
 * stateLabel is part of the key on purpose - a deliberately declared state (modal open,
 * wizard step 3) is a distinct page for coverage, so page-level dedupe never collapses
 * states a feature author went out of their way to name.
 */
export function canonicalPageKey(
  url: string,
  stateLabel: string,
  cfg: PageIdentityConfig = DEFAULT_PAGE_IDENTITY
): { pageKey: string; canonical: CanonicalPath } {
  const canonical = canonicalPagePath(url, cfg);
  const base = sanitisePageKey(canonical.path === '/' ? 'root' : canonical.path);
  const pageKey = stateLabel ? `${base}__${sanitisePageKey(stateLabel, 24)}` : base;
  return { pageKey, canonical };
}
