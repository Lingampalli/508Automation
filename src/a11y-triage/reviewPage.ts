import type { QueueItem } from './queue.js';
import type { TriageSummary } from './schema.js';
import { escapeHtml } from './util.js';

/**
 * Static review page (S3.1).
 *
 * No server, no database, no new infrastructure: the parent build publishes this file
 * next to the scan artifacts, a reviewer reads it, and the decision is recorded by
 * copying the pre-filled YAML block into a pull request against a11y/suppressions.yaml.
 * Git is the review workflow, which means the approval trail is a signed commit history
 * the agency already knows how to audit.
 *
 * The page is built to meet the standard it reports on: landmarks, one h1, real headings,
 * labelled controls, visible focus, 4.5:1 text contrast in both themes, no colour-only
 * signalling, and no reliance on JavaScript to read the content.
 */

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
a:focus-visible,summary:focus-visible,button:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
h1{font-size:28px;margin:0 0 8px;line-height:1.2}
h2{font-size:20px;margin:40px 0 12px;padding-bottom:6px;border-bottom:1px solid var(--rule)}
h3{font-size:17px;margin:0 0 6px;line-height:1.3}
h4{font-size:13px;margin:16px 0 6px;text-transform:uppercase;letter-spacing:.08em;color:var(--ink-3)}
p{margin:0 0 10px}
.lede{color:var(--ink-2);max-width:72ch}
.meta{display:flex;flex-wrap:wrap;gap:6px 18px;margin:16px 0 0;padding:0;list-style:none;
  font-size:13px;color:var(--ink-2)}
.meta b{color:var(--ink);font-variant-numeric:tabular-nums}
.banner{background:var(--accent-wash);border-left:4px solid var(--accent);padding:14px 16px;margin:20px 0;border-radius:0 4px 4px 0}
.banner p{margin:0}
.banner p+p{margin-top:8px}
table{border-collapse:collapse;width:100%;font-size:14px}
caption{text-align:left;font-size:13px;color:var(--ink-3);padding-bottom:6px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--rule);vertical-align:top}
th{font-size:12px;text-transform:uppercase;letter-spacing:.07em;color:var(--ink-3)}
td.n{font-variant-numeric:tabular-nums;text-align:right}
.scroll{overflow-x:auto;border:1px solid var(--rule);border-radius:4px;background:var(--surface)}
.item{background:var(--surface);border:1px solid var(--rule);border-left-width:5px;border-radius:4px;
  padding:18px 20px;margin:0 0 16px}
.item.critical{border-left-color:var(--critical)}
.item.serious{border-left-color:var(--serious)}
.item.moderate{border-left-color:var(--moderate)}
.item.minor{border-left-color:var(--minor)}
.tags{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 12px;padding:0;list-style:none}
.tags li{font-size:12px;padding:2px 8px;border-radius:3px;border:1px solid var(--rule);color:var(--ink-2)}
.tags li.sev-critical{background:var(--critical-bg);color:var(--critical);border-color:transparent;font-weight:700}
.tags li.sev-serious{background:var(--serious-bg);color:var(--serious);border-color:transparent;font-weight:700}
.tags li.sev-moderate{background:var(--moderate-bg);color:var(--moderate);border-color:transparent;font-weight:700}
.tags li.sev-minor{background:var(--minor-bg);color:var(--minor);border-color:transparent;font-weight:700}
.tags li.fp{background:var(--serious-bg);color:var(--serious);border-color:transparent}
.tags li.nh{background:var(--moderate-bg);color:var(--moderate);border-color:transparent}
pre{background:var(--bg);border:1px solid var(--rule);border-radius:4px;padding:12px 14px;
  overflow-x:auto;margin:0 0 10px;font-size:12.5px;line-height:1.55;
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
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

function sevClass(s: string): string {
  return ['critical', 'serious', 'moderate', 'minor'].includes(s) ? s : 'minor';
}

function renderItem(item: QueueItem, index: number): string {
  const sev = sevClass(item.severity);
  const verdictLabel =
    item.verdict === 'FALSE_POSITIVE' ? 'Model proposes: not a violation' : 'Model could not decide';
  const verdictClass = item.verdict === 'FALSE_POSITIVE' ? 'fp' : 'nh';

  const reasonText =
    item.reason === 'partially-suppressed'
      ? `Partially suppressed: ${item.partialCoverage?.coveredCount} of ${item.partialCoverage?.totalCount} occurrences are covered by an active suppression, so the finding stays open. Either widen the suppression scope or accept the remaining occurrences.`
      : item.reason === 'proposed-dismissal'
        ? 'The model believes this is not a conformance failure. It stays in the open count until you accept or reject that.'
        : 'The model declined to decide this from the available evidence. It needs a human judgement.';

  const img = item.crop && item.cropExists
    ? `<figure><img src="screenshots/${escapeHtml(item.crop)}" alt="Screenshot of the page area containing the ${escapeHtml(item.ruleId)} finding, with the element outlined."><figcaption>Element outlined in red. Fingerprint <code>${escapeHtml(item.fingerprint)}</code>.</figcaption></figure>`
    : `<p class="lede"><em>No screenshot was captured for this finding${item.crop ? ' (the image file is missing from this pack)' : ''}.</em></p>`;

  return `
<article class="item ${sev}" aria-labelledby="f-${index}-h">
  <h3 id="f-${index}-h">${index + 1}. ${escapeHtml(item.ruleId)} &mdash; ${escapeHtml(item.help)}</h3>
  <ul class="tags">
    <li class="sev-${sev}">severity: ${escapeHtml(item.severity)}</li>
    <li class="${verdictClass}">${escapeHtml(verdictLabel)}</li>
    <li>confidence ${item.confidence.toFixed(2)}</li>
    <li>axe impact: ${escapeHtml(item.axeImpact ?? 'none')}</li>
    <li>${item.occurrenceCount} occurrence${item.occurrenceCount === 1 ? '' : 's'}</li>
    <li>WCAG ${item.wcagCriteria.length ? escapeHtml(item.wcagCriteria.join(', ')) : 'not mapped'}</li>
    <li>evidence: ${escapeHtml(item.evidenceDepth)}</li>
    <li>image sent: ${item.imageAttached ? 'yes' : 'no'}</li>
    ${item.cached ? '<li>verdict from cache</li>' : ''}
  </ul>

  <p><strong>Why this is in your queue.</strong> ${escapeHtml(reasonText)}</p>
  ${item.degradedReason ? `<p><strong>Degraded:</strong> ${escapeHtml(item.degradedReason)}</p>` : ''}

  <h4>User impact as stated by the model</h4>
  <p>${escapeHtml(item.userImpact)}</p>

  <h4>Model rationale</h4>
  <p>${escapeHtml(item.rationale)}</p>
  ${item.falsePositiveClass ? `<p><strong>Claimed false-positive class:</strong> ${escapeHtml(item.falsePositiveClass)}</p>` : ''}

  ${img}

  <details>
    <summary>Offending markup and proposed fix (advisory)</summary>
    <h4>Markup at scan time</h4>
    <pre><code>${escapeHtml(item.html || '(not captured)')}</code></pre>
    <h4>Proposed fix &mdash; advisory, not applied</h4>
    <p>${escapeHtml(item.proposedFix.summary || '(none proposed)')}</p>
    ${item.proposedFix.after ? `<pre><code>${escapeHtml(item.proposedFix.after)}</code></pre>` : ''}
    ${item.proposedFix.tradeoffs && item.proposedFix.tradeoffs.length
      ? `<h4>Trade-offs</h4><ul>${item.proposedFix.tradeoffs.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>`
      : ''}
    ${item.proposedFix.fileHint ? `<p><strong>Likely source:</strong> <code>${escapeHtml(item.proposedFix.fileHint)}</code></p>` : ''}
  </details>

  <details>
    <summary>Where it occurs (${item.pages.length} page state${item.pages.length === 1 ? '' : 's'})</summary>
    <p>Pages: ${escapeHtml(item.pages.join(', '))}</p>
    <p>Viewports: ${escapeHtml(item.viewports.join(', '))}</p>
  </details>

  <details>
    <summary>Accept this as not a violation &mdash; copy into a pull request</summary>
    <p>Requires an approver holding ${escapeHtml(item.requiredApproverRoles.join(' + '))}. Paste under
       <code>suppressions:</code> in <code>a11y/suppressions.yaml</code>, replace every REPLACE, and open a
       pull request. CI rejects the block if the justification is too short, the approvers are not listed in
       <code>a11y/approvers.json</code>, the roles do not satisfy the policy, or the window exceeds 180 days.</p>
    <pre><code>${escapeHtml(item.suppressionYaml)}</code></pre>
  </details>

  <p><a href="triage/${escapeHtml(item.fingerprint)}.json">Model provenance transcript for this finding</a></p>
</article>`;
}

export function renderReviewPage(summary: TriageSummary, items: QueueItem[]): string {
  const counts = items.reduce<Record<string, number>>((acc, i) => {
    acc[i.severity] = (acc[i.severity] ?? 0) + 1;
    return acc;
  }, {});

  const byVerdictRows = Object.keys(summary.byVerdict)
    .sort()
    .map((k) => `<tr><th scope="row">${escapeHtml(k)}</th><td class="n">${summary.byVerdict[k]}</td></tr>`)
    .join('');

  const openRows = Object.keys(summary.bySeverityOpen)
    .sort()
    .map((k) => `<tr><th scope="row">${escapeHtml(k)}</th><td class="n">${summary.bySeverityOpen[k]}</td></tr>`)
    .join('');

  const body = items.length
    ? items.map(renderItem).join('\n')
    : `<div class="empty"><p><strong>Nothing to review.</strong> Every finding in this build was either confirmed by the model, or is covered by an active, approved suppression.</p></div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AIDE-508 review queue &mdash; build ${escapeHtml(summary.buildNumber)}</title>
<style>${STYLE}</style>
</head>
<body>
<a class="skip" href="#queue">Skip to the review queue</a>
<div class="wrap">
<header>
  <h1>AIDE-508 accessibility review queue</h1>
  <p class="lede">Findings the model proposed dismissing, and findings it could not decide. Nothing on this
  page has been removed from the open count. A finding leaves the count only when a named approver records a
  decision in <code>a11y/suppressions.yaml</code> through a pull request.</p>
  <ul class="meta">
    <li>Build <b>${escapeHtml(summary.buildNumber)}</b></li>
    <li>Commit <b>${escapeHtml(summary.gitSha.slice(0, 12))}</b></li>
    <li>Environment <b>${escapeHtml(summary.environment)}</b></li>
    <li>Generated <b>${escapeHtml(summary.generatedAt)}</b></li>
    <li>Scans ingested <b>${summary.scansIngested}</b></li>
    <li>Unique findings <b>${summary.uniqueFindings}</b></li>
    <li>Occurrences <b>${summary.totalOccurrences}</b></li>
    <li>In this queue <b>${items.length}</b></li>
  </ul>
  ${summary.pageCoverage && summary.pageCoverage.enabled
    ? `<p class="lede"><strong>Page coverage.</strong> ${summary.pageCoverage.pagesCovered} page state(s) scanned once each;
       ${summary.pageCoverage.repeatVisitsSkipped} repeat visit(s) from other scenarios were deduplicated
       (${Math.round((1 - summary.pageCoverage.dedupeRatio) * 100)}% of candidate visits skipped).${
         summary.pageCoverage.pagesClaimedButNotScanned > 0
           ? ` <strong>${summary.pageCoverage.pagesClaimedButNotScanned} page state(s) have NO evidence in this build</strong> because a worker claimed them and then died mid-scan &mdash; see page-coverage.json.`
           : ''
       }</p>`
    : ''}
</header>

<div class="banner">
  <p><strong>This is Phase 3 of the rollout.</strong> The build gate is Phase 5 and is not active yet, so
  nothing here can fail a build today. The gate preview below shows what would happen once it is switched on.</p>
  <p><strong>Gate preview:</strong> ${summary.gatePreview.wouldFail
    ? `would FAIL &mdash; ${escapeHtml(summary.gatePreview.reasons.join('; '))}`
    : 'would pass'}</p>
</div>

<h2>Counts</h2>
<div class="scroll">
<table>
  <caption>Verdicts assigned in this build, and open findings by severity after suppressions are applied.</caption>
  <thead><tr><th scope="col">Verdict</th><th scope="col">Findings</th></tr></thead>
  <tbody>${byVerdictRows}</tbody>
</table>
</div>
<div class="scroll" style="margin-top:12px">
<table>
  <caption>Open findings by severity. Suppressed and pending-review findings are excluded from "open".</caption>
  <thead><tr><th scope="col">Severity</th><th scope="col">Open</th></tr></thead>
  <tbody>${openRows || '<tr><td colspan="2">No open findings.</td></tr>'}</tbody>
</table>
</div>

<h2 id="queue">Review queue (${items.length})</h2>
<p class="lede">Ordered worst first: ${(['critical', 'serious', 'moderate', 'minor'] as const)
    .map((s) => `${counts[s] ?? 0} ${s}`)
    .join(', ')}.</p>
${body}

<footer>
  <p>Cache: ${summary.cache.hits} hit(s), ${summary.cache.misses} miss(es).
     Model spend this run: ${summary.budget.inputTokens} input and ${summary.budget.outputTokens} output tokens${
       summary.budget.estimatedCostUsd > 0 ? `, about $${summary.budget.estimatedCostUsd.toFixed(4)}` : ''
     }${summary.budget.exhausted ? ' (budget exhausted; remaining findings were escalated, not dismissed)' : ''}.</p>
  <p>Suppressions: ${summary.suppressions.active} active, ${summary.suppressions.expired} expired and now reopened,
     ${summary.suppressions.invalid} rejected as invalid.</p>
  <p>Automated scanning covers a documented subset of WCAG 2.1 AA. See the coverage matrix before treating
     this page as a statement of conformance.</p>
</footer>
</div>
</body>
</html>`;
}
