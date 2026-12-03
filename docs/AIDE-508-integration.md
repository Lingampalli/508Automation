# AIDE-508 — integration guide (Phases 1–3)

Accessibility scanning, Bedrock-assisted triage and suppression governance for the
existing Playwright + Cucumber + TypeScript suite.

Phases 1–3 only. There is **no build gate** here — that is Phase 5. This stage reports,
and the triage CLI exits 0 on findings unless you explicitly pass `--fail-on-gate`.

---

## What was built against

| | |
|---|---|
| cucumber-js | 11.2 |
| TypeScript | ts-node locally, `tsc` to JS in CI |
| Node | 18 |
| Page handle | module singleton, imported by steps (**not** `this.page`) |
| World | `setWorldConstructor` present, used for other state |
| Jenkins | parent job fans out one child per cucumber tag; children write into the parent build's folder on EFS |
| Bedrock | reachable from the same VPC via interface endpoint, in-region |
| Test data | synthetic |

Verified with 51 passing tests: 32 against the triage engine with a stub transport, 19 in
a real Chromium browser with real axe-core 4.10 against a seeded fixture page — including
the cross-package contract (scan-layer output ingested and validated by the triage
package) and an end-to-end CLI run over genuine browser output.

---

## Install

Everything is one package. Merge `package.json.additions.json` into your root
`package.json` and run your normal build — the triage CLI compiles into the same `dist/`
from the same `tsconfig`.

```bash
npm install          # adds axe-core, @axe-core/playwright, and the 3 triage runtime deps
npm run build        # your existing tsc build; now emits dist/a11y-triage/cli.js too
```

The three triage runtime dependencies (`@aws-sdk/client-bedrock-runtime`, `yaml`, `zod`)
add about 17MB to `node_modules` and no measurable install time. The child nodes install
them and never use them; that is the price of a single package, and it is small.

Your `tsconfig.json` must include the `DOM` lib — the evidence capture runs in the browser.
See `tsconfig.a11y-reference.json` for a working reference (`"lib": ["ES2021", "DOM", "DOM.Iterable"]`).

## Files

```
a11y/
  config.json              scan + triage + governance settings
  ruleset.json             WCAG 2.1 AA + Section 508 tag profile, versioned
  pii-fields.json          redaction rules (synthetic data, but a standing control)
  approvers.json           who may approve a dismissal, and in what role   <-- EDIT
  suppressions.yaml         the registry; starts empty
  prompts/triage.system.v1.md   the rubric. The compliance-critical asset.
  golden/                  golden-set entries for the eval harness

src/support/a11y/
  pageRef.ts               <-- THE ONE FILE YOU WIRE
  scanner.ts  evidence.ts  screenshot.ts  settle.ts  fingerprint.ts
  redact.ts  artifact.ts  config.ts  api.ts  scenarioContext.ts  types.ts
  hooks/a11yHooks.ts       Before/After wiring for @a11y

src/stepDefinitions/a11y.steps.ts
src/features/a11y.examples.feature

src/a11y-triage/      the parent-job CLI and library
jenkins/                   paste-ready child and parent stage snippets
```

---

## The `a11y/` folder — all six files, at the repo root

These are **runtime config, not source**. They are never compiled, so they do not go in
`src/` and they do not appear in `dist/`. They must sit at the repo root, because
`config.ts` walks up looking for `a11y/config.json` to find the root — put them anywhere
else and it silently falls back to `cwd`.

They ship with your git checkout, so both the child nodes and the parent job get them
automatically. Copy all six.

| File | Child nodes (scan) | Parent (triage) | If it is missing |
|---|---|---|---|
| `config.json` | **required** | **required** | hard fail both sides; it is also the marker used to locate the repo root |
| `ruleset.json` | **required** | **required** | hard fail both sides |
| `pii-fields.json` | **required in practice** | not read | **redaction silently turns off.** See below. |
| `prompts/triage.system.v1.md` | not read | **required** | triage exits 1, including `--dry-run` |
| `approvers.json` | not read | optional | every suppression is rejected and the stage exits 1 |
| `suppressions.yaml` | not read | optional | clean no-op, exit 0, nothing suppressed |

Keep `prompts/` as a folder — the loader builds the path from the version
(`a11y/prompts/triage.system.${version}.md`), which is how a rubric change becomes a
reviewable new file rather than an edit nobody notices.

**`pii-fields.json` is the one not to skip.** It is listed as optional in the code because
it defaults to empty, but measured behaviour with the file removed:

| | SSN in artifact | email in artifact | redaction applied |
|---|---|---|---|
| file present | no | no | yes |
| file removed | **yes** | **yes** | **no** |

No error, no non-zero exit, nothing in the report. A security control switching itself off
quietly. It now prints a loud one-time `REDACTION IS DISABLED` warning and `a11ySelfCheck`
flags it, but the fix is simply to copy the file.

**`approvers.json` must be edited, not just copied.** The shipped file contains
`REPLACE.sme@agency.gov` placeholders. Copy it as-is and the first real suppression someone
writes is rejected — correctly, it fails closed rather than accepting an unknown approver —
and the triage stage exits 1. Put your real SME and program-office identities in before
anyone needs a dismissal.

**`suppressions.yaml`** can genuinely wait; an absent file is a clean no-op. Copy the empty
one anyway, because its header documents the rules reviewers have to satisfy.

Nothing to copy for `golden/` — `a11y-triage eval-seed` creates it.

---

## Step 1 — wire the page (the only required code change)

`src/support/a11y/pageRef.ts` is the single integration point. Replace the body of
`getPage()` with your accessor:

```ts
import { pageFixture } from '../../hooks/pageFixture';
export function getPage(): Page { return pageFixture.page; }
```

Or, if you would rather not edit the file, call this once from your `BeforeAll`:

```ts
import { setPageAccessor } from './support/a11y';
setPageAccessor(() => pageFixture.page);
```

**A note on your pattern.** A plain `export let page` that a hook reassigns works through a
live ES binding under `tsc` + CommonJS — but only if every consumer imports the binding and
never destructures it. If anything in the repo does `const { page } = require(...)`, that
consumer captures `undefined` forever. A fixture object (`pageFixture.page`) is
reassignment-safe and is what I would standardise on.

## Step 2 — wiring into hooks you already have

You already have Before/After hooks that collect the scenario name and tags, so **delete
`src/support/a11y/hooks/a11yHooks.ts`** and add three calls to your own hooks instead. That
avoids the registration-order problem completely, and it is the route I would take.

`docs/example-existing-hooks.ts` is a reference file to diff against. The three additions:

```ts
import { a11yAutoScan, flushCoverage, flushShardManifest, setScenarioContext } from '../a11y';

Before(async function (scenario) {
  // ... your existing browser setup, page created
  setScenarioContext({                                    // #1
    scenarioName: scenario.pickle.name,
    scenarioTags: scenario.pickle.tags.map((t) => t.name),
    featureUri: scenario.pickle.uri,
  });
});

After(async function (scenario) {
  await a11yAutoScan();                                   // #2 - BEFORE the page closes
  // ... your existing teardown: failure screenshot, page.close(), context.close()
});

AfterAll(async function () {
  flushShardManifest();                                   // #3
  flushCoverage();
  // ... your existing browser.close()
});
```

**#1 is the one that fails silently.** You already collect scenario name and tags for your
own reporting, but the a11y layer cannot see them unless you hand them over. Skip this call
and `tagged` mode finds no tags, scans nothing, and reports no error. `hasA11yTag` accepts
`'@a11y'`, `'a11y'`, any case, and `'@a11y:something'`, so however your hook already
normalises tags will work — but it must be a `string[]`.

**#2 must come before the page closes.** That is the only ordering rule in the whole
integration. `a11yAutoScan()` returns `null` and never throws when the scenario is not a
candidate, when the page is already covered in this build, or when a scan itself fails — so
it cannot turn a passing functional test red.

**Alternative:** keep `a11yHooks.ts` and require it *after* your browser hooks in the
cucumber config, since Cucumber runs `After` hooks in reverse registration order. Supported,
but a glob reorder breaks it, which is why the explicit calls are better.

### Verify the wiring before you tag anything

```ts
import { a11ySelfCheck } from './support/a11y';
BeforeAll(() => { a11ySelfCheck({ throwOnError: false }); });
```

Prints config discovery, rule profile, output dir and writability, shard id, page accessor,
scenario context, and dependency versions. It names each failure and what causes it. Delete
the call once integration is done.

## Step 3 — tsconfig

The scan layer's evidence capture runs **inside the browser**, so the `DOM` lib is
required. What you have to do depends on whether you set `lib` at all:

| Your tsconfig | Action |
|---|---|
| **no `lib` key** | **nothing.** TypeScript uses the target default, which already includes `lib.dom.d.ts` and `lib.dom.iterable.d.ts`. |
| explicit `lib` | add `"DOM"` and `"DOM.Iterable"` — an explicit list *replaces* the default, it does not extend it |

Module settings — verified by compiling the whole scan layer under each:

| `module` / `moduleResolution` | `"type"` in package.json | Result |
|---|---|---|
| `commonjs` / `node` | absent | **clean** |
| `nodenext` / `nodenext` | absent *(= CommonJS output)* | **clean** |
| `nodenext` / `nodenext` | `"module"` *(= ESM output)* | **60 errors** — see below |

`target: es2022` is fine; nothing in the scan layer needs a newer target, and nothing
needs an older one.

### If your package.json has `"type": "module"`

Then your package is ESM and the sources need two changes TypeScript will not make for you:

- every relative import needs an explicit `.js` extension (`'./config'` → `'./config.js'`)
- `__dirname` does not exist in ESM, and `config.ts` uses it to locate the repo root

Ask for the ESM variant rather than patching it by hand — the `__dirname` replacement is
the part that matters, because the fallback if it is wrong is a silent `cwd` lookup that
finds the wrong `a11y/config.json`.

Check which you have:

```bash
node -p "require('./package.json').type || 'commonjs'"
```

### Stricter flags, if your config has them

| Flag | Result |
|---|---|
| `isolatedModules` | clean |
| `useUnknownInCatchVariables` | clean |
| `exactOptionalPropertyTypes` | clean |
| `noUncheckedIndexedAccess` | 22 errors — ask and I will fix them |
| `verbatimModuleSyntax` | incompatible with a CommonJS package by design: it forbids `import`/`export` syntax in CJS files entirely, so your own framework would not compile either |

---

## Step 4 — tag some scenarios

```gherkin
@a11y
Scenario: Login page conformance
  Given I am on the login page
  Then the page passes the Section 508 accessibility scan as "login"
```

Four usage patterns, all in `src/features/a11y.examples.feature`:

| Pattern | When |
|---|---|
| `@a11y` tag alone | add coverage to an existing scenario without touching its steps |
| `Then the page passes the Section 508 accessibility scan as "<key>"` | explicit, with a readable key in the report |
| `When I capture an accessibility scan of the "<state>" state` | several states in one scenario — modal open/closed, wizard steps |
| `Then the "<sel>" region passes …` / `… excluding "<sel>"` | scope in or out of a vendor widget |

## Step 5 — environment

| Variable | Purpose |
|---|---|
| `A11Y_OUT_DIR` | **required in CI.** The a11y folder in the *parent* build directory. Nothing in the code reconstructs this path. |
| `A11Y_SHARD_ID` | the child's cucumber tag; makes a missing shard visible downstream |
| `A11Y_BUILD_NUMBER` | the parent build number |
| `A11Y_MODE` | **which scenarios are candidates:** `tagged` (default) / `all` / `off` |
| `A11Y_DEDUPE` | **whether candidates are deduped:** `page` (default) / `none` |
| `A11Y_STEP_ASSERT` | `off` (default) / `warn` / `strict` — keep at `warn` through rollout |
| `A11Y_BEDROCK_MODEL_ID` | parent job only. Not defaulted anywhere, on purpose. |
| `A11Y_BEDROCK_ENDPOINT` | your `bedrock-runtime` VPC interface endpoint |
| `A11Y_CACHE_DIR` | **must be outside any build folder** or rotation deletes it |

Jenkins snippets: `jenkins/child-stage.groovy`, `jenkins/parent-stage.groovy`.

---

## Page coverage: all pages, not all scenarios

A regression suite is scenario-shaped, but 508 conformance is page-shaped. 300 scenarios
visiting 40 pages does not need 900 scans.

`A11Y_MODE` and `A11Y_DEDUPE` are **orthogonal** and compose:

| Mode | Dedupe | Behaviour |
|---|---|---|
| `all` | `page` | **every page, once each.** The regression setting. |
| `tagged` | `page` | only `@a11y` scenarios, and each page they reach scanned once |
| `tagged` | `none` | only `@a11y` scenarios, scanned every time — targeted debugging |
| `all` | `none` | every scenario, every time. Expensive; rarely what you want. |
| `off` | — | nothing |

**How dedupe works.** The first scenario to reach a given page+viewport+theme in a build
claims it and scans; every later scenario that lands there records a skip and moves on. The
claim is a file created with `O_CREAT|O_EXCL` in the parent build's folder — atomic on
NFSv4.1, which is what EFS speaks, so the claim file *is* the mutex across all your per-tag
nodes and all their Cucumber workers. Nothing to deploy, nothing to secure, and it dies
with the build folder. Verified with four concurrent processes racing one page: exactly one
scan.

**What counts as the same page.** `/application/12345` and `/application/67890` both
normalise to `/application/:id`. The heuristic collapses path segments that look like
identifiers — pure digits, UUIDs, ULIDs, long hex, dates, `CASE2024001`, anything with six
or more digits — and deliberately leaves real words alone, because over-collapsing merges
genuinely different pages and silently drops coverage. When a label in the coverage report
reads badly, add an explicit pattern to `scan.pageIdentity.routePatterns`
(`'/benefits/:programme/apply'`); patterns always beat the heuristic. Query strings are
ignored unless you list them in `significantQueryParams`, which is how `?tab=documents`
becomes its own page.

**The matrix still multiplies.** Once per page means once per page **×** viewport **×**
theme, because reflow (1.4.10), text-spacing (1.4.12) and contrast defects are specific to
those. The same page on mobile and in dark mode gets its own scan.

**Named states are never collapsed away.** `stateLabel` is part of the identity, so
`When I capture an accessibility scan of the "help-dialog-open" state` gets its own scan
and its own claim. Page-level dedupe only collapses *incidental* repeat visits.

**Three things to know about the trade-off, because they are real:**

1. **First scenario wins.** Whichever scenario reaches a page first is the one whose state
   gets evidenced. If a page differs materially by user role or data, declare that with
   `stateLabel` (preferred) or pass `force: true` on that one step. `force` is the escape
   hatch for a page that genuinely differs per scenario — it is not the way to turn dedupe
   off, which is `A11Y_DEDUPE=none`.
2. **A skipped step does not assert.** With `A11Y_STEP_ASSERT=strict`, a step on an
   already-covered page is a no-op and passes. That is correct — the finding belongs to the
   scan that did run, and the gate is build-level in Phase 5 — but it does mean strict mode
   is not a per-scenario guarantee.
3. **An abandoned claim is recovered, not lost.** A worker that claims and then dies would
   otherwise leave that page unscanned for the whole build. After `staleClaimMs` (default
   2 minutes) the claim is stealable. In the rare case a claim is never completed, triage
   reports it as **NO EVIDENCE** for that page rather than letting a clean report imply
   coverage that does not exist.

**What you get back.** `page-coverage.json` and a line on the review page:

```
6 page state(s) scanned; 14 repeat visit(s) deduplicated (70% of candidate visits skipped)
```

Per page it records the canonical route, viewport, theme, the scan that covered it, which
shard and scenario got there first, and how many repeat visits were skipped. That is the
artifact to read when someone asks "which pages did you actually test?".

---

## The CLI

```bash
a11y-triage preflight              # prove Bedrock reachability and IAM in ~30s
a11y-triage run --out <dir>        # triage, apply suppressions, publish review.html
a11y-triage run --dry-run          # no model calls; everything becomes NEEDS_HUMAN
a11y-triage validate-ruleset       # no rule disabled without reason + approver
a11y-triage validate-suppressions  # approval policy, expiry, justification length
a11y-triage validate-scans         # schema-validate artifacts
a11y-triage verify-audit           # recompute the hash chain
a11y-triage eval-seed --limit 200  # extract golden-set stubs for SME labelling
a11y-triage eval --threshold 0.01  # false-dismissal rate; gates prompt/model changes
a11y-triage review                 # re-render review.html, no model calls
```

Exit codes: `0` success, `1` command failure (bad config, unreachable Bedrock, invalid
suppressions, broken audit chain, failed eval), `2` gate preview would fail *and*
`--fail-on-gate` was passed.

## Output, per parent build

```
<build>/a11y/
  scans/<scanId>.json          raw, schema-validated, one per page state
  screenshots/<fp>.png         annotated crops, named by fingerprint
  shards/<tag>.<pid>.json      what each child produced
  coverage/claims/*.json       the page ledger: which page each shard claimed and scanned
  coverage/skips/*.json        per-worker tallies of deduplicated repeat visits
  page-coverage.json           pages covered, visits skipped, pages with no evidence
  triage/<fp>.json             exact request, response, model id, prompt version, tokens
  verdicts.json                every finding with its verdict and effective status
  triage-summary.json          counts, coverage, cache, spend, gate preview
  review-queue.json            machine-readable queue
  review.html                  the reviewer's page
  audit-log.jsonl              hash-chained decision log
  cache/                       only if you did not point A11Y_CACHE_DIR elsewhere
```

---

## Four design decisions worth knowing about

**1. The model cannot dismiss anything.** `FALSE_POSITIVE` is a *proposal*. The finding
stays in the open count as `PENDING_REVIEW` until a named approver records a decision. The
0.85 confidence floor that rewrites a weak dismissal as `NEEDS_HUMAN` lives in the engine,
not in the transport — so no prompt edit, model swap or transport replacement can bypass
it, and it is re-applied even to verdicts served from cache. Degraded verdicts (budget
exhausted, schema failure, API error) escalate; they are never dismissed and never cached.

**2. Identity and change are separate hashes.** `fingerprint` is identity: rule + nearest
stable ancestor + path + failed check ids. It deliberately excludes measured values, so
nudging a contrast ratio from 2.5:1 to 3.0:1 — still failing — does not orphan the Jira
ticket. `contentHash` carries markup and styles and drives cache invalidation. Verified:
fingerprints survive a sibling insertion above the node, and hold through a text edit while
contentHash moves.

**3. Suppressions apply at report time, never at scan time.** Raw scan artifacts always
contain the original finding, so an auditor can see exactly what was suppressed, by whom,
why, and when the exemption lapses. A suppression needs a fingerprint, a 40+ character
justification, approvers who exist in `approvers.json` with the right roles, and an expiry
no more than 180 days out. Critical and serious need **two distinct people** (SME +
program) — one person holding both roles does not satisfy it. Partial scope coverage leaves
the finding OPEN and says so, rather than quietly counting it as handled.

**4. Review is a pull request, not a service.** `review.html` renders each queued finding
with its evidence, screenshot, rationale and a pre-filled YAML block. The reviewer copies
the block into `a11y/suppressions.yaml` and opens a PR. Git is the approval trail — a
signed commit history the agency already knows how to audit — and there is no new
infrastructure to stand up or secure.

---

## Rollout

1. `A11Y_MODE=tagged`, `A11Y_STEP_ASSERT=off`. Tag five or six stable smoke scenarios. Let
   scans accumulate for a few builds and look at the raw counts.
2. `a11y-triage run --dry-run` in the parent. Confirms ingest, dedupe, the review page and
   the audit chain without spending anything or needing model access.
3. Fill in `approvers.json`. Run `preflight`. Set `A11Y_BEDROCK_MODEL_ID`.
4. Real `run`. Expect a high `NEEDS_HUMAN` rate initially — that is the rubric being
   cautious, which is the correct failure direction.
5. `eval-seed`, have your SME label 150+ entries, then `eval`. **Do not trust a dismissal
   before this number exists.** From then on, gate every prompt or model change on it.
6. Widen coverage. Only then move to Phase 4 (evidence pack) and Phase 5 (the gate).

## Known limits, stated plainly

- **axe-core finds a minority of WCAG failures.** Keyboard navigation, focus order and
  screen-reader behaviour are Epic 6 and are not covered here. Nothing in this code should
  be read as a statement of conformance.
- **Cross-origin frames** are recorded as `not-scannable` with a reason rather than
  silently omitted. Same-origin frames are resolved and scanned; a node in a frame that
  cannot be evaluated yields `depth: "partial"`, and the prompt instructs the model to
  escalate rather than decide on partial evidence.
- **Image downscaling happens at capture time**, bounded by
  `scan.screenshots.maxCropWidthPx/maxCropHeightPx`. The triage container has no image
  library by design; a crop over the byte ceiling is skipped with a recorded reason, and
  the prompt then forbids an appearance-based dismissal. If you hit that, lower the caps.
- **The cost ceiling is inert until you fill in the pricing table** in
  `a11y/config.json`. Prices change and are account-specific, so nothing is hardcoded;
  until you set them, only the token ceilings bite. The CLI says which is in force.
- **`verify-audit` proves the chain, not the clock.** It detects edits, deletions,
  insertions and reordering. It does not prove *when* a record was written — that needs
  the Phase 4 immutable storage with Object Lock.

---

## Tests

```bash
node test/make-fixtures.js /tmp/t/build/a11y     # synthetic scan artifacts
node test/engine.test.js    /tmp/t               # 32 engine + governance tests
node test/scanlayer.test.js /tmp/t               # 19 real-browser scan tests
node test/coverage.test.js  /tmp/t               # 17 page-coverage + dedupe tests
```

68 tests in total. `test/engine.test.js` is the one to read first if you want to understand
the compliance controls — it asserts the confidence floor, the two-person rule, expiry,
partial coverage, report-time-only suppression, and audit tamper detection, each as a named
behaviour. `test/coverage.test.js` is the one to read for page dedupe, including the
four-process race that proves the claim is genuinely atomic.
