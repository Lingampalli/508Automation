import * as fs from 'fs';
import * as path from 'path';
import type { Page } from '@playwright/test';
import { getConfig } from './config.js';
import type { NodeGeometry } from './types.js';

/**
 * Deterministic, annotated screenshots (S1.5).
 *
 * One full-page image per scan, plus a per-node crop with the offending element outlined.
 * Crops are named by fingerprint, so any finding in any report traces back to its image
 * without a lookup table.
 */

const HIGHLIGHT_ID = '__aide508_highlight__';

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

async function documentSize(page: Page): Promise<{ width: number; height: number }> {
  return page.evaluate(() => ({
    width: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0, window.innerWidth),
    height: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0, window.innerHeight),
  }));
}

export async function captureFullPage(page: Page, dir: string, scanId: string): Promise<string | null> {
  const cfg = getConfig().scan.screenshots;
  if (!cfg.enabled) return null;
  ensureDir(dir);
  const file = path.join(dir, `${scanId}.full.png`);
  try {
    await page.screenshot({ path: file, fullPage: cfg.fullPage, animations: 'disabled', caret: 'hide', scale: 'css' });
    return path.basename(file);
  } catch {
    return null;
  }
}

async function addHighlight(page: Page, geo: NodeGeometry): Promise<void> {
  const cfg = getConfig().scan.screenshots;
  await page.evaluate(
    (args: { id: string; geo: NodeGeometry; color: string; width: number }) => {
      const prev = document.getElementById(args.id);
      if (prev && prev.parentNode) prev.parentNode.removeChild(prev);
      const box = document.createElement('div');
      box.id = args.id;
      box.setAttribute('aria-hidden', 'true');
      const s = box.style;
      s.position = 'absolute';
      s.left = `${args.geo.x}px`;
      s.top = `${args.geo.y}px`;
      s.width = `${Math.max(args.geo.width, 2)}px`;
      s.height = `${Math.max(args.geo.height, 2)}px`;
      s.border = `${args.width}px solid ${args.color}`;
      s.borderRadius = '2px';
      s.boxSizing = 'content-box';
      s.margin = `-${args.width}px`;
      s.pointerEvents = 'none';
      s.zIndex = '2147483647';
      document.body.appendChild(box);
    },
    { id: HIGHLIGHT_ID, geo, color: cfg.highlightColor, width: cfg.highlightWidthPx }
  );
}

async function removeHighlight(page: Page): Promise<void> {
  try {
    await page.evaluate((id: string) => {
      const el = document.getElementById(id);
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }, HIGHLIGHT_ID);
  } catch {
    /* page may have navigated */
  }
}

export async function captureNodeCrop(
  page: Page,
  geo: NodeGeometry | null,
  dir: string,
  fingerprint: string
): Promise<string | null> {
  const cfg = getConfig().scan.screenshots;
  if (!cfg.enabled || !geo) return null;
  if (geo.width <= 0 && geo.height <= 0) return null;

  ensureDir(dir);
  const file = path.join(dir, `${fingerprint}.png`);

  try {
    const doc = await documentSize(page);
    const pad = cfg.cropPaddingPx;

    let x = Math.max(0, geo.x - pad);
    let y = Math.max(0, geo.y - pad);
    let width = Math.min(geo.width + pad * 2, cfg.maxCropWidthPx, doc.width - x);
    let height = Math.min(geo.height + pad * 2, cfg.maxCropHeightPx, doc.height - y);

    // A zero-area element still deserves a picture of where it sits.
    if (width < 8) width = Math.min(240, doc.width - x);
    if (height < 8) height = Math.min(120, doc.height - y);
    if (width <= 0 || height <= 0) return null;
    if (x + width > doc.width) x = Math.max(0, doc.width - width);
    if (y + height > doc.height) y = Math.max(0, doc.height - height);

    await addHighlight(page, geo);
    try {
      await page.screenshot({
        path: file,
        clip: { x, y, width, height },
        animations: 'disabled',
        caret: 'hide',
        scale: 'css',
      });
    } finally {
      await removeHighlight(page);
    }
    return path.basename(file);
  } catch {
    await removeHighlight(page);
    return null;
  }
}
