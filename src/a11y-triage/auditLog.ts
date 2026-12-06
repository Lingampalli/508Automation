import * as fs from 'fs';
import * as path from 'path';
import { canonicalJson, sha256 } from './util.js';

/**
 * Tamper-evident audit log (S3.3).
 *
 * Append-only JSONL with a hash chain: every record carries the hash of the previous
 * record, so any retroactive edit or deletion breaks verification from that point on.
 * The chain is cheap to compute, cheap to verify, and needs no external service - which
 * matters because it has to survive in an evidence pack long after this pipeline is gone.
 *
 * For a federal audit the question is not only what was found, but who decided what about
 * it, when, and on what basis. That is what this file answers.
 */

export type AuditEvent =
  | 'RUN_STARTED'
  | 'VERDICT'
  | 'VERDICT_CACHED'
  | 'VERDICT_DEGRADED'
  | 'SUPPRESSION_APPLIED'
  | 'SUPPRESSION_EXPIRED'
  | 'SUPPRESSION_REJECTED'
  | 'SUPPRESSION_PARTIAL'
  | 'QUEUED_FOR_REVIEW'
  | 'GATE_PREVIEW'
  | 'RUN_COMPLETED';

export interface AuditRecord {
  seq: number;
  ts: string;
  event: AuditEvent;
  fingerprint: string | null;
  /** 'model:<id>@<promptVersion>' for machine decisions, an identity for human ones, 'system' otherwise. */
  decidedBy: string;
  from: string | null;
  to: string | null;
  buildNumber: string;
  gitSha: string;
  meta: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

const GENESIS = '0'.repeat(64);

export class AuditLog {
  private seq = 0;
  private prevHash = GENESIS;
  private readonly stream: fs.WriteStream;

  constructor(
    private readonly file: string,
    private readonly context: { buildNumber: string; gitSha: string },
    append: boolean
  ) {
    fs.mkdirSync(path.dirname(file), { recursive: true });

    if (append && fs.existsSync(file)) {
      const existing = readRecords(file);
      if (existing.length) {
        const last = existing[existing.length - 1];
        this.seq = last.seq;
        this.prevHash = last.hash;
      }
    } else if (fs.existsSync(file)) {
      fs.rmSync(file);
    }

    this.stream = fs.createWriteStream(file, { flags: 'a' });
  }

  append(
    event: AuditEvent,
    fields: {
      fingerprint?: string | null;
      decidedBy?: string;
      from?: string | null;
      to?: string | null;
      meta?: Record<string, unknown>;
    } = {}
  ): AuditRecord {
    this.seq += 1;
    const base = {
      seq: this.seq,
      ts: new Date().toISOString(),
      event,
      fingerprint: fields.fingerprint ?? null,
      decidedBy: fields.decidedBy ?? 'system',
      from: fields.from ?? null,
      to: fields.to ?? null,
      buildNumber: this.context.buildNumber,
      gitSha: this.context.gitSha,
      meta: fields.meta ?? {},
      prevHash: this.prevHash,
    };
    const hash = sha256(canonicalJson(base));
    const record: AuditRecord = { ...base, hash };
    this.stream.write(`${JSON.stringify(record)}\n`);
    this.prevHash = hash;
    return record;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.stream.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  }

  get path(): string {
    return this.file;
  }
  get length(): number {
    return this.seq;
  }
}

export function readRecords(file: string): AuditRecord[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as AuditRecord);
}

export interface VerifyResult {
  ok: boolean;
  records: number;
  problems: Array<{ seq: number; problem: string }>;
}

/**
 * Recomputes the chain. Catches an edited field, a deleted line, a reordered line and an
 * inserted line, because all four change either a hash or a prevHash linkage.
 */
export function verifyAuditLog(file: string): VerifyResult {
  const records = readRecords(file);
  const problems: VerifyResult['problems'] = [];
  let prev = GENESIS;
  let expectedSeq = 0;

  for (const rec of records) {
    expectedSeq += 1;

    if (rec.seq !== expectedSeq) {
      problems.push({ seq: rec.seq, problem: `expected seq ${expectedSeq} but found ${rec.seq} - a record was inserted, removed or reordered` });
    }
    if (rec.prevHash !== prev) {
      problems.push({ seq: rec.seq, problem: 'prevHash does not match the previous record hash - the chain is broken here' });
    }

    const { hash, ...rest } = rec;
    const recomputed = sha256(canonicalJson(rest));
    if (recomputed !== hash) {
      problems.push({ seq: rec.seq, problem: 'record hash does not match its contents - this record was modified after it was written' });
    }

    prev = rec.hash;
    expectedSeq = rec.seq;
  }

  return { ok: problems.length === 0, records: records.length, problems };
}
