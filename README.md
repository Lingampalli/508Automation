# AIDE-508 — Section 508 accessibility automation

Accessibility scanning, Bedrock-assisted triage and suppression governance for an existing
Playwright + Cucumber + TypeScript suite running on Jenkins / Docker / EC2.

**Phases 1–3 of the programme. There is no build gate here** — that is Phase 5. This code
reports; the triage CLI exits 0 on findings unless you explicitly pass `--fail-on-gate`.

Start with **[docs/AIDE-508-integration.md](docs/AIDE-508-integration.md)**.

**Setting up Bedrock?** See **[docs/BEDROCK-SETUP.md](docs/BEDROCK-SETUP.md)** — the three
values you need, where to find each in the console, and why the endpoint is usually one you
do not have to set.

**Already have your own axe-core step and want only the triage half?**
See **[docs/TRIAGE-ONLY.md](docs/TRIAGE-ONLY.md)**. `src/a11y-triage/` has no code
dependency on the scan layer — its only contract is the JSON in `<outDir>/scans/`, and
`a11y-triage ingest-axe` converts raw axe output into it.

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
src/a11y-triage/          the parent-job CLI and library
jenkins/                  paste-ready child and parent stage snippets
docs/                     integration guide and a hooks reference to diff against
test/                     68 tests
```

## Quick start

One package, one `tsconfig`, one `dist/`. There is no second package to build.

```bash
npm install
npm run build

# prove the wiring without Bedrock, without spending anything
npm run a11y:triage:dry -- --out ./artifacts/a11y
```

Then wire `src/support/a11y/pageRef.ts` to your page singleton, add three calls to your
existing hooks (see `docs/example-existing-hooks.ts`), and verify with:

```ts
import { a11ySelfCheck } from './support/a11y';
BeforeAll(() => { a11ySelfCheck({ throwOnError: false }); });
```

## Tests

```bash
npm install && npm run build

npm test              # 32 engine + governance tests, no browser needed
npm run test:browser  # 53 more: real Chromium against real axe-core
```

85 in total. `test:browser` runs `npx playwright install chromium` first, because the two
browser suites drive a real page. Verified against Playwright 1.63 and axe-core 4.14;
nothing in the code depends on either version beyond standard APIs.

`test/engine.test.js` is the one to read to understand the compliance controls: the
confidence floor, the two-person rule, suppression expiry, report-time-only suppression and
audit tamper detection, each as a named behaviour.

## Known limits

**axe-core detects a minority of WCAG failures.** Keyboard navigation, focus order and
screen-reader behaviour are Epic 6 and are not covered by this code. Nothing here should be
read as a statement of conformance. See the "Known limits" section of the integration guide
for the full list, stated plainly.
