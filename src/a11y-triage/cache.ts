import * as fs from 'fs';
import * as path from 'path';
import type { ModelVerdict, Provenance } from './schema.js';
import { sha256 } from './util.js';

/**
 * Verdict cache (S2.5).
 *
 * Keyed on everything that could change the answer: the finding's identity, the markup
 * and styles that were measured, the prompt version, the model, and whether an image was
 * attached. Change any of those and the cache misses, which is the behaviour you want -
 * a verdict reached under a different rubric is not evidence for this build.
 *
 * Lives on EFS so it survives the ephemeral Jenkins nodes.
 */

export interface CacheEntry {
  key: string;
  fingerprint: string;
  verdict: ModelVerdict;
  provenance: Provenance;
  storedAt: string;
}

export interface CacheKeyInput {
  fingerprint: string;
  contentHash: string;
  promptHash: string;
  promptVersion: string;
  modelId: string;
  imageAttached: boolean;
  verdictSchemaVersion: string;
}

export class VerdictCache {
  private hitCount = 0;
  private missCount = 0;

  constructor(private readonly dir: string | null) {}

  get hits(): number {
    return this.hitCount;
  }
  get misses(): number {
    return this.missCount;
  }
  get enabled(): boolean {
    return this.dir !== null;
  }

  static key(input: CacheKeyInput): string {
    return sha256(
      [
        input.fingerprint,
        input.contentHash,
        input.promptVersion,
        input.promptHash,
        input.modelId,
        input.imageAttached ? 'img' : 'noimg',
        input.verdictSchemaVersion,
      ].join('|')
    ).slice(0, 32);
  }

  private fileFor(fingerprint: string, key: string): string {
    if (!this.dir) throw new Error('cache is disabled');
    return path.join(this.dir, fingerprint.slice(0, 2), `${fingerprint}.${key}.json`);
  }

  get(input: CacheKeyInput): CacheEntry | null {
    if (!this.dir) {
      this.missCount += 1;
      return null;
    }
    const key = VerdictCache.key(input);
    const file = this.fileFor(input.fingerprint, key);
    try {
      const entry = JSON.parse(fs.readFileSync(file, 'utf8')) as CacheEntry;
      if (entry.key !== key) {
        this.missCount += 1;
        return null;
      }
      this.hitCount += 1;
      return entry;
    } catch {
      this.missCount += 1;
      return null;
    }
  }

  put(input: CacheKeyInput, verdict: ModelVerdict, provenance: Provenance): void {
    if (!this.dir) return;
    const key = VerdictCache.key(input);
    const file = this.fileFor(input.fingerprint, key);
    const entry: CacheEntry = {
      key,
      fingerprint: input.fingerprint,
      verdict,
      provenance,
      storedAt: new Date().toISOString(),
    };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Write-then-rename so a concurrent reader never sees a half-written entry.
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(entry, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } catch {
      /* a cache write failure must never fail the run */
    }
  }

  hitRate(): number {
    const total = this.hitCount + this.missCount;
    return total === 0 ? 0 : this.hitCount / total;
  }
}
