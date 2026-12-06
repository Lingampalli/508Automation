import * as fs from 'fs';
import * as path from 'path';
import { getConfig, getPiiFields, getRuleset, hasPiiConfig, outputDir, shardId } from './config.js';
import { hasPage } from './pageRef.js';
import { isInstalled, pkgVersion } from './pkgVersion.js';
import { getScenarioContext } from './scenarioContext.js';

/**
 * One-shot wiring diagnostic.
 *
 * Integration into an existing framework fails in quiet ways: a page accessor that was
 * never wired, a a11y/ folder that is not at the repo root, a Before hook that collects
 * tags but never hands them over. Each of those produces zero scans and no error. This
 * prints the state of every assumption instead.
 *
 * Call it once from your BeforeAll while integrating, then delete the call:
 *
 *   import { a11ySelfCheck } from './support/a11y';
 *   BeforeAll(() => { a11ySelfCheck({ throwOnError: false }); });
 */

export interface SelfCheckResult {
  ok: boolean;
  problems: string[];
  warnings: string[];
  lines: string[];
}

export function a11ySelfCheck(options: { throwOnError?: boolean; silent?: boolean } = {}): SelfCheckResult {
  const problems: string[] = [];
  const warnings: string[] = [];
  const lines: string[] = [];
  const add = (s: string): void => {
    lines.push(s);
  };

  add('AIDE-508 self check');

  // 1. Config discovery. config.ts walks up from its own location looking for
  //    a11y/config.json, then falls back to cwd. A silent fallback is the usual cause of
  //    "my ruleset edits do nothing".
  try {
    const cfg = getConfig();
    add(`  config         v${cfg.configVersion}  mode=${cfg.scan.mode}  dedupe=${cfg.scan.dedupe}`);
    if (cfg.scan.mode === 'off') warnings.push('scan.mode is "off", so nothing will be scanned');
  } catch (err) {
    problems.push(`a11y/config.json not found or unreadable: ${(err as Error).message}`);
    add('  config         NOT FOUND');
  }

  // 2. Rule profile, including the disabled-rule contract.
  try {
    const rs = getRuleset();
    add(`  ruleset        v${rs.profileVersion}  tags=${rs.tags.join(',')}  disabled=${(rs.disabledRules ?? []).length}`);
  } catch (err) {
    problems.push(`a11y/ruleset.json is missing or invalid: ${(err as Error).message}`);
    add('  ruleset        INVALID');
  }

  // 3. Redaction config. Absent means redaction is OFF, with no error anywhere.
  if (hasPiiConfig()) {
    const pii = getPiiFields();
    add(
      `  redaction      on  (${pii.attributeNames.length} attr, ${pii.inputNamePatterns.length} field, ` +
        `${pii.freeTextPatterns.length} pattern rule(s))`
    );
  } else {
    warnings.push(
      'a11y/pii-fields.json is MISSING, so redaction is disabled. Page markup, accessible names and axe ' +
        'failure prose will be written to artifacts verbatim. Copy the file, or add an empty one on purpose.'
    );
    add('  redaction      OFF - a11y/pii-fields.json not found');
  }

  // 4. Output directory. Required in CI; a local default is fine.
  const out = outputDir();
  add(`  output dir     ${out}`);
  if (!process.env.A11Y_OUT_DIR) {
    warnings.push('A11Y_OUT_DIR is not set; falling back to ./artifacts/a11y. In Jenkins this MUST point at the parent build folder.');
  }
  try {
    fs.mkdirSync(out, { recursive: true });
    const probe = path.join(out, `.writable.${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe);
    add('  writable       yes');
  } catch (err) {
    problems.push(`output dir is not writable: ${(err as Error).message}`);
    add('  writable       NO');
  }

  add(`  shard id       ${shardId()}${process.env.A11Y_SHARD_ID ? '' : '  (A11Y_SHARD_ID not set)'}`);

  // 4. The page accessor: the one thing you had to wire by hand.
  if (hasPage()) {
    add('  page accessor  wired, page is open');
  } else {
    warnings.push(
      'no open page right now. If you called this from BeforeAll that is expected. If you called it from a ' +
        'Before hook after your browser is up, pageRef.ts is not wired - see docs/AIDE-508-integration.md.'
    );
    add('  page accessor  no page available at this moment');
  }

  // 5. Scenario context. This is the trap for a framework that already collects scenario
  //    name and tags: unless your Before hook calls setScenarioContext, tags arrive empty
  //    and tagged mode silently scans nothing.
  const ctx = getScenarioContext();
  if (ctx.scenarioName === 'unknown' && ctx.scenarioTags.length === 0) {
    warnings.push(
      'scenario context is empty. From BeforeAll that is expected. From inside a scenario it means your Before ' +
        'hook is not calling setScenarioContext({ scenarioName, scenarioTags, featureUri }) - in tagged mode ' +
        'nothing will ever be scanned, with no error.'
    );
    add('  scenario ctx   empty');
  } else {
    add(`  scenario ctx   "${ctx.scenarioName}"  tags=[${ctx.scenarioTags.join(', ')}]`);
  }

  // 6. Dependencies.
  for (const dep of ['axe-core', '@axe-core/playwright']) {
    if (!isInstalled(dep)) {
      problems.push(`${dep} is not installed`);
      add(`  ${dep.padEnd(22)} MISSING`);
      continue;
    }
    const v = pkgVersion(dep);
    add(`  ${dep.padEnd(22)} ${v}`);
    if (v === 'unknown') {
      warnings.push(`${dep} is installed but its version could not be read; artifacts will record "unknown"`);
    }
  }

  const ok = problems.length === 0;
  if (!options.silent) {
    // eslint-disable-next-line no-console
    console.log(`\n${lines.join('\n')}`);
    for (const w of warnings) {
      // eslint-disable-next-line no-console
      console.warn(`  warn  ${w}`);
    }
    for (const p of problems) {
      // eslint-disable-next-line no-console
      console.error(`  ERROR ${p}`);
    }
    // eslint-disable-next-line no-console
    console.log(ok ? '  -> wiring looks correct\n' : '  -> wiring is incomplete\n');
  }

  if (!ok && options.throwOnError) {
    throw new Error(`[a11y] self check failed:\n  - ${problems.join('\n  - ')}`);
  }

  return { ok, problems, warnings, lines };
}
