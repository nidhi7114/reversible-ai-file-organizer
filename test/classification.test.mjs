import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { categories, classifyEntry, classifyMediaGroup, classifyPlan } from '../classification.mjs';
import { openPlanStore } from '../plan-store.mjs';

test('deterministic categories are allowlisted and known files receive stable confidence', () => {
  assert.deepEqual(categories.map(({ id }) => id), [
    'documents', 'images', 'videos', 'audio', 'spreadsheets', 'presentations', 'code-projects', 'archives', 'installers', 'other',
  ]);
  const result = classifyEntry({ relative_path: 'invoice.pdf', extension: '.pdf' }, { scopeMode: 'tree' });
  assert.deepEqual(result, {
    relativePath: 'invoice.pdf', categoryId: 'documents', confidence: 'high', disposition: 'move', groupId: null, reviewReason: null,
  });
  assert.equal(classifyEntry({ relative_path: 'mystery.zzz', extension: '.zzz' }, { scopeMode: 'tree' }).disposition, 'review');
});

test('detected projects and protected installer/archive entries remain protected; preserve mode keeps nested files', () => {
  assert.equal(classifyEntry({ relative_path: 'app/main.py', extension: '.py', project_root: 'app' }, { scopeMode: 'tree' }).disposition, 'protected');
  assert.equal(classifyEntry({ relative_path: 'setup.exe', extension: '.exe' }, { scopeMode: 'tree' }).categoryId, 'installers');
  assert.equal(classifyEntry({ relative_path: 'setup.exe', extension: '.exe' }, { scopeMode: 'tree' }).disposition, 'protected');
  assert.equal(classifyEntry({ relative_path: 'bundle.zip', extension: '.zip' }, { scopeMode: 'tree' }).categoryId, 'archives');
  assert.equal(classifyEntry({ relative_path: 'notes/todo.txt', extension: '.txt' }, { scopeMode: 'preserve' }).disposition, 'keep');
  assert.equal(classifyEntry({ relative_path: 'notes/todo.txt', extension: '.txt' }, { scopeMode: 'tree' }).disposition, 'move');
});

test('obvious video subtitle pair is grouped deterministically and ambiguous matches are review-only', () => {
  const pair = [
    { relative_path: 'clips/Film.mp4', parent_key: 'clips', stem_key: 'film', extension: '.mp4' },
    { relative_path: 'clips/film.srt', parent_key: 'clips', stem_key: 'film', extension: '.srt' },
  ];
  const grouped = classifyMediaGroup(pair, { scopeMode: 'tree' });
  assert.equal(grouped[0].groupId, grouped[1].groupId);
  assert.match(grouped[0].groupId, /^[a-f0-9]{24}$/);
  assert.ok(grouped.every((entry) => entry.categoryId === 'videos' && entry.confidence === 'high' && entry.disposition === 'move'));
  const ambiguous = classifyMediaGroup([
    ...pair,
    { relative_path: 'clips/film.mkv', parent_key: 'clips', stem_key: 'film', extension: '.mkv' },
  ], { scopeMode: 'tree' });
  assert.ok(ambiguous.every((entry) => entry.disposition === 'review' && entry.confidence === 'low' && entry.groupId === null));
});

test('classification reads and updates bounded SQLite pages without changing staged source records', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'file-organizer-classification-'));
  const dbPath = join(root, 'plans.sqlite');
  const store = await openPlanStore({ databasePath: dbPath });
  context.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const planId = store.createPlan({ rootPath: root, scopeMode: 'tree', aiEnabled: false });
  store.insertEntryBatch(planId, 1, [
    { path: 'a.pdf', name: 'a.pdf', extension: '.pdf', sizeBytes: '7', mtimeNs: '10', ctimeNs: '11' },
    { path: 'b.zzz', name: 'b.zzz', extension: '.zzz', sizeBytes: '9', mtimeNs: '12', ctimeNs: '13' },
  ]);
  store.setStatus(planId, 1, 'classifying', { scanComplete: true });
  let yields = 0;
  assert.deepEqual(await classifyPlan(store, planId, 1, { batchSize: 1, yieldControl: async () => { yields += 1; } }), { classified: 2 });
  const entries = store.listEntries(planId, 1);
  assert.equal(entries[0].category_id, 'documents');
  assert.equal(entries[0].size_bytes, '7');
  assert.equal(entries[0].mtime_ns, '10');
  assert.equal(entries[1].disposition, 'review');
  assert.equal(yields, 2);
});
