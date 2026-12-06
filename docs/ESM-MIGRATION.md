# ESM migration — fixing ERR_MODULE_NOT_FOUND

## The error

```
node:internal/modules/esm/resolve
Error [ERR_MODULE_NOT_FOUND]: Cannot find module '<...>/dist/a11y-triage/auditLog'
  imported from <...>/dist/a11y-triage/cli.js
```

Node's ESM resolver does not infer a file extension. `require('./auditLog')` finds
`auditLog.js`; `import './auditLog'` does not. So in any package that is ESM — a
`"type": "module"` in `package.json`, or a `.mjs` entry point — the first relative import
these sources hit fails, and `auditLog` is simply the alphabetically unlucky first one.

Three further constructs do not exist in an ES module and had to go with it: `__dirname`,
`require()` and `require.resolve()`.

## The fix

`scripts/esm-fix.cjs` applies all of it. It is idempotent, it only rewrites import lines, and
it preserves local edits — run it on your own tree rather than taking replacement files.

```bash
node scripts/esm-fix.cjs            # report
node scripts/esm-fix.cjs --write    # apply
npm run build
```

### Running it inside a host framework

The defaults assume this repo's layout (`src/support/a11y`, `src/a11y-triage`). A framework
that copied the folders elsewhere passes them explicitly. For a working directory holding
`support/a11y/` and `a11y-triage/` at its root:

```bash
cd <framework root>
node "<path to>/aide508/scripts/esm-fix.cjs" support/a11y a11y-triage
node "<path to>/aide508/scripts/esm-fix.cjs" support/a11y a11y-triage --write
```

The script does not need to live in the framework — it resolves targets against the working
directory, so invoking it by absolute path from the framework root is enough.

Scope is deliberate. Given no arguments it touches only the AIDE-508 directories, never the
framework's own step definitions, hooks, world or page objects, and it renames test files only
under `--rename-tests`.

### What it changes

- Every relative import specifier gains `.js`, or `/index.js` for a directory import.
- `support/a11y/config.ts`: `repoRoot()` resolves via `A11Y_REPO_ROOT`, then by walking up
  from `process.cwd()`, instead of `__dirname`.
- `support/a11y/pkgVersion.ts`: reads `node_modules/<name>/package.json` with `fs` instead of
  `require`. This also fixes `axePlaywright: "unknown"` in every scan artifact —
  `@axe-core/playwright`'s exports map blocks `require('<pkg>/package.json')` regardless of
  module system.
- `a11y-triage/cli.ts`: the runtime `require('dns')` and the lazy `require('./reviewPage')`
  become static imports.

All of this is valid under CommonJS too, so a migrated tree builds and runs under either
setting of `"type"`.

## What else the framework needs

**`a11y/` must be reachable from the working directory.** `repoRoot()` can no longer use
`__dirname`, so it walks up from `process.cwd()` looking for `a11y/config.json`. Cucumber runs
from the repo root and Jenkins' cwd is the workspace root, so `a11y/` at the framework root
works, including when a command runs from a subdirectory. Set `A11Y_REPO_ROOT` only if cwd can
sit outside the repo; it is ignored unless it really contains `a11y/config.json`.

**Dependencies.** The two folders import exactly these externals:
`@aws-sdk/client-bedrock-runtime`, `yaml`, `zod`, `@axe-core/playwright`, `axe-core`,
`@cucumber/cucumber`, `@playwright/test`, plus the builtins `fs`, `path`, `crypto` and
`node:dns`.

**Do not copy `test/` in.** The harness is CommonJS (`.cjs`) and belongs to this package only.

**No tsconfig change.** `target: es2022` with `module`/`moduleResolution: nodenext` is correct,
and no `lib` key is needed.

**Nothing crosses between the two folders.** `support/a11y` and `a11y-triage` are
self-contained; the only relative imports that reach outside either folder are the three usage
examples in `pageRef.ts`, which are inside a doc comment. So the folders can be relocated
together without rewriting paths between them.

## ESM and CommonJS in one project

They coexist, with one asymmetry that matters on Node 18.

- `"type"` in `package.json` sets the default for `.js` only. `.mjs` is always ESM and `.cjs`
  is always CommonJS whatever `"type"` says. TypeScript has the same pair in `.mts` / `.cts`.
- **ESM importing CommonJS** works on every Node version. Default import always; named imports
  work when Node's static lexer can see them.
- **CommonJS requiring ESM** does not work on Node 18. `require(esm)` arrived in Node 22.12 and
  20.19, and only for a graph with no top-level await. Verified: `ERR_REQUIRE_ESM` on 18.20.8,
  passing on 22.23.5.
- The bridge that works everywhere is dynamic `await import()`.

Consequence for this package: it is CommonJS (no `"type"`), and `npm test` works because the
`.cjs` harness requires a CommonJS build. Adding `"type": "module"` here would break
`npm test` on Node 18 while passing on Node 22 — so it would fail in CI and not on a laptop.
`engines` currently allows `>=18.18.0`.

With `moduleResolution: nodenext`, TypeScript *requires* extensions on relative imports and
reports `TS2835` without them. A build that accepts extensionless relative imports is not
using `nodenext`, or is transpiling without type checking — in which case the failure surfaces
at runtime as `ERR_MODULE_NOT_FOUND` instead.

## Verification

Reproduced and fixed in a simulated framework with `support/a11y/`, `a11y-triage/` and `a11y/`
at the root and `"type": "module"`: before, the build was clean and the CLI died on
`auditLog`; after, the build was clean and `validate-ruleset` ran. The scan layer loaded from a
real `.mjs` with 44 exports and resolved `axe-core 4.14.1` and `@axe-core/playwright 4.14.1`.
All six test suites pass — 102 tests — in isolation and in the order `npm test` uses.
