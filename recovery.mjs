import { randomUUID } from 'node:crypto';
import { open, lstat, mkdir, opendir, link, unlink, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';

const recoveryDirectory = join(homedir(), '.file-organizer', 'recoveries');
const batchSize = 250;
const conflictSampleLimit = 100;

function pathAccessError(error, path, label) {
  if (error.code === 'ENOENT') return new Error(`${label} was not found at "${path}". The preview expects an Unsorted folder directly inside the selected Downloads directory.`);
  if (error.code === 'EACCES' || error.code === 'EPERM') return new Error(`Permission denied while accessing ${label.toLowerCase()} at "${path}". Check Windows folder permissions.`);
  if (error.code === 'ENOTDIR') return new Error(`A component of the ${label.toLowerCase()} path is not a directory: "${path}".`);
  return new Error(`Could not access ${label.toLowerCase()} at "${path}": ${error.message || 'unknown filesystem error'}`);
}

function manifestPath(jobId) {
  if (typeof jobId !== 'string' || !/^[0-9a-f-]{36}$/i.test(jobId)) throw new Error('Invalid recovery job ID.');
  return join(recoveryDirectory, `${jobId}.jsonl`);
}

async function assertManifestOutside(root) {
  const actualRecoveryDirectory = await realpath(recoveryDirectory);
  const relativePath = relative(resolve(root), actualRecoveryDirectory);
  if (!relativePath || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`))) {
    throw new Error('Recovery manifests must be stored outside the selected Downloads directory.');
  }
}

function comparableName(name) {
  return process.platform === 'win32' ? name.toLocaleLowerCase('en-US') : name;
}

async function fileSignature(path) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Entry is not a regular file.');
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: String(stat.size),
    mtimeNs: String(stat.mtimeNs),
  };
}

function sameSignature(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino !== '0' && left.ino === right.ino &&
    left.size === right.size && left.mtimeNs === right.mtimeNs);
}

async function walkFlat(directory, { skipName, onFile, onProgress } = {}) {
  const names = new Set();
  const unsupported = [];
  let files = 0;
  let bytes = 0;
  let seen = 0;
  let batch = [];
  const unsupportedCount = { value: 0 };

  async function processBatch(entries) {
    const details = await Promise.all(entries.map(async (entry) => {
      try {
        return { entry, signature: await fileSignature(join(directory, entry.name)) };
      } catch (error) {
        return { entry, error };
      }
    }));
    for (const item of details) {
      seen += 1;
      if (item.error) {
        unsupportedCount.value += 1;
        if (unsupported.length < conflictSampleLimit) unsupported.push({ name: item.entry.name, reason: item.error.message });
      } else {
        files += 1;
        const size = Number(item.signature.size);
        bytes += size;
        await onFile?.({ name: item.entry.name, signature: item.signature, size });
      }
    }
    if (seen && seen % batchSize === 0) onProgress?.({ seen, files, bytes, unsupported: unsupportedCount.value });
  }

  const handle = await opendir(directory);
  for await (const entry of handle) {
    names.add(comparableName(entry.name));
    if (skipName && comparableName(entry.name) === comparableName(skipName)) continue;
    if (!entry.isFile()) {
      unsupportedCount.value += 1;
      if (unsupported.length < conflictSampleLimit) {
        unsupported.push({ name: entry.name, reason: entry.isDirectory() ? 'Subdirectory left untouched.' : 'Non-regular entry left untouched.' });
      }
      continue;
    }
    batch.push(entry);
    if (batch.length >= batchSize) {
      await processBatch(batch);
      batch = [];
    }
  }
  if (batch.length) await processBatch(batch);
  onProgress?.({ seen, files, bytes, unsupported: unsupportedCount.value, final: true });
  return { names, files, bytes, unsupportedCount: unsupportedCount.value, unsupported };
}

async function appendRecord(handle, record) {
  await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
}

export async function createUndoPreview(rootDirectory, emit) {
  let root;
  try {
    root = await realpath(rootDirectory);
    const rootStat = await lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw Object.assign(new Error('Selected path is not a regular directory.'), { code: 'ENOTDIR' });
  } catch (error) {
    throw pathAccessError(error, rootDirectory, 'Downloads directory');
  }
  const source = join(root, 'Unsorted');
  try {
    const sourceStat = await lstat(source);
    if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) throw Object.assign(new Error('Expected a regular directory.'), { code: 'ENOTDIR' });
  } catch (error) {
    throw pathAccessError(error, source, 'Unsorted folder');
  }

  await mkdir(recoveryDirectory, { recursive: true });
  await assertManifestOutside(root);
  const jobId = randomUUID();
  const path = manifestPath(jobId);
  const handle = await open(path, 'wx');
  let rootInventory;
  let conflictNames;
  const conflicts = [];
  let eligibleFiles = 0;
  let eligibleBytes = 0;
  let conflictFiles = 0;
  let conflictBytes = 0;
  let sourceFiles = 0;
  let sourceBytes = 0;
  let sequence = 0;
  let sourceUnsupportedCount = 0;
  const sourceUnsupported = [];
  let sourceBatch = [];

  try {
    await appendRecord(handle, { type: 'job', jobId, phase: 'previewing', root, source: 'Unsorted', createdAt: new Date().toISOString() });
    emit({ type: 'progress', phase: 'inventory', message: 'Checking existing Downloads names and sizes…' });
    try {
      rootInventory = await walkFlat(root, {
        skipName: 'Unsorted',
        onProgress: (progress) => emit({ type: 'progress', phase: 'inventory', ...progress }),
      });
    } catch (error) {
      throw pathAccessError(error, root, 'Downloads directory');
    }
    conflictNames = rootInventory.names;
    let sourceHandle;
    try {
      sourceHandle = await opendir(source);
    } catch (error) {
      throw pathAccessError(error, source, 'Unsorted folder');
    }
    async function writeSourceBatch(entries) {
      const details = await Promise.all(entries.map(async (entry) => {
        try {
          return { entry, signature: await fileSignature(join(source, entry.name)) };
        } catch (error) {
          return { entry, error };
        }
      }));
      for (const detail of details) {
        if (detail.error) {
          sourceUnsupportedCount += 1;
          if (sourceUnsupported.length < conflictSampleLimit) sourceUnsupported.push({ name: detail.entry.name, reason: detail.error.message });
          continue;
        }
        const { entry, signature } = detail;
        const size = Number(signature.size);
        const collision = conflictNames.has(comparableName(entry.name));
        const status = signature.ino === '0' ? 'unsupported' : collision ? 'conflict' : 'pending';
        const reason = signature.ino === '0' ? 'Filesystem does not expose a stable file identity.' : collision ? 'A destination with this name already exists in Downloads.' : undefined;
        const item = { type: 'item', sequence, name: entry.name, size, signature, status, ...(reason ? { reason } : {}) };
        await appendRecord(handle, item);
        sourceFiles += 1;
        sourceBytes += size;
        if (status === 'pending') {
          eligibleFiles += 1;
          eligibleBytes += size;
        } else {
          if (status === 'conflict') {
            conflictFiles += 1;
            conflictBytes += size;
            if (conflicts.length < conflictSampleLimit) conflicts.push({ name: entry.name, size, reason });
          } else {
            sourceUnsupportedCount += 1;
            if (sourceUnsupported.length < conflictSampleLimit) sourceUnsupported.push({ name: entry.name, reason });
          }
        }
        sequence += 1;
      }
      await handle.sync();
      emit({ type: 'progress', phase: 'preview', filesScanned: sourceFiles + sourceUnsupportedCount, eligibleFiles, conflictFiles, bytesScanned: sourceBytes });
    }

    for await (const entry of sourceHandle) {
      if (!entry.isFile()) {
        sourceUnsupportedCount += 1;
        if (sourceUnsupported.length < conflictSampleLimit) {
          sourceUnsupported.push({ name: entry.name, reason: entry.isDirectory() ? 'Subdirectory left untouched.' : 'Non-regular entry left untouched.' });
        }
        continue;
      }
      sourceBatch.push(entry);
      if (sourceBatch.length >= batchSize) {
        await writeSourceBatch(sourceBatch);
        sourceBatch = [];
      }
    }
    if (sourceBatch.length) await writeSourceBatch(sourceBatch);

    const summary = {
      root,
      sourceFiles,
      sourceBytes,
      eligibleFiles,
      eligibleBytes,
      conflictFiles,
      conflictBytes,
      unsupportedEntries: sourceUnsupportedCount,
      unsupportedSamples: sourceUnsupported,
      conflictSamples: conflicts,
      rootFilesBefore: rootInventory.files,
      rootBytesBefore: rootInventory.bytes,
      rootUnsupportedEntries: rootInventory.unsupportedCount,
    };
    await appendRecord(handle, { type: 'preview_ready', summary });
    await handle.sync();
    emit({ type: 'preview', jobId, phase: 'ready', summary });
    return { jobId, phase: 'ready', summary };
  } catch (error) {
    await appendRecord(handle, { type: 'preview_failed', message: error.message }).catch(() => {});
    await handle.sync().catch(() => {});
    throw error;
  } finally {
    await handle.close();
  }
}

async function readJob(jobId) {
  const path = manifestPath(jobId);
  const contents = await readFile(path, 'utf8');
  const lastNewline = contents.lastIndexOf('\n');
  const complete = lastNewline < 0 ? '' : contents.slice(0, lastNewline + 1);
  let job;
  const items = new Map();
  let summary;
  let verification;
  for (const line of complete.split('\n')) {
    if (!line) continue;
    const record = JSON.parse(line);
    if (record.type === 'job') job = record;
    else if (record.type === 'item') {
      const name = record.name;
      if (typeof name !== 'string' || !name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0') || /^[A-Za-z]:/.test(name)) {
        throw new Error('Recovery manifest contains an unsafe filename.');
      }
      if (!record.signature || typeof record.signature.dev !== 'string' || typeof record.signature.ino !== 'string' ||
          typeof record.signature.size !== 'string' || typeof record.signature.mtimeNs !== 'string') {
        throw new Error('Recovery manifest contains invalid file identity data.');
      }
      items.set(record.sequence, record);
    }
    else if (record.type === 'batch') {
      for (const result of record.results) {
        const item = items.get(result.sequence);
        if (item) Object.assign(item, { status: result.status, ...(result.reason ? { reason: result.reason } : {}) });
      }
    } else if (record.type === 'preview_ready') {
      summary = record.summary;
      job = { ...job, phase: 'ready' };
    }
    else if (record.type === 'verification') verification = record.summary;
    else if (record.type === 'phase') job = { ...job, phase: record.phase };
    else if (record.type === 'preview_failed') job = { ...job, phase: 'preview_failed', error: record.message };
  }
  if (!job) throw new Error('Recovery manifest is invalid.');
  return { job, items: [...items.values()], summary, verification };
}

export async function getUndoJob(jobId) {
  const result = await readJob(jobId);
  const remaining = result.items.filter((item) => ['pending', 'error'].includes(item.status));
  return {
    jobId,
    phase: result.job.phase,
    root: result.job.root,
    summary: result.summary,
    verification: result.verification,
    remainingFiles: remaining.length,
    remainingBytes: remaining.reduce((total, item) => total + Number(item.signature.size), 0),
  };
}

async function optionalSignature(path) {
  try {
    return await fileSignature(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function moveOne(root, item) {
  const source = join(root, 'Unsorted', item.name);
  const destination = join(root, item.name);
  const sourceSignature = await optionalSignature(source);
  const destinationSignature = await optionalSignature(destination);
  if (!sourceSignature && destinationSignature && sameSignature(destinationSignature, item.signature)) return { status: 'moved' };
  if (!sourceSignature) return { status: 'missing', reason: 'Source file no longer exists.' };
  if (!sameSignature(sourceSignature, item.signature)) return { status: 'stale', reason: 'Source file changed since preview.' };
  if (destinationSignature) {
    if (sameSignature(destinationSignature, item.signature)) {
      try {
        await unlink(source);
        return { status: 'moved' };
      } catch (error) {
        return { status: 'error', reason: `Destination link exists; source link remains: ${error.message}` };
      }
    }
    return { status: 'conflict', reason: 'Destination appeared after preview; source left untouched.' };
  }

  try {
    await link(source, destination);
    const linkedSignature = await optionalSignature(destination);
    if (!sameSignature(linkedSignature, item.signature)) return { status: 'error', reason: 'Destination identity did not match; both paths were retained.' };
    await unlink(source);
    return { status: 'moved' };
  } catch (error) {
    if (error.code === 'EEXIST') return { status: 'conflict', reason: 'Destination appeared during move; source left untouched.' };
    return { status: 'error', reason: error.message };
  }
}

async function appendBatch(path, results) {
  const handle = await open(path, 'a');
  try {
    await appendRecord(handle, { type: 'batch', results });
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function applyUndo(jobId, confirmed, requestedDirectory, emit) {
  if (confirmed !== true) throw new Error('Explicit confirmation is required before applying recovery.');
  const manifest = manifestPath(jobId);
  const { job, items, summary } = await readJob(jobId);
  if (!summary || !['ready', 'applying', 'partial'].includes(job.phase)) throw new Error('This recovery job is not ready to apply or resume. Create a new preview.');
  const root = resolve(job.root);
  const requestedRoot = await realpath(requestedDirectory);
  if (requestedRoot !== root) throw new Error('Selected Downloads directory does not match the saved recovery preview.');
  await assertManifestOutside(root);
  const source = join(root, 'Unsorted');
  const sourceStat = await lstat(source);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) throw new Error('The Unsorted source directory is no longer available.');
  const logHandle = await open(manifest, 'a');
  try {
    await appendRecord(logHandle, { type: 'phase', phase: 'applying', at: new Date().toISOString() });
    await logHandle.sync();
  } finally {
    await logHandle.close();
  }

  const candidates = items.filter((item) => item.status === 'pending' || item.status === 'error');
  let movedThisRun = 0;
  for (let start = 0; start < candidates.length; start += batchSize) {
    const batch = candidates.slice(start, start + batchSize);
    const results = [];
    for (const item of batch) {
      const result = await moveOne(root, item);
      item.status = result.status;
      item.reason = result.reason;
      if (result.status === 'moved') movedThisRun += 1;
      results.push({ sequence: item.sequence, status: result.status, ...(result.reason ? { reason: result.reason } : {}) });
    }
    await appendBatch(manifest, results);
    emit({ type: 'progress', phase: 'apply', processed: Math.min(start + batch.length, candidates.length), batchSize: batch.length, total: candidates.length, movedThisRun });
  }

  emit({ type: 'progress', phase: 'verify', message: 'Checking source and destination counts and sizes…' });
  const rootAfter = await walkFlat(root, { skipName: 'Unsorted' });
  const sourceAfter = await walkFlat(source);
  const movedItems = items.filter((item) => item.status === 'moved');
  let verifiedItems = 0;
  let verifiedBytes = 0;
  for (let start = 0; start < movedItems.length; start += batchSize) {
    const batch = movedItems.slice(start, start + batchSize);
    const checked = await Promise.all(batch.map(async (item) => {
      const destinationSignature = await optionalSignature(join(root, item.name));
      const sourceSignature = await optionalSignature(join(source, item.name));
      return !sourceSignature && sameSignature(destinationSignature, item.signature);
    }));
    checked.forEach((ok, index) => {
      if (ok) {
        verifiedItems += 1;
        verifiedBytes += Number(batch[index].signature.size);
      }
    });
    emit({ type: 'progress', phase: 'verify', processed: Math.min(start + batch.length, movedItems.length), total: movedItems.length, verifiedItems });
  }

  const rootCountMatches = rootAfter.files === summary.rootFilesBefore + verifiedItems;
  const rootBytesMatch = rootAfter.bytes === summary.rootBytesBefore + verifiedBytes;
  const sourceCountMatches = sourceAfter.files === summary.sourceFiles - verifiedItems;
  const sourceBytesMatch = sourceAfter.bytes === summary.sourceBytes - verifiedBytes;
  const pending = items.filter((item) => !['moved', 'conflict'].includes(item.status)).length;
  const conflicts = items.filter((item) => item.status === 'conflict').length;
  const summaryAfter = {
    jobId,
    phase: pending ? 'partial' : conflicts ? 'completed_with_conflicts' : 'complete',
    movedFiles: movedItems.length,
    movedBytes: movedItems.reduce((total, item) => total + Number(item.signature.size), 0),
    verifiedFiles: verifiedItems,
    verifiedBytes,
    conflicts,
    pending,
    sourceFilesRemaining: sourceAfter.files,
    sourceBytesRemaining: sourceAfter.bytes,
    rootFilesAfter: rootAfter.files,
    rootBytesAfter: rootAfter.bytes,
    unsupportedSourceEntries: sourceAfter.unsupportedCount,
    verificationPassed: verifiedItems === movedItems.length && rootCountMatches && rootBytesMatch && sourceCountMatches && sourceBytesMatch,
    checks: { rootCountMatches, rootBytesMatch, sourceCountMatches, sourceBytesMatch },
  };
  const finalHandle = await open(manifest, 'a');
  try {
    await appendRecord(finalHandle, { type: 'verification', summary: summaryAfter, at: new Date().toISOString() });
    await appendRecord(finalHandle, { type: 'phase', phase: summaryAfter.phase, at: new Date().toISOString() });
    await finalHandle.sync();
  } finally {
    await finalHandle.close();
  }
  emit({ type: 'complete', summary: summaryAfter });
  return summaryAfter;
}
