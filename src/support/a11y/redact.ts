import { getPiiFields } from './config.js';

/**
 * Evidence redaction (part of S1.4 / S2.7).
 *
 * Test data is synthetic, so this is a standing control rather than a present need - but
 * it runs on the scan side, before anything is written to disk, so that a future change
 * in test data cannot retroactively leak through artifacts already on EFS.
 *
 * Patterns in a11y/pii-fields.json may use the inline `(?i)` prefix for readability;
 * JavaScript does not support inline flags, so we translate it to the `i` flag.
 */

export interface RedactionResult {
  html: string;
  redacted: string[];
}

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

let compiled: {
  attributeNames: string[];
  inputName: RegExp[];
  freeText: Array<{ name: string; re: RegExp }>;
} | null = null;

function rules() {
  if (!compiled) {
    const pii = getPiiFields();
    compiled = {
      attributeNames: pii.attributeNames.map((a) => a.toLowerCase()),
      inputName: pii.inputNamePatterns.map(compilePattern),
      freeText: pii.freeTextPatterns.map((p) => ({ name: p.name, re: compilePattern(p.pattern) })),
    };
  }
  return compiled;
}

const PLACEHOLDER = '[REDACTED]';

/**
 * Redacts a plain string (an accessible name, an attribute value, an axe failure summary).
 *
 * Markup is not the only carrier. Accessible names computed from text content, ARIA
 * attribute values and axe's own failure prose can all echo page data, so every string
 * that reaches an artifact goes through here - not just outerHTML.
 */
export function redactText(input: string): { text: string; redacted: string[] } {
  if (!input) return { text: input, redacted: [] };
  const r = rules();
  const hits: string[] = [];
  let out = input;
  for (const { name, re } of r.freeText) {
    re.lastIndex = 0;
    if (re.test(out)) {
      hits.push(`pattern:${name}`);
      re.lastIndex = 0;
      out = out.replace(re, PLACEHOLDER);
    }
  }
  return { text: out, redacted: hits };
}

export function redactHtml(html: string): RedactionResult {
  const r = rules();
  const hits = new Set<string>();
  let out = html;

  // 1. Named attributes are blanked wherever they appear.
  for (const attr of r.attributeNames) {
    const re = new RegExp(`(\\s${escapeRe(attr)}\\s*=\\s*)(["'])(?:(?!\\2).)*\\2`, 'gi');
    out = out.replace(re, (_m, lead: string, quote: string) => {
      hits.add(`attr:${attr}`);
      return `${lead}${quote}${PLACEHOLDER}${quote}`;
    });
  }

  // 2. Any element whose name/id matches a sensitive pattern loses its value attribute.
  const tagRe = /<(input|textarea|select|option)\b[^>]*>/gi;
  out = out.replace(tagRe, (tag: string) => {
    const nameMatch = /\b(?:name|id|data-field)\s*=\s*(["'])((?:(?!\1).)*)\1/i.exec(tag);
    const nameVal = nameMatch ? nameMatch[2] : '';
    if (!nameVal) return tag;
    const sensitive = r.inputName.some((re) => {
      re.lastIndex = 0;
      return re.test(nameVal);
    });
    if (!sensitive) return tag;
    hits.add(`field:${nameVal}`);
    return tag.replace(/(\svalue\s*=\s*)(["'])(?:(?!\2).)*\2/gi, (_m, lead: string, quote: string) => `${lead}${quote}${PLACEHOLDER}${quote}`);
  });

  // 3. Free-text patterns anywhere in the markup, including text nodes.
  for (const { name, re } of r.freeText) {
    re.lastIndex = 0;
    if (re.test(out)) {
      hits.add(`pattern:${name}`);
      re.lastIndex = 0;
      out = out.replace(re, PLACEHOLDER);
    }
  }

  return { html: out, redacted: Array.from(hits).sort() };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
