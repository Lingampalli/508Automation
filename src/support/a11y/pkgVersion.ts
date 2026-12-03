import * as fs from 'fs';
import * as path from 'path';

/**
 * Resolves an installed package's version.
 *
 * The obvious `require('<pkg>/package.json').version` fails on any package whose
 * package.json declares an `exports` map that does not expose it - which includes
 * @axe-core/playwright. That failure is silent and produces `"unknown"` in the tooling
 * block of every scan artifact, which is a provenance gap: an auditor cannot tell which
 * version of the scanner produced the evidence.
 *
 * So: try the direct require, then fall back to resolving the module and walking up for
 * the nearest named package.json.
 */
export function pkgVersion(name: string): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const direct = require(`${name}/package.json`) as { version?: string };
    if (direct?.version) return direct.version;
  } catch {
    /* ERR_PACKAGE_PATH_NOT_EXPORTED, or not installed */
  }

  try {
    let dir = path.dirname(require.resolve(name));
    for (let i = 0; i < 8; i += 1) {
      const candidate = path.join(dir, 'package.json');
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { name?: string; version?: string };
        if (parsed.name && parsed.version) return parsed.version;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* not resolvable at all */
  }

  return 'unknown';
}

export function isInstalled(name: string): boolean {
  try {
    require.resolve(name);
    return true;
  } catch {
    return false;
  }
}
