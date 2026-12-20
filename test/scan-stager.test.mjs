import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openPlanStore } from '../plan-store.mjs';
import { stageScanToPlan } from '../scan-stager.mjs';

test('scan staging writes bounded SQLite batches and preserves partial-scan issues', async (context) => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'file-organizer-stage-fixture-'));
  const store = await openPlanStore({ databasePath: join(tempRoot, 'plans.sqlite') });
  context.after(async () => {
    store.close();
    await rm(tempRoot, { recursive: true, force: true });
  });
  const planId = store.createPlan({
    rootPath: join(tempRoot, 'selected-fixture'),
    rootIdentity: { device: '1', file: '2', mtimeNs: '3', ctimeNs: '4' },
    scopeMode: 'preserve',
  });
  let largestObservedBatch = 0;
  const writeEntryBatch = store.insertEntryBatch.bind(store);
  const writeIssueBatch = store.insertIssueBatch.bind(store);
  store.insertEntryBatch = (id, version, records) => {
    largestObservedBatch = Math.max(largestObservedBatch, records.length);
    return writeEntryBatch(id, version, records);
  };
  store.insertIssueBatch = (id, version, issues) => {
    largestObservedBatch = Math.max(largestObservedBatch, issues.length);
    return writeIssueBatch(id, version, issues);
  };

  const scanner = async (root, callbacks) => {
    for (let index = 0; index < 130; index += 1) {
      await callbacks.onFile({ path: `file-${String(index).padStart(3, '0')}.txt`, name: `file-${index}.txt`, size: index });
    }
    await callbacks.onDirectory({ path: 'existing', name: 'existing', protected: false });
    for (let index = 0; index < 70; index += 1) {
      await callbacks.onUnsupported({ path: `link-${index}`, kind: 'reparse', reason: 'Fixture reparse entry.' });
    }
    return {
      root,
      rootIdentity: { device: '1', file: '2', mtimeNs: '3', ctimeNs: '4' },
      summary: {
        files: 130, directories: 1, bytes: 8385, protectedFiles: 0, protectedDirectories: 0,
        detectedProjectCount: 0, detectedProjects: [], symlinksSkipped: 0, reparsePointsSkipped: 70,
        inaccessibleEntries: 0, unsupportedEntries: 70, changedEntries: 0, changedDirectories: 0,
        complete: false, samples: [], unsupportedSamples: [],
      },
    };
  };
  const result = await stageScanToPlan(store, planId, 1, join(tempRoot, 'selected-fixture'), { scanner });
  assert.deepEqual(result.staging, { entryBatchesWritten: 3, issueBatchesWritten: 2 });
  assert.ok(largestObservedBatch <= 64);
  assert.equal(store.getPlan(planId).status, 'partial');
  assert.equal(store.getPlan(planId).scan_complete, 0);
  assert.equal(store.getPlan(planId).root_identity.device, '1');
  assert.equal(store.listEntries(planId, 1, { limit: 500 }).length, 131);
  assert.equal(store.listIssues(planId, 1, { limit: 100 }).length, 70);
});

test('cancelled scans persist cancellation state and cannot produce a ready plan', async (context) => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'file-organizer-stage-cancel-'));
  const store = await openPlanStore({ databasePath: join(tempRoot, 'plans.sqlite') });
  context.after(async () => {
    store.close();
    await rm(tempRoot, { recursive: true, force: true });
  });
  const planId = store.createPlan({ rootPath: join(tempRoot, 'selected-fixture'), scopeMode: 'tree' });
  const scanner = async (_root, callbacks) => {
    await callbacks.onFile({ path: 'file.txt', name: 'file.txt', size: 1 });
    throw Object.assign(new Error('Scan cancelled.'), { name: 'AbortError' });
  };
  await assert.rejects(stageScanToPlan(store, planId, 1, join(tempRoot, 'selected-fixture'), { scanner }), { name: 'AbortError' });
  assert.equal(store.getPlan(planId).status, 'cancelled');
  assert.throws(() => store.setStatus(planId, 1, 'preview_ready', { scanComplete: true, digest: 'c'.repeat(64) }), /active scan\/planning/i);
});
