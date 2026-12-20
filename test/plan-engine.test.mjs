import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classifyPlan } from '../classification.mjs';
import { openPlanStore } from '../plan-store.mjs';
import { stageScanToPlan } from '../scan-stager.mjs';
import { validateAndDigestPlan } from '../plan-engine.mjs';

async function makePlan(context, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'file-organizer-validator-'));
  const store = await openPlanStore({ databasePath: join(root, 'state.sqlite') });
  context.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const selected = join(root, 'selected');
  await mkdir(selected);
  const id = store.createPlan({ rootPath: selected, scopeMode: options.scopeMode ?? 'tree', aiEnabled: false, rulesVersion: 'phase2-rules-1' });
  return { root, selected, store, id };
}

test('validator produces a stable canonical digest and destinations without changing source files', async (context) => {
  const { selected, store, id } = await makePlan(context);
  const original = Buffer.from('fixture data');
  await writeFile(join(selected, 'report.pdf'), original);
  await stageScanToPlan(store, id, 1, selected);
  await classifyPlan(store, id, 1);
  store.setStatus(id, 1, 'validating');
  const first = await validateAndDigestPlan(store, id, 1);
  assert.equal(first.status, 'preview_ready');
  assert.match(first.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(await readFile(join(selected, 'report.pdf')), original);
  assert.equal(store.listEntries(id, 1)[0].destination_relative, 'Documents/report.pdf');
});

test('validator detects existing destination and case-folded conflicts without renaming', async (context) => {
  const { selected, store, id } = await makePlan(context);
  await mkdir(join(selected, 'Documents'));
  await writeFile(join(selected, 'report.pdf'), 'source');
  await writeFile(join(selected, 'Documents', 'REPORT.PDF'), 'existing');
  await stageScanToPlan(store, id, 1, selected);
  await classifyPlan(store, id, 1);
  store.setStatus(id, 1, 'validating');
  const result = await validateAndDigestPlan(store, id, 1);
  assert.equal(result.status, 'needs_review');
  assert.equal(result.conflicts, 1);
  const source = store.getEntry(id, 1, 'report.pdf');
  assert.equal(source.disposition, 'review');
  assert.equal(source.destination_relative, 'Documents/report.pdf');
  assert.equal(store.listConflicts(id, 1)[0].code, 'case_insensitive_collision');
  assert.deepEqual(await readFile(join(selected, 'Documents', 'REPORT.PDF')), Buffer.from('existing'));
});

test('validator marks changed source metadata stale instead of issuing a ready digest', async (context) => {
  const { selected, store, id } = await makePlan(context);
  await writeFile(join(selected, 'report.pdf'), 'before');
  await stageScanToPlan(store, id, 1, selected);
  await classifyPlan(store, id, 1);
  store.setStatus(id, 1, 'validating');
  await writeFile(join(selected, 'report.pdf'), 'changed content and size');
  const result = await validateAndDigestPlan(store, id, 1);
  assert.equal(result.status, 'stale');
  assert.equal(result.digest, null);
  assert.equal(store.getPlan(id).status, 'stale');
});
