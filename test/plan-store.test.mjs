import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultPlanDatabasePath, openPlanStore } from '../plan-store.mjs';

async function fixture(context) {
  const root = await mkdtemp(join(tmpdir(), 'file-organizer-plan-store-'));
  const stores = [];
  context.after(async () => {
    for (const store of stores) store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, track: (store) => stores.push(store) };
}

test('SQLite creates a disk-backed database, migrates schema, and persists plan entries across reopen', async (context) => {
  const { root, track } = await fixture(context);
  const databasePath = join(root, 'state', 'plans.sqlite');
  const store = await openPlanStore({ databasePath });
  track(store);
  assert.equal(store.databasePath, databasePath);
  const planId = store.createPlan({ planId: 'plan-a', rootPath: join(root, 'selected'), scopeMode: 'preserve' });
  assert.equal(planId, 'plan-a');
  store.insertEntryBatch(planId, 1, [{
    path: 'report.csv', name: 'report.csv', extension: '.csv', size: 12,
    identity: { device: '2', file: '44' }, mtimeNs: '1234567890123', ctimeNs: '1234567890999',
  }]);
  assert.equal((await stat(databasePath)).isFile(), true);
  assert.match((await readFile(databasePath)).subarray(0, 16).toString('ascii'), /^SQLite format 3/);
  store.close();

  const reopened = await openPlanStore({ databasePath });
  track(reopened);
  const summary = reopened.getPlan(planId);
  assert.equal(summary.status, 'scanning');
  assert.equal(summary.counts.files, 1);
  const [entry] = reopened.listEntries(planId, 1);
  assert.equal(entry.relative_path, 'report.csv');
  assert.equal(entry.size_bytes, '12');
  assert.equal(entry.mtime_ns, '1234567890123');
  reopened.close();
});

test('SQLite staging is bounded, incomplete scans cannot become preview-ready, and pages are stable', async (context) => {
  const { root, track } = await fixture(context);
  const store = await openPlanStore({ databasePath: join(root, 'plans.sqlite') });
  track(store);
  const planId = store.createPlan({ rootPath: root, scopeMode: 'preserve', aiEnabled: false });
  const entries = Array.from({ length: 65 }, (_, index) => ({
    path: `file-${String(index).padStart(3, '0')}.txt`, name: `file-${index}.txt`, size: index,
  }));
  assert.equal(store.insertEntryBatch(planId, 1, entries.slice(0, 64)), 64);
  assert.throws(() => store.insertEntryBatch(planId, 1, entries), /at most 64/);
  store.insertEntryBatch(planId, 1, entries.slice(64));
  store.insertIssueBatch(planId, 1, [{ path: 'blocked-link', kind: 'reparse', reason: 'Unknown reparse target.' }]);
  assert.deepEqual(store.listIssues(planId, 1), [{
    issue_id: 1, path: 'blocked-link', kind: 'reparse', reason: 'Unknown reparse target.',
  }]);
  assert.throws(() => store.insertIssueBatch(planId, 1, Array.from({ length: 65 }, () => ({ path: 'x', kind: 'x', reason: 'x' }))), /at most 64/);

  const firstPage = store.listEntries(planId, 1, { limit: 20 });
  assert.equal(firstPage.length, 20);
  const secondPage = store.listEntries(planId, 1, { limit: 20, afterPath: firstPage.at(-1).relative_path });
  assert.equal(secondPage.length, 20);
  assert.ok(secondPage[0].relative_path > firstPage.at(-1).relative_path);

  assert.throws(() => store.setStatus(planId, 1, 'preview_ready', { scanComplete: false, digest: 'a'.repeat(64) }), /incomplete scan/i);
  assert.equal(store.getPlan(planId).status, 'scanning');
  assert.throws(() => store.setStatus(planId, 1, 'preview_ready', { scanComplete: true }), /incomplete scan/i);
  store.setStatus(planId, 1, 'classifying', { scanComplete: true });
  store.setStatus(planId, 1, 'validating');
  assert.throws(() => store.setStatus(planId, 1, 'preview_ready', { scanComplete: true }), /digest/i);
  store.setStatus(planId, 1, 'preview_ready', { scanComplete: true, digest: 'a'.repeat(64) });
  assert.throws(() => store.insertEntryBatch(planId, 1, [{ path: 'late.txt' }]), /finalized/i);
});

test('editing a plan creates a new immutable version and invalidates the old digest', async (context) => {
  const { root, track } = await fixture(context);
  const store = await openPlanStore({ databasePath: join(root, 'plans.sqlite') });
  track(store);
  const planId = store.createPlan({ rootPath: root, scopeMode: 'tree' });
  store.insertEntryBatch(planId, 1, [{ path: 'picture.jpg', name: 'picture.jpg', categoryId: 'images', confidence: 'high', disposition: 'move' }]);
  store.setStatus(planId, 1, 'needs_review', { scanComplete: true, digest: 'b'.repeat(64) });
  const nextVersion = store.createNextVersion(planId, 1);
  assert.equal(nextVersion, 2);
  assert.equal(store.getPlan(planId, 1).status, 'superseded');
  assert.equal(store.getPlan(planId, 2).digest, null);
  assert.throws(() => store.updateEntry(planId, 1, 'picture.jpg', { category_id: 'documents' }), /validating/i);
  store.updateEntry(planId, 2, 'picture.jpg', {
    category_id: 'documents', confidence: 'medium', disposition: 'review', destination_relative: null,
    destination_key: null, review_reason: 'User changed the proposed category.',
  });
  assert.equal(store.listEntries(planId, 2)[0].category_id, 'documents');
  assert.deepEqual(store.listIssues(planId, 2), []);
  assert.throws(() => store.createNextVersion(planId, 1), /changed/i);
});

test('default plan database path stays under application state and outside the selected folder', () => {
  const home = join(tmpdir(), 'user-home-fixture');
  assert.equal(defaultPlanDatabasePath(home), join(home, '.file-organizer', 'plans', 'plans.sqlite'));
});
