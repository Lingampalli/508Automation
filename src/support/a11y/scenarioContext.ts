/**
 * Current-scenario context.
 *
 * The scan layer needs the scenario name, tags and feature URI to stamp into artifacts.
 * Your World is not used to carry the page, so we do not assume it carries this either -
 * the hooks module sets it here at Before and clears it at After.
 */

export interface ScenarioContext {
  scenarioName: string;
  scenarioTags: string[];
  featureUri: string;
  /** Set once a scan has run in this scenario, so the teardown hook does not duplicate it. */
  scanned: boolean;
  /** Explicit page keys already scanned in this scenario, for multi-state scenarios. */
  scannedKeys: string[];
}

let current: ScenarioContext = emptyContext();

function emptyContext(): ScenarioContext {
  return { scenarioName: 'unknown', scenarioTags: [], featureUri: 'unknown', scanned: false, scannedKeys: [] };
}

export function setScenarioContext(ctx: Omit<ScenarioContext, 'scanned' | 'scannedKeys'>): void {
  current = { ...ctx, scanned: false, scannedKeys: [] };
}

export function getScenarioContext(): ScenarioContext {
  return current;
}

export function markScanned(key: string): void {
  current.scanned = true;
  if (key && current.scannedKeys.indexOf(key) < 0) current.scannedKeys.push(key);
}

export function clearScenarioContext(): void {
  current = emptyContext();
}

/**
 * True when the scenario carries the @a11y tag.
 *
 * Tolerant of how your own Before hook already stores tags: cucumber hands you
 * `scenario.pickle.tags` as objects with a `.name` of '@a11y', but a hook that normalised
 * them will have stripped the '@', and some frameworks lower-case them. All of these are
 * accepted, because the alternative is a silent no-op where tagged mode scans nothing and
 * nobody can see why:
 *
 *   '@a11y'  'a11y'  '@A11Y'  '@a11y:strict'  'a11y:strict'
 */
export function hasA11yTag(tags: string[]): boolean {
  return tags.some((raw) => {
    if (typeof raw !== 'string') return false;
    const t = raw.trim().toLowerCase().replace(/^@/, '');
    return t === 'a11y' || t.startsWith('a11y:');
  });
}
