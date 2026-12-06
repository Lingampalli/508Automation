import type { Frame, Page } from '@playwright/test';
import { contentHash } from './fingerprint.js';
import { redactHtml, redactText } from './redact.js';
import type { AriaSnapshot, LandmarkStep, NodeEvidence, NodeGeometry, StyleProbe } from './types.js';

/**
 * Deep evidence capture (S1.4).
 *
 * A rule id and a CSS selector are not enough for anyone - human or model - to decide
 * whether a finding is real. This collects the surrounding markup, the ARIA state, the
 * landmark context, the computed styles that the specific rule depends on, and the
 * geometry, all at the moment of failure.
 *
 * Everything in here runs in the browser in one round trip per node, because a chatty
 * implementation across 200 nodes is how an accessibility stage ends up adding minutes
 * to every build.
 */

interface RawCapture {
  outerHtml: string;
  outerHtmlTruncated: boolean;
  stableAnchor: string | null;
  anchorPath: string;
  landmarkChain: LandmarkStep[];
  aria: AriaSnapshot;
  parentAria: AriaSnapshot | null;
  styles: StyleProbe;
  geometry: NodeGeometry | null;
}

/* The browser-side payload. Kept as one function so it serialises cleanly. */
function browserCapture(args: { selector: string; styleProps: string[]; maxHtmlBytes: number }): RawCapture | null {
  const { selector, styleProps, maxHtmlBytes } = args;

  let el: Element | null = null;
  try {
    el = document.querySelector(selector);
  } catch {
    return null;
  }
  if (!el) return null;

  const VOLATILE: RegExp[] = [
    /\d{4,}/,
    /^[0-9a-f]{8}-[0-9a-f]{4}-/i,
    /^:r[0-9a-z]+:$/i,
    /^(mui|radix|headlessui|ember|react-aria|ui-id|cdk|ng-|aria-auto)/i,
    /^[a-z]?[0-9a-f]{10,}$/i,
  ];
  const isVolatile = (v: string | null): boolean => {
    if (!v) return true;
    const t = v.trim();
    if (!t) return true;
    for (let i = 0; i < VOLATILE.length; i += 1) if (VOLATILE[i].test(t)) return true;
    return false;
  };

  const LANDMARK_TAGS = ['main', 'nav', 'header', 'footer', 'aside', 'form', 'section'];
  const LANDMARK_ROLES = ['main', 'navigation', 'banner', 'contentinfo', 'complementary', 'form', 'search', 'region'];
  const FOCUSABLE_TAGS = ['a', 'button', 'input', 'select', 'textarea', 'summary', 'audio', 'video', 'details'];

  const stableKey = (node: Element): string | null => {
    const dt =
      node.getAttribute('data-testid') ||
      node.getAttribute('data-test-id') ||
      node.getAttribute('data-test') ||
      node.getAttribute('data-qa');
    if (dt && dt.trim()) return 'testid=' + dt.trim().slice(0, 80);
    const id = node.getAttribute('id');
    if (!isVolatile(id)) return 'id=' + (id as string).trim().slice(0, 80);
    const nm = node.getAttribute('name');
    if (!isVolatile(nm)) return 'name=' + (nm as string).trim().slice(0, 80);
    const al = node.getAttribute('aria-label');
    if (al && al.trim()) return 'arialabel=' + al.trim().slice(0, 60);
    const tag = node.tagName.toLowerCase();
    if (LANDMARK_TAGS.indexOf(tag) >= 0 && tag !== 'section' && tag !== 'form') return 'tag=' + tag;
    const role = node.getAttribute('role');
    if (role && LANDMARK_ROLES.indexOf(role) >= 0) return 'role=' + role;
    return null;
  };

  const seg = (node: Element): string => {
    const tag = node.tagName.toLowerCase();
    const parent = node.parentElement;
    if (!parent) return tag;
    let idx = 1;
    for (let i = 0; i < parent.children.length; i += 1) {
      const c = parent.children[i];
      if (c === node) break;
      if (c.tagName === node.tagName) idx += 1;
    }
    return tag + ':nth-of-type(' + idx + ')';
  };

  // Walk up looking for a stable anchor, collecting the path we travelled.
  let anchorKey: string | null = stableKey(el);
  const path: Element[] = [];
  if (!anchorKey) {
    let cur: Element | null = el;
    let hops = 0;
    while (cur && hops < 14) {
      path.push(cur);
      const parent: Element | null = cur.parentElement;
      if (!parent) break;
      const key = stableKey(parent);
      if (key) {
        anchorKey = key;
        break;
      }
      cur = parent;
      hops += 1;
    }
  }
  const anchorPath = path.slice().reverse().map(seg).join('>');

  // Landmark context.
  const landmarkChain: LandmarkStep[] = [];
  let p: Element | null = el;
  while (p && landmarkChain.length < 6) {
    const tag = p.tagName.toLowerCase();
    const role = p.getAttribute('role');
    if (LANDMARK_TAGS.indexOf(tag) >= 0 || (role && LANDMARK_ROLES.indexOf(role) >= 0)) {
      let label = p.getAttribute('aria-label');
      if (!label) {
        const lb = p.getAttribute('aria-labelledby');
        if (lb) {
          const ref = document.getElementById(lb.split(/\s+/)[0]);
          label = ref ? (ref.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80) : null;
        }
      }
      landmarkChain.push({ tag, role: role || null, label: label || null });
    }
    p = p.parentElement;
  }

  const ariaOf = (node: Element | null): AriaSnapshot | null => {
    if (!node) return null;
    const keep = [
      'role',
      'alt',
      'title',
      'type',
      'disabled',
      'readonly',
      'required',
      'tabindex',
      'lang',
      'for',
      'placeholder',
      'hidden',
      'contenteditable',
      'inert',
      'open',
    ];
    const attributes: Record<string, string> = {};
    for (let i = 0; i < node.attributes.length; i += 1) {
      const a = node.attributes[i];
      if (a.name.indexOf('aria-') === 0 || keep.indexOf(a.name) >= 0) {
        attributes[a.name] = (a.value || '').slice(0, 200);
      }
    }

    let accessibleName: string | null = node.getAttribute('aria-label');
    if (!accessibleName) {
      const lb = node.getAttribute('aria-labelledby');
      if (lb) {
        const parts = lb.split(/\s+/).map((id) => {
          const n = document.getElementById(id);
          return n ? n.textContent || '' : '';
        });
        const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
        accessibleName = joined || null;
      }
    }
    if (!accessibleName && node.tagName.toLowerCase() === 'img') accessibleName = node.getAttribute('alt');
    if (!accessibleName) {
      // Only derive a name from text content for elements that have no element children.
      // A container's textContent is not its accessible name, and treating it as one both
      // misleads the triage model and drags unrelated page data into the artifact.
      const hasElementChildren = node.children && node.children.length > 0;
      if (!hasElementChildren) {
        const t = (node.textContent || '').replace(/\s+/g, ' ').trim();
        accessibleName = t ? t.slice(0, 120) : null;
      }
    }

    const tiAttr = node.getAttribute('tabindex');
    const ti = tiAttr === null ? null : parseInt(tiAttr, 10);
    const tag = node.tagName.toLowerCase();
    const focusable =
      (ti !== null && !isNaN(ti) && ti >= 0) ||
      (FOCUSABLE_TAGS.indexOf(tag) >= 0 && !node.hasAttribute('disabled')) ||
      (node as HTMLElement).isContentEditable === true;

    return {
      role: node.getAttribute('role'),
      tag,
      attributes,
      accessibleName,
      disabled: node.hasAttribute('disabled') || node.getAttribute('aria-disabled') === 'true',
      ariaHidden: node.getAttribute('aria-hidden') === 'true' || Boolean(node.closest('[aria-hidden="true"]')),
      focusable,
      tabIndex: ti !== null && !isNaN(ti) ? ti : null,
    };
  };

  // Computed styles, plus the resolved backdrop - which is what contrast triage actually
  // needs when axe measured against a transparent background.
  const cs = window.getComputedStyle(el);
  const styles: StyleProbe = {};
  for (let i = 0; i < styleProps.length; i += 1) {
    const prop = styleProps[i];
    try {
      styles[prop] = cs.getPropertyValue(prop);
    } catch {
      /* unsupported property */
    }
  }
  const isTransparent = (c: string): boolean => !c || c === 'transparent' || /rgba\(\s*0,\s*0,\s*0,\s*0\s*\)/.test(c);
  let bgNode: Element | null = el;
  let effectiveBg = '';
  while (bgNode) {
    const c = window.getComputedStyle(bgNode).backgroundColor;
    if (!isTransparent(c)) {
      effectiveBg = c;
      break;
    }
    bgNode = bgNode.parentElement;
  }
  styles['x-effective-background-color'] = effectiveBg;
  styles['x-has-background-image'] = String(window.getComputedStyle(el).backgroundImage !== 'none');

  const rect = el.getBoundingClientRect();
  const geometry: NodeGeometry = {
    x: Math.round(rect.x + window.scrollX),
    y: Math.round(rect.y + window.scrollY),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
    inViewport: rect.top < window.innerHeight && rect.bottom > 0 && rect.left < window.innerWidth && rect.right > 0,
    visible:
      (rect.width > 0 || rect.height > 0) &&
      cs.visibility !== 'hidden' &&
      cs.display !== 'none' &&
      parseFloat(cs.opacity || '1') > 0,
  };

  let outerHtml = el.outerHTML || '';
  let outerHtmlTruncated = false;
  if (outerHtml.length > maxHtmlBytes) {
    outerHtml = outerHtml.slice(0, maxHtmlBytes);
    outerHtmlTruncated = true;
  }

  return {
    outerHtml,
    outerHtmlTruncated,
    stableAnchor: anchorKey,
    anchorPath,
    landmarkChain,
    aria: ariaOf(el) as AriaSnapshot,
    parentAria: ariaOf(el.parentElement),
    styles,
    geometry,
  };
}

/**
 * Locates the document that owns an axe target. axe reports a multi-entry target array
 * when the node lives inside a frame; we resolve that to a real Playwright Frame so the
 * evidence is full rather than partial wherever we can reach it.
 */
async function resolveHost(page: Page, target: string[]): Promise<{ host: Page | Frame; leaf: string; partialReason?: string }> {
  const leaf = target[target.length - 1];
  if (target.length <= 1) return { host: page, leaf };

  const frames = page.frames();
  const matches: Frame[] = [];
  for (const frame of frames) {
    if (frame === page.mainFrame()) continue;
    try {
      const found = await frame.evaluate((sel: string) => {
        try {
          return Boolean(document.querySelector(sel));
        } catch {
          return false;
        }
      }, leaf);
      if (found) matches.push(frame);
    } catch {
      /* cross-origin or detached; skip */
    }
  }

  if (matches.length === 1) return { host: matches[0], leaf };
  if (matches.length === 0) {
    return { host: page, leaf, partialReason: 'node is inside a frame this session could not evaluate in' };
  }
  return { host: matches[0], leaf, partialReason: `selector matched ${matches.length} frames; used the first` };
}

export async function captureNodeEvidence(
  page: Page,
  target: string[],
  styleProps: string[],
  maxHtmlBytes: number
): Promise<NodeEvidence> {
  const fallback = (reason: string): NodeEvidence => ({
    depth: 'partial',
    partialReason: reason,
    outerHtml: '',
    outerHtmlTruncated: false,
    contentHash: '',
    stableAnchor: null,
    anchorPath: '',
    landmarkChain: [],
    aria: { role: null, tag: '', attributes: {}, accessibleName: null, disabled: false, ariaHidden: false, focusable: false, tabIndex: null },
    parentAria: null,
    styles: {},
    geometry: null,
    redactedFields: [],
  });

  let host: Page | Frame;
  let leaf: string;
  let partialReason: string | undefined;
  try {
    const resolved = await resolveHost(page, target);
    host = resolved.host;
    leaf = resolved.leaf;
    partialReason = resolved.partialReason;
  } catch (err) {
    return fallback(`frame resolution failed: ${(err as Error).message}`);
  }

  let raw: RawCapture | null;
  try {
    raw = await host.evaluate(browserCapture, { selector: leaf, styleProps, maxHtmlBytes });
  } catch (err) {
    return fallback(`evidence capture threw: ${(err as Error).message}`);
  }
  if (!raw) return fallback(`selector did not resolve at capture time: ${leaf}`);

  const { html, redacted } = redactHtml(raw.outerHtml);

  // Defence in depth: every string that reaches the artifact is redacted, not just markup.
  const hits = new Set<string>(redacted);
  const take = (s: string | null): string | null => {
    if (s === null) return null;
    const r = redactText(s);
    for (const h of r.redacted) hits.add(h);
    return r.text;
  };
  const sanitiseAria = (a: AriaSnapshot | null): AriaSnapshot | null => {
    if (!a) return null;
    const attributes: Record<string, string> = {};
    for (const k of Object.keys(a.attributes)) attributes[k] = take(a.attributes[k]) ?? '';
    return { ...a, attributes, accessibleName: take(a.accessibleName) };
  };

  return {
    depth: partialReason ? 'partial' : 'full',
    // Spread rather than assign undefined, so the shape stays valid under
    // exactOptionalPropertyTypes: an absent optional field is not the same type as one
    // explicitly set to undefined.
    ...(partialReason ? { partialReason } : {}),
    outerHtml: html,
    outerHtmlTruncated: raw.outerHtmlTruncated,
    contentHash: contentHash(html, raw.styles),
    stableAnchor: take(raw.stableAnchor),
    anchorPath: raw.anchorPath,
    landmarkChain: raw.landmarkChain.map((l) => ({ ...l, label: take(l.label) })),
    aria: sanitiseAria(raw.aria) as AriaSnapshot,
    parentAria: sanitiseAria(raw.parentAria),
    styles: raw.styles,
    geometry: raw.geometry,
    redactedFields: Array.from(hits).sort(),
  };
}
