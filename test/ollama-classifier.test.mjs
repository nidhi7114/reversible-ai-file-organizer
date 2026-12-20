import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openPlanStore } from '../plan-store.mjs';
import { classifyReviewEntriesWithOllama, requestOllamaClassifications, validateOllamaClassification } from '../ollama-classifier.mjs';

test('Ollama response validator accepts only known IDs and allowlisted categories', () => {
  assert.deepEqual(validateOllamaClassification('{"items":[{"id":"id-a","categoryId":"documents"}]}', ['id-a']), [
    { id: 'id-a', categoryId: 'documents' },
  ]);
  for (const text of [
    '{"items":[{"id":"other","categoryId":"documents"}]}',
    '{"items":[{"id":"id-a","categoryId":"../../tmp"}]}',
    '{"items":[{"id":"id-a","categoryId":"documents","path":"C:\\\\secret"}]}',
    '{"items":[{"id":"id-a","categoryId":"documents"},{"id":"id-a","categoryId":"images"}]}',
    '{"items":[],"explanation":"extra"}',
    '{"items":[]}',
  ]) assert.throws(() => validateOllamaClassification(text, ['id-a']));
});

test('stateless Ollama request contains bounded filename metadata only', async () => {
  let captured;
  const output = await requestOllamaClassifications([{
    relative_path: 'private\\subfolder\\report.pdf', name: 'report.pdf', extension: '.pdf', size_bytes: '15', source_fingerprint: 'fp-1',
  }], {
    model: 'qwen2.5:3b',
    fetchImpl: async (url, options) => {
      assert.equal(url, 'http://127.0.0.1:11434/v1/chat/completions');
      captured = JSON.parse(options.body);
      const files = JSON.parse(captured.messages[1].content).files;
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ items: [{ id: files[0].id, categoryId: 'documents' }] }) } }] }) };
    },
  });
  const userText = captured.messages[1].content;
  assert.ok(!userText.includes('private'));
  assert.ok(!userText.includes('subfolder'));
  assert.ok(!userText.includes('C:'));
  assert.ok(!userText.includes('source_fingerprint'));
  assert.ok(!('tools' in captured));
  assert.equal(output.items[0].categoryId, 'documents');
});

test('AI suggestions remain review-only and model errors preserve deterministic state', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'file-organizer-ollama-'));
  const store = await openPlanStore({ databasePath: join(root, 'plans.sqlite') });
  context.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const planId = store.createPlan({ rootPath: root, aiEnabled: true });
  store.insertEntryBatch(planId, 1, [
    { path: 'unknown.abc', name: 'unknown.abc', extension: '.abc', sourceFingerprint: 'one', confidence: 'low', disposition: 'review' },
    { path: 'unavailable.xyz', name: 'unavailable.xyz', extension: '.xyz', sourceFingerprint: 'two', confidence: 'low', disposition: 'review' },
  ]);
  store.setStatus(planId, 1, 'classifying', { scanComplete: true });
  const request = async (entries) => requestOllamaClassifications(entries, {
    fetchImpl: async (_url, options) => {
      const payload = JSON.parse(options.body);
      const files = JSON.parse(payload.messages[1].content).files;
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ items: files.map(({ id }) => ({ id, categoryId: 'documents' })) }) } }] }) };
    },
  });
  const result = await classifyReviewEntriesWithOllama(store, planId, 1, { request });
  assert.equal(result.processed, 2);
  const rows = store.listEntries(planId, 1);
  assert.ok(rows.every((row) => row.category_id === 'documents' && row.confidence === 'medium' && row.disposition === 'review'));
  assert.deepEqual(store.listBatches(planId, 1).map(({ state }) => state), ['complete']);
});

test('Ollama failure records the batch error and leaves every affected file in place for review', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'file-organizer-ollama-failure-'));
  const store = await openPlanStore({ databasePath: join(root, 'plans.sqlite') });
  context.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const planId = store.createPlan({ rootPath: root, aiEnabled: true });
  store.insertEntryBatch(planId, 1, [{ path: 'unknown.abc', name: 'unknown.abc', extension: '.abc', sourceFingerprint: 'one', confidence: 'low', disposition: 'review' }]);
  store.setStatus(planId, 1, 'classifying', { scanComplete: true });
  const result = await classifyReviewEntriesWithOllama(store, planId, 1, { request: async () => { throw new Error('offline'); } });
  assert.equal(result.processed, 1);
  const [row] = store.listEntries(planId, 1);
  assert.equal(row.category_id, null);
  assert.equal(row.disposition, 'review');
  assert.equal(store.listBatches(planId, 1)[0].state, 'failed');
  assert.match(store.listBatches(planId, 1)[0].error_text, /offline/);
});
