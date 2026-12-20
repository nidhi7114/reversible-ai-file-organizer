import { createHash } from 'node:crypto';
import { categories } from './classification.mjs';

const allowedCategories = new Set(categories.map(({ id }) => id));
const modelName = process.env.MODEL_ID?.trim() || 'qwen2.5:3b';
const serviceUrl = 'http://127.0.0.1:11434/v1/chat/completions';

function digestJson(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function sizeBucket(size) {
  const bytes = Number(size);
  if (bytes < 1_048_576) return 'small';
  if (bytes < 100_000_000) return 'medium';
  return 'large';
}

function makeOpaqueId(entry) {
  return createHash('sha256').update(`${entry.relative_path}\0${entry.source_fingerprint}`).digest('hex').slice(0, 32);
}

export function validateOllamaClassification(text, expectedIds) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error('Ollama response was not valid JSON.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length !== 1 || !Array.isArray(parsed.items)) {
    throw new Error('Ollama response must contain only an items array.');
  }
  const seen = new Set();
  const expected = new Set(expectedIds);
  const validated = parsed.items.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).sort().join(',') !== 'categoryId,id') {
      throw new Error('Ollama item must contain only id and categoryId.');
    }
    if (typeof item.id !== 'string' || !expected.has(item.id) || seen.has(item.id)) throw new Error('Ollama returned an unknown or duplicate file ID.');
    if (typeof item.categoryId !== 'string' || !allowedCategories.has(item.categoryId)) throw new Error('Ollama returned a category outside the allowlist.');
    seen.add(item.id);
    return { id: item.id, categoryId: item.categoryId };
  });
  if (seen.size !== expected.size) throw new Error('Ollama response omitted one or more file IDs.');
  return validated;
}

export async function requestOllamaClassifications(entries, {
  fetchImpl = fetch,
  signal,
  model = modelName,
  timeoutMs = 30_000,
} = {}) {
  if (!Array.isArray(entries) || entries.length > 64) throw new Error('Ollama batches must contain at most 64 files.');
  const files = entries.map((entry) => ({
    id: makeOpaqueId(entry),
    filename: String(entry.name).slice(0, 240),
    extension: String(entry.extension ?? '').slice(0, 32),
    size: sizeBucket(entry.size_bytes),
  }));
  const request = {
    model,
    stream: false,
    temperature: 0,
    seed: 42,
    max_tokens: 2048,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: `Classify filenames only. Return strict JSON exactly shaped as {"items":[{"id":"...","categoryId":"..."}]}. Use each input id at most once. Allowed category IDs: ${[...allowedCategories].join(', ')}. Do not return paths, explanations, or extra fields.` },
      { role: 'user', content: JSON.stringify({ files }) },
    ],
  };
  const response = await fetchImpl(serviceUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
    signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(timeoutMs)]),
  });
  if (!response.ok) throw new Error(`Ollama classification request failed with HTTP ${response.status}.`);
  const payload = await response.json();
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || content.length > 32_768) throw new Error('Ollama returned an empty or oversized response.');
  const items = validateOllamaClassification(content, files.map(({ id }) => id));
  return { items, inputDigest: digestJson({ model, files }), fileIds: files.map(({ id }) => id) };
}

export async function classifyReviewEntriesWithOllama(store, planId, version, {
  signal,
  request = requestOllamaClassifications,
  batchSize = 64,
  onProgress = () => {},
  yieldControl = () => new Promise((resolve) => setImmediate(resolve)),
} = {}) {
  const plan = store.getPlan(planId, version);
  if (!plan || plan.status !== 'classifying' || !plan.ai_enabled) throw new Error('Optional AI classification is not enabled for this active plan.');
  let cursor = '';
  let batchNumber = 0;
  let processed = 0;
  for (;;) {
    if (signal?.aborted) throw Object.assign(new Error('AI classification cancelled.'), { name: 'AbortError' });
    const page = store.listEntries(planId, version, { afterPath: cursor, limit: batchSize, entryKind: 'file', disposition: 'review' });
    const candidates = page.filter((entry) => !entry.protected && !entry.project_root && entry.disposition === 'review');
    if (!page.length) break;
    cursor = page.at(-1).relative_path;
    if (!candidates.length) { await yieldControl(); continue; }
    const candidateIds = candidates.map((entry) => makeOpaqueId(entry));
    const inputDigest = digestJson({ model: plan.model_name, candidateIds });
    try {
      const result = await request(candidates, { signal, model: plan.model_name });
      if (result.inputDigest !== digestJson({ model: plan.model_name, files: candidates.map((entry) => ({
        id: makeOpaqueId(entry), filename: String(entry.name).slice(0, 240), extension: String(entry.extension ?? '').slice(0, 32), size: sizeBucket(entry.size_bytes),
      })) })) throw new Error('Ollama classification batch identity did not match its input.');
      const byId = new Map(result.items.map((item) => [item.id, item.categoryId]));
      const updates = candidates.filter((entry) => byId.has(makeOpaqueId(entry))).map((entry) => ({
        relativePath: entry.relative_path,
        categoryId: byId.get(makeOpaqueId(entry)),
        confidence: 'medium',
        disposition: 'review',
        groupId: null,
        reviewReason: 'Suggested by local Ollama; review before any future action.',
      }));
      store.updateClassificationBatch(planId, version, updates);
      store.saveBatch(planId, version, { batchNumber, inputDigest, state: 'complete', attempts: 1, response: result.items });
    } catch (error) {
      store.saveBatch(planId, version, { batchNumber, inputDigest, state: 'failed', attempts: 1, error: String(error.message || error).slice(0, 500) });
      // Model failures never change disposition or move a file; deterministic review state remains intact.
    }
    processed += candidates.length;
    batchNumber += 1;
    onProgress({ processed, batchNumber });
    await yieldControl();
  }
  return { processed, batches: batchNumber };
}
