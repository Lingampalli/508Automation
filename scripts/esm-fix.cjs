#!/usr/bin/env node
/*
 * esm-fix: make the AIDE-508 sources work in an ESM project ("type": "module").
 *
 * Run it on your own tree rather than taking replacement files, so your local edits are
 * preserved. It is idempotent - running it twice changes nothing the second time.
 *
 *   node scripts/esm-fix.cjs            # report what it would change
 *   node scripts/esm-fix.cjs --write    # apply
 *
 * Four things need fixing for ESM, and all four are safe under CommonJS too, so this is a
 * one-way migration with no downside if you later switch back:
 *
 *  1. Relative imports need explicit file extensions. Node's ESM resolver does not guess
 *     ".js" or "/index.js" the way require() does, which is what produces
 *     ERR_MODULE_NOT_FOUND on the first local import it hits.
 *  2. __dirname does not exist in an ES module. config.ts used it to locate the repo root.
 *  3. require() and require.resolve() do not exist either. pkgVersion.ts used both.
 *  4. A lazy require() and a runtime require('dns') in cli.ts become static imports.
 *
 * Comments are left alone, so the usage examples in pageRef.ts still read naturally.
 */

const fs = require('fs');
const path = require('path');

const WRITE = process.argv.includes('--write');
const RENAME_TESTS = process.argv.includes('--rename-tests');
const ROOT = process.cwd();

/*
 * Scope is explicit, because this script is meant to be run inside a host framework too.
 *
 * Given no arguments it touches only the AIDE-508 directories. It must never rewrite a
 * framework's own step definitions, hooks, world or page objects just because they sit under
 * src/ - those are not ours to migrate, and a surprise diff across someone's whole suite is
 * how a useful codemod gets distrusted. Pass directories explicitly if the files were copied
 * somewhere other than the defaults.
 */
const DEFAULT_TARGETS = [
  path.join('src', 'support', 'a11y'),
  path.join('src', 'a11y-triage'),
];

const requested = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const TARGETS = (requested.length ? requested : DEFAULT_TARGETS)
  .map((p) => path.resolve(ROOT, p))
  .filter((p) => {
    if (fs.existsSync(p)) return true;
    if (requested.length) console.error(`  skipped (not found): ${path.relative(ROOT, p)}`);
    return false;
  });

if (!TARGETS.length) {
  console.error(`Found none of the AIDE-508 source directories under ${ROOT}.`);
  console.error('Pass the directories explicitly, e.g.:');
  console.error('  node esm-fix.cjs src/support/a11y src/a11y-triage --write');
  process.exit(1);
}

const changes = [];
const allFiles = [];
let importsFixed = 0;

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.ts')) allFiles.push(full);
  }
}

/* Locate one of our own files among the scanned set, by path suffix, so a host framework that
 * placed them under a different parent still gets the structural fixes. */
function findFile(...suffix) {
  const tail = path.join(...suffix);
  return allFiles.find((f) => f.endsWith(tail)) || null;
}

/* ---- 1. relative import specifiers ---- */
function fixImports(file) {
  const original = fs.readFileSync(file, 'utf8');
  const dir = path.dirname(file);
  let count = 0;

  const out = original
    .split('\n')
    .map((line) => {
      const t = line.trimStart();
      // Never rewrite example code inside comments.
      if (t.startsWith('*') || t.startsWith('//') || t.startsWith('/*')) return line;

      return line.replace(/(from\s+)'(\.{1,2}\/[^']*)'/g, (whole, lead, spec) => {
        if (spec.endsWith('.js') || spec.endsWith('.json')) return whole;
        const target = path.resolve(dir, spec);
        // A directory import must become /index.js; a module import becomes .js.
        const suffix = fs.existsSync(target) && fs.statSync(target).isDirectory() ? '/index.js' : '.js';
        count += 1;
        return `${lead}'${spec}${suffix}'`;
      });
    })
    .join('\n');

  if (count > 0) {
    importsFixed += count;
    changes.push({ file: path.relative(ROOT, file), what: `${count} relative import specifier(s)` });
    if (WRITE) fs.writeFileSync(file, out, 'utf8');
  }
}

/* ---- 2. __dirname in config.ts ---- */
function fixRepoRoot() {
  const file = findFile('support', 'a11y', 'config.ts');
  if (!file) return;
  const s = fs.readFileSync(file, 'utf8');
  // Detect by a sentinel from the replacement, not by the string "__dirname", which also
  // appears in the replacement's own comment and would make this non-idempotent.
  if (s.includes('A11Y_REPO_ROOT')) return;
  if (!s.includes('__dirname')) return;

  const start = s.indexOf('function repoRoot(): string {');
  if (start < 0) {
    changes.push({ file: path.relative(ROOT, file), what: 'MANUAL: __dirname present but repoRoot() not found' });
    return;
  }
  const end = s.indexOf('\n}', start) + 2;

  const replacement = `function repoRoot(): string {
  // Resolved WITHOUT __dirname, which does not exist in an ES module. Order:
  //   1. A11Y_REPO_ROOT, if it names a folder that really holds a11y/config.json
  //   2. walk up from the working directory (in Jenkins, cwd IS the workspace root)
  //   3. cwd, so getConfig's own readJson throws naming the exact path it tried
  const explicit = process.env.A11Y_REPO_ROOT;
  if (explicit && fs.existsSync(path.join(explicit, 'a11y', 'config.json'))) return explicit;

  let dir = process.cwd();
  for (let i = 0; i < 10; i += 1) {
    if (fs.existsSync(path.join(dir, 'a11y', 'config.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}
`;
  changes.push({ file: path.relative(ROOT, file), what: 'repoRoot() no longer uses __dirname' });
  if (WRITE) fs.writeFileSync(file, s.slice(0, start) + replacement + s.slice(end), 'utf8');
}

/* ---- 3. require() in pkgVersion.ts ---- */
const PKG_VERSION = `import * as fs from 'fs';
import * as path from 'path';

/**
 * Resolves an installed package's version WITHOUT require().
 *
 * Two constraints met at once. \`require\` and \`require.resolve\` do not exist in an ES
 * module, so the previous implementation broke under "type": "module". And
 * \`require('<pkg>/package.json')\` fails anyway on any package whose exports map does not
 * expose it - @axe-core/playwright is one - which silently wrote "unknown" into the
 * tooling block of every scan artifact.
 *
 * Reading node_modules/<name>/package.json off disk answers both: no require, and the
 * exports map is irrelevant because we never ask the resolver.
 */
function findPackageJson(name: string): string | null {
  const segments = name.split('/');
  let dir = process.cwd();
  for (let i = 0; i < 12; i += 1) {
    const candidate = path.join(dir, 'node_modules', ...segments, 'package.json');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function pkgVersion(name: string): string {
  const file = findPackageJson(name);
  if (!file) return 'unknown';
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: string };
    return parsed.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export function isInstalled(name: string): boolean {
  return findPackageJson(name) !== null;
}
`;

function fixPkgVersion() {
  const file = findFile('support', 'a11y', 'pkgVersion.ts');
  if (!file) return;
  const s = fs.readFileSync(file, 'utf8');
  // Same reasoning: the replacement's doc comment mentions require(), so match on a
  // sentinel from the new code instead.
  if (s.includes('function findPackageJson')) return;
  if (!/require\(|require\.resolve/.test(s)) return;
  changes.push({ file: path.relative(ROOT, file), what: 'rewritten to resolve versions without require()' });
  if (WRITE) fs.writeFileSync(file, PKG_VERSION, 'utf8');
}

/* ---- 4. require() in cli.ts ---- */
/**
 * Insert `importLine` after the last top-level import, unless `alreadyThere` matches.
 *
 * Anchoring to a specific neighbouring import (an earlier version of this script anchored the
 * reviewPage import to the scanReport one) breaks on any copy that happens not to contain that
 * neighbour: the insertion silently no-ops while the require it replaces has already been
 * deleted, leaving an undefined identifier. Returns null when it cannot place the line, so the
 * caller can decline to remove anything.
 */
function addImport(s, importLine, alreadyThere) {
  if (alreadyThere.test(s)) return s;
  const lines = s.split('\n');
  let last = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^import\b.*;\s*$/.test(lines[i])) last = i;
    // Stop at the first statement that ends the leading import block.
    if (last >= 0 && /^(export|function|const|let|var|class|async|interface|type)\b/.test(lines[i])) break;
  }
  if (last === -1) {
    // No imports at all: place after a shebang if present, otherwise at the very top.
    const at = lines[0] && lines[0].startsWith('#!') ? 1 : 0;
    lines.splice(at, 0, importLine);
    return lines.join('\n');
  }
  lines.splice(last + 1, 0, importLine);
  return lines.join('\n');
}

function fixCli() {
  const file = findFile('a11y-triage', 'cli.ts');
  if (!file) return;
  let s = fs.readFileSync(file, 'utf8');
  const before = s;

  // Each require is replaced import-first: if the import cannot be placed, the require stays,
  // because a file that still uses require() is merely un-migrated, while one whose require was
  // removed without a replacement does not compile at all.
  if (s.includes("const dns = require('dns')")) {
    const withImport = addImport(s, "import * as dns from 'node:dns';", /^import \* as dns from/m);
    if (withImport) {
      s = withImport.replace(
        /\n\s*\/\/ eslint-disable-next-line @typescript-eslint\/no-var-requires, global-require\n\s*const dns = require\('dns'\) as typeof import\('dns'\);/,
        ''
      );
    }
  }

  if (/const \{ renderReviewPage \} = require\('\.\/reviewPage'\)/.test(s)) {
    const withImport = addImport(
      s,
      "import { renderReviewPage } from './reviewPage.js';",
      /^import \{ renderReviewPage \}/m
    );
    if (withImport) {
      s = withImport.replace(
        /\n\s*\/\/ Lazy import to keep the render path free of engine dependencies\.\n\s*\/\/ eslint-disable-next-line @typescript-eslint\/no-var-requires, global-require\n\s*const \{ renderReviewPage \} = require\('\.\/reviewPage'\);/,
        ''
      );
    }
  }

  if (s !== before) {
    changes.push({ file: path.relative(ROOT, file), what: 'require() calls replaced with static imports' });
    if (WRITE) fs.writeFileSync(file, s, 'utf8');
  }
}

/* ---- 5. the .js test harness becomes .cjs ---- */
function renameTests() {
  if (!RENAME_TESTS) return;
  const dir = path.join(ROOT, 'test');
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.test.js') && name !== 'make-fixtures.js') continue;
    const from = path.join(dir, name);
    const to = path.join(dir, `${name.slice(0, -3)}.cjs`);
    changes.push({ file: `test/${name}`, what: `rename to ${path.basename(to)} (it uses require())` });
    if (WRITE) fs.renameSync(from, to);
  }
}

for (const t of TARGETS) walk(t);
for (const f of allFiles) fixImports(f);
fixRepoRoot();
fixPkgVersion();
fixCli();
renameTests();

if (!changes.length) {
  console.log('Nothing to change - these sources are already ESM-safe.');
  process.exit(0);
}

console.log(`Scope: ${TARGETS.map((t) => path.relative(ROOT, t) || '.').join(', ')}`);
console.log(`${WRITE ? 'Applied' : 'Would apply'} ${changes.length} change(s):\n`);
for (const c of changes) console.log(`  ${c.file}\n      ${c.what}`);
console.log(`\n  relative import specifiers: ${importsFixed}`);

if (!WRITE) {
  console.log('\nNothing was written. Re-run with --write to apply.');
} else {
  console.log('\nNow rebuild:  npm run build');
  if (RENAME_TESTS) console.log('Update the "test" scripts in package.json to the .cjs names.');
}
