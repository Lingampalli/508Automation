import * as fs from 'fs';
import * as path from 'path';
import type { ResolvedOptions } from './config.js';
import type { FindingGroup, IngestResult } from './ingest.js';
import { escapeHtml } from './util.js';

/**
 * Pre-triage scan report.
 *
 * Renders every violation the scan layer found, BEFORE any model sees it, so the triage
 * result can be compared against the raw input side by side.
 *
 * It is built on `ingestScans` - the same function the triage engine calls - rather than
 * re-reading the artifacts itself. That matters: the report shows exactly the findings,
 * groupings, occurrence counts and representative nodes that triage will act on, so a
 * difference between this page and review.html is a real triage decision and never a
 * difference in how the two pages happened to read the data.
 *
 * It also surfaces the scan-quality signals that triage does not re-report, because this
 * is the only place they are visible: rejected artifacts, frames that could not be
 * scanned, partial evidence, screenshot budget overflow and pages that never settled.
 */

export interface ScanReportStats {
  generatedAt: string;
  buildNumber: string;
  gitSha: string;
  environment: string;
  scansIngested: number;
  scansRejected: Array<{ file: string; reason: string }>;
  shardsSeen: string[];
  uniqueFindings: number;
  totalOccurrences: number;
  byImpact: Record<string, number>;
  byRule: Array<{ ruleId: string; findings: number; occurrences: number; impact: string | null }>;
  byCriterion: Array<{ criterion: string; findings: number }>;
  byPage: Array<{ pageKey: string; findings: number; occurrences: number }>;
  quality: {
    partialEvidence: number;
    noStableAnchor: number;
    missingScreenshot: number;
    screenshotBudgetSkipped: number;
    notScannable: number;
    pagesNotSettled: number;
    withImageForTriage: number;
    visualRulesWithoutImage: number;
  };
  triageHasRun: boolean;
}

const IMPACT_ORDER = ['critical', 'serious', 'moderate', 'minor'] as const;

export function computeScanReport(ingest: IngestResult, opts: ResolvedOptions): ScanReportStats {
  const visual = new Set(opts.ruleset.visualRules ?? []);
  const first = ingest.scans[0];

  const byImpact: Record<string, number> = {};
  const ruleMap = new Map<string, { findings: number; occurrences: number; impact: string | null }>();
  const critMap = new Map<string, number>();
  const pageMap = new Map<string, { findings: number; occurrences: number }>();

  const quality = {
    partialEvidence: 0,
    noStableAnchor: 0,
    missingScreenshot: 0,
    screenshotBudgetSkipped: ingest.scans.reduce((n, s) => n + (s.screenshotBudget?.skipped ?? 0), 0),
    notScannable: ingest.notScannable.length,
    pagesNotSettled: ingest.scans.filter((s) => !s.settle.domContentLoaded || s.settle.networkIdleTimedOut).length,
    withImageForTriage: 0,
    visualRulesWithoutImage: 0,
  };

  for (const g of ingest.groups) {
    const impact = g.axeImpact ?? 'unknown';
    byImpact[impact] = (byImpact[impact] ?? 0) + 1;

    const r = ruleMap.get(g.ruleId) ?? { findings: 0, occurrences: 0, impact: g.axeImpact };
    r.findings += 1;
    r.occurrences += g.occurrences.length;
    ruleMap.set(g.ruleId, r);

    for (const c of g.wcagCriteriaFromAxe) critMap.set(c, (critMap.get(c) ?? 0) + 1);

    // A finding spans pages; count it once per page it appears on.
    // Array.from rather than iterating the Set directly: a bare `for..of` over a Set needs
    // target es2015+ or downlevelIteration, and this has to compile inside whatever tsconfig
    // the host framework already has.
    for (const pk of Array.from(new Set(g.occurrences.map((o) => o.pageKey)))) {
      const p = pageMap.get(pk) ?? { findings: 0, occurrences: 0 };
      p.findings += 1;
      pageMap.set(pk, p);
    }
    for (const occ of g.occurrences) {
      const p = pageMap.get(occ.pageKey);
      if (p) p.occurrences += 1;
    }

    const node = g.representative.node;
    if (node.evidence.depth === 'partial') quality.partialEvidence += 1;
    if (!node.evidence.stableAnchor) quality.noStableAnchor += 1;

    const crop = node.screenshots.crop;
    const cropOnDisk = crop ? fs.existsSync(path.join(opts.screenshotsDir, crop)) : false;
    if (!cropOnDisk) quality.missingScreenshot += 1;

    // Predict what triage will be able to look at. This is the column that explains most
    // NEEDS_HUMAN verdicts before they happen.
    const willSendImage =
      opts.config.triage.attachImages &&
      opts.config.triage.supportsImages !== false &&
      visual.has(g.ruleId) &&
      cropOnDisk;
    if (willSendImage) quality.withImageForTriage += 1;
    else if (visual.has(g.ruleId)) quality.visualRulesWithoutImage += 1;
  }

  return {
    generatedAt: new Date().toISOString(),
    buildNumber: first?.run.buildNumber ?? 'local',
    gitSha: first?.run.gitSha ?? 'unknown',
    environment: first?.run.environment ?? 'unknown',
    scansIngested: ingest.scans.length,
    scansRejected: ingest.rejected,
    shardsSeen: ingest.shardsSeen,
    uniqueFindings: ingest.groups.length,
    totalOccurrences: ingest.groups.reduce((n, g) => n + g.occurrences.length, 0),
    byImpact,
    byRule: Array.from(ruleMap.entries())
      .map(([ruleId, v]) => ({ ruleId, ...v }))
      .sort((a, b) => IMPACT_ORDER.indexOf(a.impact as never) - IMPACT_ORDER.indexOf(b.impact as never) || b.occurrences - a.occurrences),
    byCriterion: Array.from(critMap.entries())
      .map(([criterion, findings]) => ({ criterion, findings }))
      .sort((a, b) => a.criterion.localeCompare(b.criterion, undefined, { numeric: true })),
    byPage: Array.from(pageMap.entries())
      .map(([pageKey, v]) => ({ pageKey, ...v }))
      .sort((a, b) => b.findings - a.findings),
    quality,
    triageHasRun: fs.existsSync(path.join(opts.outDir, 'verdicts.json')),
  };
}

/* --------------------------------- rendering --------------------------------- */

/** Same palette as review.html so the two pages can be read side by side. */
const STYLE = `
:root{
  --bg:#f4f6f7; --surface:#ffffff; --ink:#15211f; --ink-2:#3d4f4d; --ink-3:#5c6f6d;
  --rule:#ccdada; --accent:#0a5f68; --accent-wash:#e2eff0;
  --critical:#8f1d14; --serious:#7e4406; --moderate:#17499a; --minor:#4f6260; --ok:#0a5c3b;
  --critical-bg:#fae6e3; --serious-bg:#faeeda; --moderate-bg:#e3ecf9; --minor-bg:#eceff0; --ok-bg:#dfeee7;
}
@media (prefers-color-scheme: dark){
  :root:not([data-theme="light"]){
    --bg:#0a1112; --surface:#111c1d; --ink:#e6f0f0; --ink-2:#aec0c0; --ink-3:#8aa0a0;
    --rule:#223334; --accent:#58c9ce; --accent-wash:#11302f;
    --critical:#f49a90; --serious:#e2a45c; --moderate:#8fb6f4; --minor:#9fb2b2; --ok:#64c995;
    --critical-bg:#2c1513; --serious-bg:#2a1f12; --moderate-bg:#121e2e; --minor-bg:#192324; --ok-bg:#0e2620;
  }
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);
  font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;}
.wrap{max-width:1100px;margin:0 auto;padding:24px 20px 72px}
a{color:var(--accent)}
a:focus-visible,summary:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
h1{font-size:28px;margin:0 0 8px;line-height:1.2}
h2{font-size:20px;margin:40px 0 12px;padding-bottom:6px;border-bottom:1px solid var(--rule)}
h3{font-size:17px;margin:0 0 6px;line-height:1.3}
h4{font-size:13px;margin:16px 0 6px;text-transform:uppercase;letter-spacing:.08em;color:var(--ink-3)}
p{margin:0 0 10px}
.lede{color:var(--ink-2);max-width:72ch}
.meta{display:flex;flex-wrap:wrap;gap:6px 18px;margin:16px 0 0;padding:0;list-style:none;font-size:13px;color:var(--ink-2)}
.meta b{color:var(--ink);font-variant-numeric:tabular-nums}
.banner{background:var(--accent-wash);border-left:4px solid var(--accent);padding:14px 16px;margin:20px 0;border-radius:0 4px 4px 0}
.banner p{margin:0}
.banner p+p{margin-top:8px}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:16px}
@media(max-width:800px){.cols{grid-template-columns:1fr}}
.scroll{overflow-x:auto;border:1px solid var(--rule);border-radius:4px;background:var(--surface)}
table{border-collapse:collapse;width:100%;font-size:14px}
caption{text-align:left;font-size:13px;color:var(--ink-3);padding:8px 10px 6px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--rule);vertical-align:top}
th{font-size:12px;text-transform:uppercase;letter-spacing:.07em;color:var(--ink-3)}
td.n,th.n{font-variant-numeric:tabular-nums;text-align:right}
tbody tr:last-child td{border-bottom:0}
.item{background:var(--surface);border:1px solid var(--rule);border-left-width:5px;border-radius:4px;padding:18px 20px;margin:0 0 16px}
.item.critical{border-left-color:var(--critical)}
.item.serious{border-left-color:var(--serious)}
.item.moderate{border-left-color:var(--moderate)}
.item.minor{border-left-color:var(--minor)}
.item.unknown{border-left-color:var(--minor)}
.tags{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 12px;padding:0;list-style:none}
.tags li{font-size:12px;padding:2px 8px;border-radius:3px;border:1px solid var(--rule);color:var(--ink-2)}
.tags li.sev-critical{background:var(--critical-bg);color:var(--critical);border-color:transparent;font-weight:700}
.tags li.sev-serious{background:var(--serious-bg);color:var(--serious);border-color:transparent;font-weight:700}
.tags li.sev-moderate{background:var(--moderate-bg);color:var(--moderate);border-color:transparent;font-weight:700}
.tags li.sev-minor,.tags li.sev-unknown{background:var(--minor-bg);color:var(--minor);border-color:transparent;font-weight:700}
.tags li.warn{background:var(--serious-bg);color:var(--serious);border-color:transparent}
.tags li.good{background:var(--ok-bg);color:var(--ok);border-color:transparent}
pre{background:var(--bg);border:1px solid var(--rule);border-radius:4px;padding:12px 14px;overflow-x:auto;
  margin:0 0 10px;font-size:12.5px;line-height:1.55;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px}
figure{margin:0 0 12px}
figure img{max-width:100%;height:auto;border:1px solid var(--rule);border-radius:4px;background:var(--surface)}
figcaption{font-size:12px;color:var(--ink-3);margin-top:4px}
details{border:1px solid var(--rule);border-radius:4px;background:var(--bg);margin:0 0 10px}
summary{cursor:pointer;padding:9px 12px;font-size:14px;font-weight:600}
details>*:not(summary){margin:0 12px 12px}
.empty{background:var(--ok-bg);border-left:4px solid var(--ok);padding:16px;border-radius:0 4px 4px 0}
.skip{position:absolute;left:-9999px}
.skip:focus{position:static;display:inline-block;margin:8px;padding:8px 12px;background:var(--surface);border:2px solid var(--accent)}
footer{margin-top:48px;padding-top:16px;border-top:1px solid var(--rule);font-size:13px;color:var(--ink-3)}
`;

function sevClass(s: string | null): string {
  return s && IMPACT_ORDER.includes(s as never) ? s : 'unknown';
}

function renderFinding(g: FindingGroup, index: number, opts: ResolvedOptions): string {
  const node = g.representative.node;
  const ev = node.evidence;
  const sev = sevClass(g.axeImpact);
  const visual = new Set(opts.ruleset.visualRules ?? []);

  const crop = node.screenshots.crop;
  const cropOnDisk = crop ? fs.existsSync(path.join(opts.screenshotsDir, crop)) : false;
  const willSendImage =
    opts.config.triage.attachImages && opts.config.triage.supportsImages !== false && visual.has(g.ruleId) && cropOnDisk;

  const pages = Array.from(new Set(g.occurrences.map((o) => o.pageKey))).sort();
  const viewports = Array.from(new Set(g.occurrences.map((o) => o.viewport))).sort();
  const themes = Array.from(new Set(g.occurrences.map((o) => o.theme))).sort();

  const checkLines = [...node.checks.any, ...node.checks.all, ...node.checks.none]
    .map((c) => `${c.id}: ${c.message}`)
    .join('\n');

  const styleRows = Object.keys(ev.styles)
    .sort()
    .map((k) => `<tr><th scope="row">${escapeHtml(k)}</th><td><code>${escapeHtml(ev.styles[k] || '(empty)')}</code></td></tr>`)
    .join('');

  const img = cropOnDisk && crop
    ? `<figure><img src="screenshots/${escapeHtml(crop)}" alt="Screenshot of the page area containing the ${escapeHtml(g.ruleId)} finding, with the element outlined."><figcaption>Element outlined. Fingerprint <code>${escapeHtml(g.fingerprint)}</code>.</figcaption></figure>`
    : `<p class="lede"><em>No screenshot on disk for this finding.</em></p>`;

  return `
<article class="item ${sev}" aria-labelledby="f-${index}-h">
  <h3 id="f-${index}-h">${index + 1}. ${escapeHtml(g.ruleId)} &mdash; ${escapeHtml(g.help)}</h3>
  <ul class="tags">
    <li class="sev-${sev}">axe impact: ${escapeHtml(g.axeImpact ?? 'none')}</li>
    <li>WCAG ${g.wcagCriteriaFromAxe.length ? escapeHtml(g.wcagCriteriaFromAxe.join(', ')) : 'not mapped'}</li>
    <li>${g.occurrences.length} occurrence${g.occurrences.length === 1 ? '' : 's'} on ${pages.length} page state${pages.length === 1 ? '' : 's'}</li>
    <li class="${ev.depth === 'full' ? 'good' : 'warn'}">evidence: ${escapeHtml(ev.depth)}</li>
    <li class="${ev.stableAnchor ? 'good' : 'warn'}">${ev.stableAnchor ? `anchor: ${escapeHtml(ev.stableAnchor)}` : 'no stable anchor'}</li>
    <li class="${willSendImage ? 'good' : visual.has(g.ruleId) ? 'warn' : ''}">${
      willSendImage ? 'image will be sent to triage' : visual.has(g.ruleId) ? 'visual rule, NO image' : 'not a visual rule'
    }</li>
    <li><code>${escapeHtml(g.fingerprint)}</code></li>
  </ul>

  <p>${escapeHtml(g.description)}</p>
  ${g.helpUrl ? `<p><a href="${escapeHtml(g.helpUrl)}">axe rule reference</a></p>` : ''}

  ${img}

  <details>
    <summary>Markup at scan time</summary>
    <pre><code>${escapeHtml(ev.outerHtml || node.html || '(not captured)')}</code></pre>
    ${ev.outerHtmlTruncated ? '<p class="lede">Markup was truncated at the capture limit.</p>' : ''}
    ${ev.redactedFields.length ? `<p class="lede">Redacted: ${escapeHtml(ev.redactedFields.join(', '))}</p>` : ''}
  </details>

  <details>
    <summary>axe check detail</summary>
    <pre><code>${escapeHtml(checkLines || '(none supplied)')}</code></pre>
    <p class="lede">Failed check ids: <code>${escapeHtml(node.failureKey || 'none')}</code></p>
    ${node.failureSummary ? `<p class="lede">${escapeHtml(node.failureSummary.replace(/\n/g, ' | '))}</p>` : ''}
  </details>

  ${styleRows
    ? `<details><summary>Computed styles at scan time</summary><div class="scroll"><table><tbody>${styleRows}</tbody></table></div></details>`
    : ''}

  <details>
    <summary>ARIA and placement</summary>
    <p class="lede">tag <code>${escapeHtml(ev.aria.tag || '?')}</code>, role <code>${escapeHtml(ev.aria.role ?? 'none')}</code>,
       accessible name ${ev.aria.accessibleName === null ? '<em>none</em>' : `<code>${escapeHtml(ev.aria.accessibleName)}</code>`}</p>
    <p class="lede">disabled ${ev.aria.disabled} &middot; aria-hidden ${ev.aria.ariaHidden} &middot;
       focusable ${ev.aria.focusable} &middot; tabindex ${ev.aria.tabIndex ?? 'none'}</p>
    <p class="lede">landmarks: ${
      ev.landmarkChain.length ? escapeHtml(ev.landmarkChain.map((l) => l.tag).join(' &rarr; ')) : '<em>none captured</em>'
    }</p>
    <p class="lede">geometry: ${
      ev.geometry ? `${ev.geometry.width}&times;${ev.geometry.height} at (${ev.geometry.x},${ev.geometry.y}), visible ${ev.geometry.visible}` : '<em>not measured</em>'
    }</p>
    <p class="lede">selector: <code>${escapeHtml(node.target.join(' &gt;&gt; '))}</code></p>
  </details>

  <details>
    <summary>Where it occurs</summary>
    <p class="lede">Pages: ${escapeHtml(pages.join(', '))}</p>
    <p class="lede">Viewports: ${escapeHtml(viewports.join(', '))} &middot; Themes: ${escapeHtml(themes.join(', '))}</p>
  </details>
</article>`;
}

export function renderScanReport(stats: ScanReportStats, ingest: IngestResult, opts: ResolvedOptions): string {
  const impactRows = IMPACT_ORDER.concat('unknown' as never)
    .filter((k) => stats.byImpact[k])
    .map((k) => `<tr><th scope="row">${escapeHtml(k)}</th><td class="n">${stats.byImpact[k]}</td></tr>`)
    .join('');

  const ruleRows = stats.byRule
    .map(
      (r) =>
        `<tr><th scope="row"><code>${escapeHtml(r.ruleId)}</code></th><td>${escapeHtml(r.impact ?? 'none')}</td>` +
        `<td class="n">${r.findings}</td><td class="n">${r.occurrences}</td></tr>`
    )
    .join('');

  const critRows = stats.byCriterion
    .map((c) => `<tr><th scope="row">${escapeHtml(c.criterion)}</th><td class="n">${c.findings}</td></tr>`)
    .join('');

  const pageRows = stats.byPage
    .map((p) => `<tr><th scope="row">${escapeHtml(p.pageKey)}</th><td class="n">${p.findings}</td><td class="n">${p.occurrences}</td></tr>`)
    .join('');

  const q = stats.quality;
  const qualityRows = [
    ['Scan artifacts rejected at ingest', stats.scansRejected.length, 'These findings are NOT in this report or in triage.'],
    ['Findings with partial evidence', q.partialEvidence, 'Triage escalates rather than deciding on incomplete evidence.'],
    ['Findings with no stable anchor', q.noStableAnchor, 'Identity falls back to the raw selector and will churn if the DOM shifts.'],
    ['Findings with no screenshot on disk', q.missingScreenshot, 'Visual rules among these cannot be judged by appearance.'],
    ['Visual-rule findings that will get an image', q.withImageForTriage, 'Triage can assess these by appearance.'],
    ['Visual-rule findings that will NOT', q.visualRulesWithoutImage, 'Expect NEEDS_HUMAN: the rubric forbids dismissing what the model cannot see.'],
    ['Nodes dropped by the screenshot budget', q.screenshotBudgetSkipped, 'Raise scan.maxScreenshotNodes if this is high.'],
    ['Frames that could not be scanned', q.notScannable, 'Cross-origin or detached frames; recorded, not silently dropped.'],
    ['Page states that did not settle cleanly', q.pagesNotSettled, 'A scan of a moving page is less reliable.'],
  ]
    .map(
      ([label, n, note]) =>
        `<tr><th scope="row">${escapeHtml(String(label))}</th><td class="n">${n}</td><td class="lede">${escapeHtml(String(note))}</td></tr>`
    )
    .join('');

  const rejectedBlock = stats.scansRejected.length
    ? `<h2>Rejected scan artifacts (${stats.scansRejected.length})</h2>
       <p class="lede">These files were not ingested, so nothing in them appears anywhere downstream.</p>
       <div class="scroll"><table><thead><tr><th scope="col">File</th><th scope="col">Reason</th></tr></thead><tbody>${stats.scansRejected
         .map((r) => `<tr><th scope="row"><code>${escapeHtml(r.file)}</code></th><td>${escapeHtml(r.reason)}</td></tr>`)
         .join('')}</tbody></table></div>`
    : '';

  const notScannableBlock = ingest.notScannable.length
    ? `<h2>Not scannable (${ingest.notScannable.length})</h2>
       <div class="scroll"><table><thead><tr><th scope="col">Scan</th><th scope="col">Kind</th><th scope="col">Reason</th></tr></thead><tbody>${ingest.notScannable
         .map(
           (n) =>
             `<tr><th scope="row"><code>${escapeHtml(n.scanId)}</code></th><td>${escapeHtml(n.kind)}</td><td>${escapeHtml(n.reason)}</td></tr>`
         )
         .join('')}</tbody></table></div>`
    : '';

  const body = ingest.groups.length
    ? ingest.groups.map((g, i) => renderFinding(g, i, opts)).join('\n')
    : `<div class="empty"><p><strong>No violations found.</strong> Every scanned page state passed the configured rule profile. Note that automated scanning covers a documented subset of WCAG 2.1 AA.</p></div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AIDE-508 scan report (before triage) &mdash; build ${escapeHtml(stats.buildNumber)}</title>
<style>${STYLE}</style>
</head>
<body>
<a class="skip" href="#findings">Skip to the findings</a>
<div class="wrap">
<header>
  <h1>Raw scan findings &mdash; before triage</h1>
  <p class="lede">Every violation the scan layer found, exactly as the triage stage will receive it.
  Nothing here has been assessed by a model and nothing has been suppressed. Compare it against
  <code>review.html</code> to see what triage changed.</p>
  <ul class="meta">
    <li>Build <b>${escapeHtml(stats.buildNumber)}</b></li>
    <li>Commit <b>${escapeHtml(stats.gitSha.slice(0, 12))}</b></li>
    <li>Environment <b>${escapeHtml(stats.environment)}</b></li>
    <li>Generated <b>${escapeHtml(stats.generatedAt)}</b></li>
    <li>Scans <b>${stats.scansIngested}</b></li>
    <li>Shards <b>${stats.shardsSeen.length}</b></li>
    <li>Unique findings <b>${stats.uniqueFindings}</b></li>
    <li>Occurrences <b>${stats.totalOccurrences}</b></li>
  </ul>
</header>

<div class="banner">
  <p><strong>This is the input, not a verdict.</strong> "Unique findings" counts distinct fingerprints,
  so one component failing on several pages is one finding here and one model call in triage.
  The occurrence count is how many nodes it covers.</p>
  ${stats.triageHasRun
    ? `<p>Triage has since run on this build &mdash; see <a href="review.html">review.html</a> for the verdicts and
       <a href="triage-summary.json">triage-summary.json</a> for the counts to compare against the tables below.</p>`
    : `<p>Triage has not run on this build yet. Run <code>a11y-triage run --out &lt;dir&gt;</code> and
       <code>review.html</code> will appear beside this file.</p>`}
</div>

<h2>Counts</h2>
<div class="cols">
  <div class="scroll">
    <table>
      <caption>Unique findings by axe impact. Triage may adjust severity, so expect this to shift.</caption>
      <thead><tr><th scope="col">Impact</th><th scope="col" class="n">Findings</th></tr></thead>
      <tbody>${impactRows || '<tr><td colspan="2">None.</td></tr>'}</tbody>
    </table>
  </div>
  <div class="scroll">
    <table>
      <caption>Mapped WCAG success criteria.</caption>
      <thead><tr><th scope="col">Criterion</th><th scope="col" class="n">Findings</th></tr></thead>
      <tbody>${critRows || '<tr><td colspan="2">None mapped.</td></tr>'}</tbody>
    </table>
  </div>
</div>

<div class="scroll" style="margin-top:16px">
  <table>
    <caption>By rule, worst impact first.</caption>
    <thead><tr><th scope="col">Rule</th><th scope="col">Impact</th><th scope="col" class="n">Findings</th><th scope="col" class="n">Occurrences</th></tr></thead>
    <tbody>${ruleRows || '<tr><td colspan="4">None.</td></tr>'}</tbody>
  </table>
</div>

<div class="scroll" style="margin-top:16px">
  <table>
    <caption>By page state.</caption>
    <thead><tr><th scope="col">Page</th><th scope="col" class="n">Findings</th><th scope="col" class="n">Occurrences</th></tr></thead>
    <tbody>${pageRows || '<tr><td colspan="3">None.</td></tr>'}</tbody>
  </table>
</div>

<h2>Scan quality</h2>
<p class="lede">Signals about the scan itself rather than the application. Triage does not re-report these,
so this is the only place they are visible &mdash; and several of them predict what triage will decide.</p>
<div class="scroll">
  <table>
    <thead><tr><th scope="col">Signal</th><th scope="col" class="n">Count</th><th scope="col">Why it matters</th></tr></thead>
    <tbody>${qualityRows}</tbody>
  </table>
</div>

${rejectedBlock}
${notScannableBlock}

<h2 id="findings">Findings (${ingest.groups.length})</h2>
<p class="lede">Ordered by axe impact, then by how many nodes each covers. Expand a section for the
evidence triage will be given.</p>
${body}

<footer>
  <p>Shards seen: ${escapeHtml(stats.shardsSeen.join(', ') || 'none')}.</p>
  <p>Automated scanning covers a documented subset of WCAG 2.1 AA. Keyboard navigation, focus order and
     screen reader behaviour are not covered here, so this page is not a statement of conformance.</p>
</footer>
</div>
</body>
</html>`;
}
