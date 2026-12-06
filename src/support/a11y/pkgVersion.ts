import * as fs from 'fs';
import * as path from 'path';

/**
 * Resolves an installed package's version WITHOUT require().
 *
 * Two constraints met at once. `require` and `require.resolve` do not exist in an ES
 * module, so the previous implementation broke under "type": "module". And
 * `require('<pkg>/package.json')` fails anyway on any package whose exports map does not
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
