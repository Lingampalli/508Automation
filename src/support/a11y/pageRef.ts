/**
 * THE ONE FILE YOU WIRE.
 *
 * Your framework keeps the Playwright Page in a module-level singleton that step
 * definitions import, rather than hanging it off the Cucumber World. The a11y layer
 * never guesses where that lives - it asks here.
 *
 * Replace the body of getPage() with a re-export of your existing accessor. Typical
 * shapes, pick the one that matches your repo:
 *
 *   // a) a mutable fixture object
 *   import { pageFixture } from '../../hooks/pageFixture';
 *   export function getPage(): Page { return pageFixture.page; }
 *
 *   // b) a direct exported binding reassigned in Before()
 *   import { page } from '../../hooks/browserHooks';
 *   export function getPage(): Page { return page; }
 *
 *   // c) a getter function
 *   import { getCurrentPage } from '../../support/browser';
 *   export function getPage(): Page { return getCurrentPage(); }
 *
 * Note on shape (b): a plain `export let page` reassigned inside a hook works through
 * a live ES binding under tsc+CommonJS, but only if consumers import the binding and
 * never destructure it. If your hooks do `const { page } = require(...)` anywhere,
 * switch to shape (a) - a fixture object is reassignment-safe and is what we recommend.
 */

import type { Page } from '@playwright/test';

/* eslint-disable @typescript-eslint/no-explicit-any */

let injected: (() => Page) | null = null;

/**
 * Optional programmatic wiring, for when you would rather not edit this file.
 * Call once from your BeforeAll or from your existing hooks module:
 *
 *   import { setPageAccessor } from './support/a11y';
 *   setPageAccessor(() => pageFixture.page);
 */
export function setPageAccessor(accessor: () => Page): void {
  injected = accessor;
}

export function getPage(): Page {
  if (injected) {
    const p = injected();
    if (!p) throw new Error('[a11y] The injected page accessor returned a falsy value. Is the browser session open?');
    return p;
  }

  // ---------------------------------------------------------------------------
  // WIRE ME: replace this throw with your own import, per the examples above.
  // ---------------------------------------------------------------------------
  throw new Error(
    '[a11y] No Playwright Page accessor configured.\n' +
      'Either edit src/support/a11y/pageRef.ts to return your page singleton, or call\n' +
      "setPageAccessor(() => <yourPage>) once from your BeforeAll hook."
  );
}

/** True when a page is currently available, without throwing. Used by the teardown hook. */
export function hasPage(): boolean {
  try {
    const p = getPage();
    return Boolean(p) && !p.isClosed();
  } catch {
    return false;
  }
}
