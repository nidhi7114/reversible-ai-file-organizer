import { basename, extname } from 'node:path';
import { scanDirectory } from './scanner.mjs';

const writeBatchSize = 64;

function yieldToEventLoop() {
  return new Promise((resolveYield) => setImmediate(resolveYield));
}

/** Scan a selected root and persist each bounded batch to app-state SQLite. */
export async function stageScanToPlan(store, planId, version, root, { signal, onProgress, scanner = scanDirectory } = {}) {
  let entryBatch = [];
  let issueBatch = [];
  let entryBatchesWritten = 0;
  let issueBatchesWritten = 0;

  async function flushEntries() {
    if (!entryBatch.length) return;
    store.insertEntryBatch(planId, version, entryBatch);
    entryBatch = [];
    entryBatchesWritten += 1;
    await yieldToEventLoop();
  }

  async function flushIssues() {
    if (!issueBatch.length) return;
    store.insertIssueBatch(planId, version, issueBatch);
    issueBatch = [];
    issueBatchesWritten += 1;
    await yieldToEventLoop();
  }

  async function stageEntry(record, entryKind) {
    entryBatch.push({
      ...record,
      relativePath: record.path,
      entryKind,
      name: record.name ?? basename(record.path),
      extension: record.extension ?? (entryKind === 'file' ? extname(record.path).toLocaleLowerCase('en-US') : ''),
      sizeBytes: record.sizeBytes ?? record.size ?? '0',
    });
    if (entryBatch.length >= writeBatchSize) await flushEntries();
  }

  try {
    const result = await scanner(root, {
      signal,
      onProgress,
      onFile: (record) => stageEntry(record, 'file'),
      onDirectory: (record) => stageEntry(record, 'directory'),
      onUnsupported: async (record) => {
        issueBatch.push(record);
        if (issueBatch.length >= writeBatchSize) await flushIssues();
      },
    });
    await flushEntries();
    await flushIssues();
    store.setRootIdentity(planId, result.rootIdentity);
    const status = result.summary.complete ? 'classifying' : 'partial';
    store.setStatus(planId, version, status, {
      scanComplete: result.summary.complete,
      summary: { ...result.summary, rootIdentity: result.rootIdentity },
    });
    return { ...result, staging: { entryBatchesWritten, issueBatchesWritten } };
  } catch (error) {
    try {
      store.setStatus(planId, version, error.name === 'AbortError' ? 'cancelled' : 'failed', { error: error.message || String(error) });
    } catch {}
    throw error;
  }
}
