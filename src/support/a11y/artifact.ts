import * as fs from 'fs';
import * as path from 'path';
import { outputDir, shardId } from './config.js';
import type { ScanArtifact, RunContext } from './types.js';

/**
 * Artifact layout on the shared EFS build folder (S1.7).
 *
 *   <A11Y_OUT_DIR>/
 *     scans/<scanId>.json              one per page-state, schema-validated at triage ingest
 *     screenshots/<scanId>.full.png
 *     screenshots/<fingerprint>.png
 *     shards/<shardId>.<pid>.json      what this worker produced, for missing-shard detection
 *
 * Child jobs all write into the parent build's folder, so A11Y_OUT_DIR is set by the
 * Jenkins stage rather than reconstructed here. Nothing in this module invents a path.
 *
 * One file per scan and one file per worker means no two Cucumber workers ever write the
 * same file, so no locking and no lost entries under parallel execution.
 */

export function scansDir(): string {
  return path.join(outputDir(), 'scans');
}
export function screenshotsDir(): string {
  return path.join(outputDir(), 'screenshots');
}
export function shardsDir(): string {
  return path.join(outputDir(), 'shards');
}

export function sanitiseForFilename(input: string, max = 80): string {
  const cleaned = input
    .replace(/^https?:\/\//, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
  return (cleaned || 'page').slice(0, max);
}

export function buildRunContext(): RunContext {
  return {
    buildNumber: process.env.A11Y_BUILD_NUMBER || process.env.PARENT_BUILD_NUMBER || process.env.BUILD_NUMBER || 'local',
    shardId: shardId(),
    jobName: process.env.JOB_NAME || 'local',
    nodeName: process.env.NODE_NAME || process.env.HOSTNAME || 'local',
    gitSha: process.env.GIT_COMMIT || process.env.A11Y_GIT_SHA || 'unknown',
    gitBranch: process.env.GIT_BRANCH || process.env.BRANCH_NAME || 'unknown',
    environment: process.env.TEST_ENV || process.env.ENVIRONMENT || 'unknown',
    regressionType: process.env.REGRESSION_TYPE || 'unknown',
    startedAt: new Date().toISOString(),
  };
}

export function writeScanArtifact(artifact: ScanArtifact): string {
  const dir = scansDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${artifact.scanId}.json`);
  fs.writeFileSync(file, JSON.stringify(artifact, null, 2), 'utf8');
  recordShardEntry(artifact);
  return file;
}

interface ShardEntry {
  scanId: string;
  pageKey: string;
  file: string;
  violationCount: number;
  nodeCount: number;
}

const produced: ShardEntry[] = [];
let shardRun: RunContext | null = null;

function recordShardEntry(artifact: ScanArtifact): void {
  shardRun = artifact.run;
  produced.push({
    scanId: artifact.scanId,
    pageKey: artifact.page.pageKey,
    file: path.join('scans', `${artifact.scanId}.json`),
    violationCount: artifact.violations.length,
    nodeCount: artifact.violations.reduce((n, v) => n + v.nodes.length, 0),
  });
  // Rewrite on every scan rather than only at AfterAll, so a worker killed mid-run
  // still leaves a usable record of what it got through.
  flushShardManifest();
}

export function flushShardManifest(): void {
  if (!shardRun || produced.length === 0) return;
  const dir = shardsDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sanitiseForFilename(shardRun.shardId, 40)}.${process.pid}.json`);
  const payload = {
    schemaVersion: 'shard.v1' as const,
    run: shardRun,
    scans: produced,
    completedAt: new Date().toISOString(),
  };
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
}

export function producedCount(): number {
  return produced.length;
}
