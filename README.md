# AIDE-508 — Section 508 accessibility automation

Accessibility scanning, Bedrock-assisted triage and suppression governance for an existing
Playwright + Cucumber + TypeScript suite running on Jenkins / Docker / EC2.

**Phases 1–3 of the programme. There is no build gate here** — that is Phase 5. This code
reports; the triage CLI exits 0 on findings unless you explicitly pass `--fail-on-gate`.

Start with **[docs/AIDE-508-integration.md](docs/AIDE-508-integration.md)**.

## What this does

1. **Scan** — `axe-core` runs inside the live Playwright page, capturing markup, ARIA
   state, computed styles, the accessibility subtree and annotated screenshots.
2. **Triage** — an in-repo TypeScript package calls Bedrock through the Converse API with
   a forced verdict schema, separating real violations from false positives and drafting
   fixes.
3. **Govern** — a proposed dismissal is only ever a proposal. It leaves the open count when
   a named approver records a decision in `a11y/suppressions.yaml` through a pull request.

Coverage is **page-shaped, not scenario-shaped**: each page × viewport × theme is scanned
once per build, whichever scenario reaches it first.

## Layout

```
a11y/                     runtime config: rule profile, rubric, redaction, approvers,
                          suppressions. Repo root, never compiled, never in dist/.
src/support/a11y/         the scan layer. pageRef.ts is the one file you wire.
src/stepDefinitions/      reusable Gherkin steps
packages/a11y-triage/     the parent-job CLI and library
jenkins/                  paste-ready child and parent stage snippets
docs/                     integration guide and a hooks reference to diff against
test/                     68 tests
```

## Quick start

```bash
npm i -D axe-core @axe-core/playwright
cd packages/a11y-triage && npm ci && npm run build && cd -

# prove the wiring without Bedrock, without spending anything
node packages/a11y-triage/dist/cli.js run --dry-run --out ./artifacts/a11y
```

Then wire `src/support/a11y/pageRef.ts` to your page singleton, add three calls to your
existing hooks (see `docs/example-existing-hooks.ts`), and verify with:

```ts
import { a11ySelfCheck } from './support/a11y';
BeforeAll(() => { a11ySelfCheck({ throwOnError: false }); });
```

## Tests

```bash
node test/make-fixtures.js  /tmp/t/build/a11y
node test/engine.test.js    /tmp/t   # 32 engine + governance
node test/scanlayer.test.js /tmp/t   # 19 real browser + real axe-core
node test/coverage.test.js  /tmp/t   # 17 page coverage + cross-process dedupe
```

`test/engine.test.js` is the one to read to understand the compliance controls: the
confidence floor, the two-person rule, suppression expiry, report-time-only suppression and
audit tamper detection, each as a named behaviour.

## Known limits

**axe-core detects a minority of WCAG failures.** Keyboard navigation, focus order and
screen-reader behaviour are Epic 6 and are not covered by this code. Nothing here should be
read as a statement of conformance. See the "Known limits" section of the integration guide
for the full list, stated plainly.
