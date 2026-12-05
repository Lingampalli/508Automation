# Triage flow, end to end

What runs, in what order, and what each file is for.

## Start and end points

| | |
|---|---|
| **Start** | `cli.ts` → `cmdRun()` → `runTriage(opts)` in `engine.ts` |
| **Reads** | `<outDir>/scans/*.json` — scan artifacts, one per page state |
| **Writes** | `verdicts.json`, `triage-summary.json`, `review-queue.json`, `page-coverage.json`, `review.html`, `audit-log.jsonl`, `triage/<fingerprint>.json` |
| **End** | `cmdRun()` prints the summary and returns an exit code |

```
scans/*.json ─► ingest ─► dedupe ─► [cache? ─► Bedrock] ─► invariants ─► suppressions
                                                                              │
         review.html ◄─ queue ◄─ effective status ◄────────────────────────────┘
```

`engine.ts` is the file to read first. Everything below happens inside `runTriage`, in this
order.

---

## The 16 steps

**1. Ingest** — `engine.ts:260` → `ingest.ts`
Read every `scans/*.json`, validate each against `ScanArtifactSchema`. A malformed or
wrong-major-version artifact is rejected with a reason, not crashed on.

**2. Deduplicate** — same call, `ingest.ts`
Group every violation node by `fingerprint` into finding groups, so one component failing
on eight pages becomes one finding with eight occurrences. The node with the richest
evidence becomes that group's representative.

**3. Missing-shard check** — `engine.ts:274`
Read `shards/*.json` to see which child jobs reported. Fewer than `--expected-shards`
warns, because a dead node otherwise looks like a clean page.

**4. Load the prompt** — `engine.ts:294` → `prompt.ts`
Read `a11y/prompts/triage.system.v1.md`, parse its version, hash the body. The version and
hash go into every verdict and into the cache key.

**5. Build the transport** — `engine.ts:298` → `bedrock.ts`
Choose `DryRunTransport` (for `--dry-run`) or `BedrockTransport`. Both satisfy the
`Transport` interface, which is the seam the tests substitute at.

**6. Set up budget, cache, audit log** — `engine.ts:314-316`
`Budget` (token and cost ceiling), `VerdictCache` (on EFS), `AuditLog` (hash-chained, opened
in append mode so a re-run extends the chain).

**7. Record RUN_STARTED** — `engine.ts:318`
First audit entry: scan count, shards, model id, region, prompt version, cache state.

**8. Triage each finding, in parallel** — `engine.ts:347` → `processGroup()`
Concurrency-limited. Per finding, in order:

&nbsp;&nbsp;**8a.** `resolveImage()` — attach a screenshot crop only for a visual rule, only if the
file exists, only if under the byte ceiling, only if the model takes images.
&nbsp;&nbsp;**8b.** Cache lookup. A hit skips the model entirely; invariants are still re-applied,
and the entry is audited as `VERDICT_CACHED`.
&nbsp;&nbsp;**8c.** Budget check. Exhausted → `NEEDS_HUMAN` with a reason. It never spends past the
ceiling and never silently passes a finding.
&nbsp;&nbsp;**8d.** `buildUserMessage()` — `prompt.ts` assembles the evidence block: markup, ARIA
state, computed styles, landmark chain, axe check data, completeness.
&nbsp;&nbsp;**8e.** `transport.invoke()` — the Converse call, with the verdict schema forced as a
tool so the answer cannot come back as prose.
&nbsp;&nbsp;**8f.** `enforceVerdictInvariants()` — `schema.ts`. A `FALSE_POSITIVE` under 0.85
confidence is rewritten as `NEEDS_HUMAN`. This is the compliance control.
&nbsp;&nbsp;**8g.** Write `triage/<fingerprint>.json` — the exact request, the raw response, the
enforced verdict, token counts. Provenance for the evidence pack.
&nbsp;&nbsp;**8h.** Audit `VERDICT`, then cache the **raw** model verdict (invariants re-applied on
every read, so a floor change cannot be bypassed by the cache).

**9. Load suppressions** — `engine.ts:353` → `suppressions.ts`
Parse `a11y/suppressions.yaml`, validate each entry against `policy.ts`, split into active,
expired and invalid. Expired entries reopen their findings.

**10. Compute effective status** — `engine.ts:371`
Per finding: fully covered by an active suppression → `SUPPRESSED`; `CONFIRMED` → `OPEN`;
anything else → `PENDING_REVIEW`. Every transition is audited.

**11. Build the review queue** — `engine.ts:414` → `queue.ts`
Everything `PENDING_REVIEW`, plus partially-suppressed findings, worst severity first, each
with a pre-filled suppression YAML block.

**12. Gate preview** — `engine.ts:418`
Count `OPEN` findings by severity against `gatePreview.failOnSeverities`. Reports what the
Phase 5 gate *would* do; does not block.

**13. Read page coverage** — `engine.ts:433` → `coverage.ts`
Sum the claim ledger the scan layer wrote: pages covered, repeat visits deduplicated, and
any page claimed but never scanned (no evidence).

**14. Assemble the summary** — `engine.ts:451`
One `TriageSummary` object: counts by verdict and severity, cache hits, spend, coverage,
suppression state, gate preview.

**15. Close the audit chain** — `engine.ts:485-489`
`GATE_PREVIEW` and `RUN_COMPLETED`, then flush and close. After this the chain is verifiable.

**16. Write the outputs** — `engine.ts:493-515`
The five JSON files plus `review.html` (rendered by `reviewPage.ts`). Control returns to
`cmdRun()`, which prints the summary and picks the exit code: `1` if any suppression was
invalid, `2` if the gate would fail *and* `--fail-on-gate` was passed, else `0`.

---

## What `schema.ts` holds

Every data contract in one file, in three sections. It is mostly declarations — the one
piece of behaviour in it is there on purpose.

**1. Scan artifacts (input) — lines 13–149**
Zod schemas that validate what comes *in*: `ScanArtifactSchema` and the shapes it nests
(`ViolationSchema`, `ViolationNodeSchema`, `NodeEvidenceSchema`, `AriaSnapshotSchema`,
`CheckDatumSchema`). `ScanArtifactSchema` is the gate at step 1 — anything that fails it is
rejected rather than half-processed. `SCAN_SCHEMA_MAJOR` and `schemaMajorOf()` refuse a
scan layer from a future version instead of misreading it.

**2. Verdicts (the model contract) — lines 151–259**
- `ModelVerdictSchema` — validates what the model returns.
- `VERDICT_TOOL_SCHEMA` — the JSON Schema **sent to Bedrock** as the tool definition. This
  is what forces structured output. It sits next to the zod schema deliberately so the two
  cannot drift.
- `FALSE_POSITIVE_CONFIDENCE_FLOOR` (0.85) and `enforceVerdictInvariants()` — the one
  behaviour in the file. A low-confidence dismissal becomes an escalation. It lives here,
  not in `bedrock.ts`, so no transport swap can bypass it.

**3. Stored verdicts (output) — lines 261–350**
Plain TypeScript interfaces for what gets written: `Provenance` (model id, prompt version,
tokens, what was downgraded), `Occurrence` (where a finding appeared), `StoredVerdict`
(the full record), `EffectiveStatus`, `TriageSummary`.

So: **what comes in, what the model must return, what goes out** — plus the single
compliance invariant that guards the middle one.

---

## Every file, in reading order

| File | Lines | Purpose |
|---|---|---|
| `engine.ts` | 518 | The orchestrator. All 16 steps above. **Start here.** |
| `cli.ts` | 531 | Command-line entry: flag parsing, 10 commands, exit codes, `preflight` and its capability probe. |
| `fromAxe.ts` | 574 | Adapter turning raw axe JSON into `scan.v1`, for a team that already has its own axe step. Not used on the normal path. |
| `bedrock.ts` | 373 | The AWS SDK transport. Converse call, forced tool schema, retry classification, capability downgrades, error decoration. |
| `schema.ts` | 350 | Every data contract, plus the confidence floor. See above. |
| `reviewPage.ts` | 268 | Renders `review.html`: self-contained, no JavaScript, meets the standard it reports on. |
| `scanReport.ts` | 430 | Renders `scan-report.html` — every raw violation before triage, plus scan-quality signals. No model calls. |
| `suppressions.ts` | 215 | Loads and validates `suppressions.yaml`; computes which occurrences a suppression covers. |
| `eval.ts` | 208 | Golden-set harness. Measures the false-dismissal rate that gates prompt and model changes. |
| `identity.ts` | 174 | Fingerprint, content hash and page-key algorithms. Duplicated from the scan layer so this module stands alone. |
| `auditLog.ts` | 165 | Hash-chained decision log and the verifier that detects edits, deletions and reordering. |
| `ingest.ts` | 155 | Reads and validates scan artifacts, then groups nodes by fingerprint. Steps 1–2. |
| `prompt.ts` | 152 | Loads the versioned rubric; assembles the per-finding evidence message. |
| `config.ts` | 151 | Resolves `a11y/config.json` + env vars + CLI flags into one `ResolvedOptions`; finds the repo root. |
| `coverage.ts` | 119 | Reads the page-coverage claim ledger the scan layer wrote. |
| `cache.ts` | 117 | Verdict cache, keyed on fingerprint + prompt version + model + evidence hash. |
| `util.ts` | 116 | Hashing, canonical JSON, file IO, concurrency limiter, logger. |
| `queue.ts` | 110 | Builds the human review queue, with a pre-filled suppression block per item. |
| `budget.ts` | 95 | Token and cost ceiling with a circuit breaker that escalates rather than overspending. |
| `policy.ts` | 76 | Approval rules: two distinct people for critical and serious, one SME otherwise. |
| `index.ts` | 56 | Public export surface, for using this as a library rather than a CLI. |

## Seeing the input before triage touches it

`scan-report` renders every raw violation to `scan-report.html` with no model calls, so the
triage result can be read against its own input:

```bash
node dist/a11y-triage/cli.js scan-report --out <dir>   # before
node dist/a11y-triage/cli.js run --out <dir>           # after -> review.html
```

It is built on `ingestScans` — step 1–2 above, the same function the engine calls — so the
two pages always agree on the findings, groupings and occurrence counts. A difference
between them is therefore a triage decision, never a difference in how the two pages read
the artifacts. `scan-report.json` carries the same numbers for machine diffing:
`uniqueFindings`, `totalOccurrences`, `scansIngested` and `scansRejected` match
`triage-summary.json` field for field.

It also surfaces the scan-quality signals triage does not re-report, which is the only
place they are visible — and several of them predict the verdicts:

| Signal | Why it matters |
|---|---|
| partial evidence | triage escalates rather than deciding on incomplete evidence |
| no stable anchor | identity falls back to the raw selector and churns on DOM shifts |
| visual-rule findings with no image | expect `NEEDS_HUMAN`; the rubric forbids dismissing what the model cannot see |
| nodes dropped by the screenshot budget | raise `scan.maxScreenshotNodes` if high |
| frames that could not be scanned | cross-origin or detached; recorded, not silently dropped |
| page states that did not settle | a scan of a moving page is less reliable |

## Tracing it yourself

```bash
npm run build
node test/make-fixtures.js /tmp/t/a11y          # three synthetic scan artifacts
node dist/a11y-triage/cli.js run --dry-run --out /tmp/t/a11y
```

`--dry-run` substitutes `DryRunTransport`, so every step runs with no AWS account and no
spend. The `== ` headers in the output are the step boundaries. Then read
`/tmp/t/a11y/audit-log.jsonl` — it is the whole run as an ordered list of decisions.
