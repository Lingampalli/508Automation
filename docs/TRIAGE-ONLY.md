# Triage-only integration

For a team that already has its own axe-core step and wants the Bedrock triage and
governance half, nothing else.

## What the triage module depends on

**No code.** Verified: `src/a11y-triage/` imports nothing from `src/support/a11y/`. Its
only external imports are `@aws-sdk/client-bedrock-runtime`, `yaml`, `zod` and Node
built-ins.

Its entire contract with the outside world is **files on disk**:

| Path | Direction | Required |
|---|---|---|
| `a11y/config.json` | reads | **yes** — also used to locate the repo root |
| `a11y/ruleset.json` | reads | **yes** — `visualRules` decides image attachment |
| `a11y/prompts/triage.system.v1.md` | reads | **yes** — never defaulted |
| `a11y/pii-fields.json` | reads | strongly recommended; absent = redaction off |
| `a11y/approvers.json` | reads | before the first suppression |
| `a11y/suppressions.yaml` | reads | optional; absent is a clean no-op |
| `<outDir>/scans/*.json` | **reads — this is the integration point** | **yes** |
| `<outDir>/screenshots/*.png` | reads | optional; only for visual rules |
| `<outDir>/{verdicts,triage-summary,review-queue,page-coverage}.json`, `review.html`, `audit-log.jsonl`, `triage/`, `cache/` | writes | — |

So wiring triage to your framework means exactly one thing: **get your axe output into
`<outDir>/scans/` in the `scan.v1` shape.** There is a command that does it.

## Steps

```bash
# 1. deps and build — three runtime deps, no second package
npm i @aws-sdk/client-bedrock-runtime yaml zod
npm i -D typescript           # if you do not already have it

# 2. copy in
#    src/a11y-triage/**        the module
#    a11y/**                   the six config files, at the repo ROOT (not in src/)
#    Skip src/support/a11y, src/stepDefinitions, docs/example-existing-hooks.ts entirely.

# 3. build — compiles into your existing dist/ from your existing tsconfig
npm run build

# 4. fill in a11y/approvers.json with your real SME and program-office identities

# 5. convert your teammate's axe output
node dist/a11y-triage/cli.js ingest-axe --axe ./axe-results --out "$A11Y_OUT_DIR" --shard "$CUCUMBER_TAG"

# 6. triage it
node dist/a11y-triage/cli.js run --out "$A11Y_OUT_DIR"
```

Steps 5 and 6 are both parent-job work in your topology: 5 can run per child if that is
where the axe JSON lands, 6 runs once in the parent after the fan-out.

## `ingest-axe`

Point it at a file or a directory. It recognises the shapes teams actually write —
a bare `AxeResults`, an array of them, or a wrapper with the results under `results`,
`axeResults`, `axe`, `data` or `report` — and reports what it could not parse rather than
guessing.

### What it recovers from raw axe output

More than you would expect, because axe already carries it:

| From | Becomes |
|---|---|
| `testEngine.version` | `tooling.axeCore` |
| `testEnvironment.windowWidth/Height` | viewport and a derived label |
| `url`, `timestamp` | page context, with id-bearing paths collapsed to `/application/:id` |
| `tags` (`wcag143`…) | mapped WCAG success criteria |
| `node.html` | evidence markup, ARIA state, and a stable anchor when the element carries its own `data-testid` / `id` / `name` / `aria-label` |
| colour-contrast `data` | synthesised styles: `fgColor`, `bgColor`, measured ratio, required ratio, font size and weight |

That last row matters most. Contrast is the highest-volume rule, and axe's own measurement
is authoritative — so contrast findings triage nearly as well through the adapter as
through the full scan layer.

### Per-page context it cannot infer

Supply it one of three ways, in increasing precedence: a sidecar file
`<name>.meta.json` (or `.meta.yaml`) next to the results, fields on your wrapper object,
or nothing at all and accept the fallbacks.

```json
{
  "pageKey": "login",
  "title": "Sign in",
  "theme": "light",
  "viewportLabel": "desktop",
  "scenarioName": "login conformance",
  "stateLabel": "",
  "screenshots": { "<fingerprint-or-selector>": "login-cancel.png" },
  "fullScreenshot": "login.full.png"
}
```

## What you give up, stated plainly

The adapter has no live page, so four things are unavailable: element **geometry**,
**landmark context**, the full **ARIA snapshot** (only what is visible in axe's markup
string), and **element screenshots**.

Every artifact it writes declares this — `evidence.depth: "partial"` with a reason, and
`settle.domContentLoaded: false`, because it did not settle the page and must not claim it
did. The rubric is written to escalate rather than decide on partial evidence, and it
explicitly forbids an appearance-based dismissal when no image was attached. So the
consequence is **a higher `NEEDS_HUMAN` rate, not wrong verdicts** — which is the correct
direction for the failure to go.

### The fingerprint question

The fingerprint keys dedupe, the verdict cache, suppressions and Jira issues. If it
changes, all four links break. So: does adapting now and adopting the full scan layer
later re-mint every fingerprint?

Measured on the same page through both routes:

| | Result |
|---|---|
| nodes whose element carries its own identifier | **identical fingerprints** (6 of 7 on the test fixture) |
| nodes needing an ancestor walk to find an anchor | differ — the adapter cannot see ancestors |

The adapter reports the ratio on every run:

```
stable anchors:    6 of 7 (86%)
1 node(s) had no stable anchor, so their identity falls back to the
raw CSS selector and will change if the DOM shifts around them.
```

Two ways to push that toward 100%, both worth doing regardless: add `data-testid` to the
components that lack one, or lift three files from the scan layer into your teammate's axe
step — `fingerprint.ts`, `evidence.ts` and `screenshot.ts`. Those three are what capture
the ancestor walk, computed styles, geometry and crops from the live page. They need a
Playwright `Page` and nothing else from the scan layer, and taking them also gets you the
images that visual rules need.

`test/adapter.test.js` asserts all of this, including that the two copies of the identity
algorithm cannot drift apart.

## Jenkins

```groovy
stage('Accessibility triage') {
  steps {
    sh '''
      set -eu
      node dist/a11y-triage/cli.js validate-ruleset      --repo-root "$WORKSPACE"
      node dist/a11y-triage/cli.js validate-suppressions --repo-root "$WORKSPACE"
      node dist/a11y-triage/cli.js preflight             --repo-root "$WORKSPACE"

      node dist/a11y-triage/cli.js ingest-axe --axe "$AXE_RESULTS_DIR" --out "$A11Y_OUT_DIR"
      node dist/a11y-triage/cli.js run --out "$A11Y_OUT_DIR" --cache "$A11Y_CACHE_DIR"
      node dist/a11y-triage/cli.js verify-audit --out "$A11Y_OUT_DIR"
    '''
  }
}
```

`jenkins/parent-stage.groovy` has the full version with publishing and the build summary.

## Rollout

1. `ingest-axe` against one build's axe output, then `run --dry-run`. Proves ingest,
   dedupe, the review page and the audit chain with no Bedrock access and no spend.
2. Read the anchor ratio. Under about 70%, fix `data-testid` coverage before going further
   — low-stability fingerprints make the cache miss and the Jira linkage churn.
3. `preflight`, set `A11Y_BEDROCK_MODEL_ID`, then a real `run`.
4. `eval-seed`, have an SME label 150+ entries, then `eval`. Do not trust a dismissal
   before that number exists.
