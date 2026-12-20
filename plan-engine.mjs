import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { categoryName, rulesVersion } from './classification.mjs';
import { resolveWithinRoot, validateRelativePath } from './filesystem-safety.mjs';
import { scanDirectory } from './scanner.mjs';

const plannerVersion = 'phase2-planner-1';
const digestPageSize = 500;

function keyPath(relativePath) {
  return relativePath.normalize('NFC').toLocaleLowerCase('en-US');
}

function updateCanonical(hash, value) {
  hash.update(JSON.stringify(value));
  hash.update('\n');
}

function conflictKey(parts) { return createHash('sha256').update(JSON.stringify(parts)).digest('hex'); }

async function inspectDestination(root, relativePath) {
  const components = validateRelativePath(relativePath);
  let parent = root;
  for (let index = 0; index < components.length; index += 1) {
    const component = components[index];
    parent = join(parent, component);
    let stat;
    try { stat = await lstat(parent); } catch (error) {
      if (error.code === 'ENOENT') return { exists: false };
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error('Destination traverses a symbolic link or junction.');
    if (index < components.length - 1 && !stat.isDirectory()) throw new Error('Destination parent is not a directory.');
    if (index === components.length - 1) return { exists: true, stat };
  }
  return { exists: false };
}

export async function validateAndDigestPlan(store, planId, version, {
  signal,
  scanner = scanDirectory,
  onProgress = () => {},
  yieldControl = () => new Promise((resolve) => setImmediate(resolve)),
} = {}) {
  const plan = store.getPlan(planId, version);
  if (!plan || plan.status !== 'validating' || plan.scan_complete !== 1) throw new Error('Only a complete validating plan can be finalized.');
  const root = plan.root_path;
  store.clearConflicts(planId, version);
  store.markAllSourceStates(planId, version, 'missing');
  let changed = 0;
  let observedFiles = 0;
  let observedDirectories = 0;
  let incomplete = false;
  let sourceStates = [];
  const flushSourceStates = () => {
    if (!sourceStates.length) return;
    store.updateSourceStateBatch(planId, version, sourceStates);
    sourceStates = [];
  };
  const actualScan = await scanner(root, {
    signal,
    onProgress,
    onFile: async (record) => {
      observedFiles += 1;
      const staged = store.getEntry(planId, version, record.path);
      if (!staged || staged.source_fingerprint !== record.sourceFingerprint) {
        if (staged) sourceStates.push({ relativePath: record.path, state: 'changed' });
      } else sourceStates.push({ relativePath: record.path, state: 'verified' });
      if (sourceStates.length >= 64) flushSourceStates();
      if (observedFiles % 64 === 0) await yieldControl();
    },
    onDirectory: async (record) => {
      observedDirectories += 1;
      const staged = store.getEntry(planId, version, record.path);
      if (!staged || staged.source_fingerprint !== record.sourceFingerprint) {
        if (staged) sourceStates.push({ relativePath: record.path, state: 'changed' });
      } else sourceStates.push({ relativePath: record.path, state: 'verified' });
      if (sourceStates.length >= 64) flushSourceStates();
      if (observedDirectories % 64 === 0) await yieldControl();
    },
  });
  flushSourceStates();
  changed = store.countSourceStates(planId, version, 'missing') + store.countSourceStates(planId, version, 'changed');
  incomplete = !actualScan.summary.complete;
  const initialRootIdentity = plan.root_identity;
  if (JSON.stringify(initialRootIdentity) !== JSON.stringify(actualScan.rootIdentity)) changed += 1;
  if (observedFiles !== plan.counts.files || observedDirectories !== plan.counts.entries - plan.counts.files) {
    changed += Math.abs(observedFiles - plan.counts.files) + Math.abs(observedDirectories - (plan.counts.entries - plan.counts.files));
  }
  if (incomplete) {
    store.setStatus(planId, version, 'partial', { error: 'The source changed or contained unsupported entries during final validation.' });
    return { status: 'partial', digest: null, changed, summary: actualScan.summary };
  }
  if (changed) {
    store.setStatus(planId, version, 'stale', { error: 'Source files or folders changed after the initial scan; create a new plan.' });
    return { status: 'stale', digest: null, changed, summary: actualScan.summary };
  }

  let afterPath = '';
  let totalConflicts = 0;
  for (;;) {
    const page = store.listEntries(planId, version, { afterPath, limit: 64, entryKind: 'file' });
    if (!page.length) break;
    for (const entry of page) {
      afterPath = entry.relative_path;
      if (entry.disposition !== 'move' || entry.confidence !== 'high') continue;
      const folder = categoryName(entry.category_id);
      if (!folder) {
        store.updateEntry(planId, version, entry.relative_path, { disposition: 'review', review_reason: 'Category is not in the allowlist.' });
        continue;
      }
      const destination = posix.join(folder, entry.name);
      let destinationKey;
      try {
        validateRelativePath(destination);
        destinationKey = keyPath(destination);
      } catch {
        store.updateEntry(planId, version, entry.relative_path, {
          disposition: 'review', review_reason: 'The proposed destination is not a safe Windows path.',
        });
        store.insertConflict(planId, version, {
          conflictKey: conflictKey([destination, 'unsafe_destination']), entryPath: entry.relative_path,
          code: 'unsafe_destination', conflictingPath: destination,
        });
        totalConflicts += 1;
        continue;
      }
      if (destinationKey === entry.source_key) {
        store.updateEntry(planId, version, entry.relative_path, { disposition: 'keep', destination_relative: destination, destination_key: destinationKey, review_reason: 'File is already in its proposed category.' });
        continue;
      }

      const existingRows = store.findEntriesBySourceKey(planId, version, destinationKey).filter((candidate) => candidate.relative_path !== entry.relative_path);
      let diskExists = false;
      let destinationError = null;
      try {
        const found = await inspectDestination(root, destination);
        diskExists = found.exists;
      } catch (error) { destinationError = error; }
      if (existingRows.length || diskExists || destinationError) {
        const conflictCode = destinationError ? 'unsafe_destination_parent' : existingRows.length ? 'case_insensitive_collision' : 'destination_exists';
        const conflictPath = existingRows[0]?.relative_path ?? destination;
        store.updateEntry(planId, version, entry.relative_path, {
          disposition: 'review', destination_relative: destination, destination_key: destinationKey,
          review_reason: destinationError ? destinationError.message : 'Destination already exists or collides by Windows case-insensitive name.',
        });
        store.insertConflict(planId, version, {
          conflictKey: conflictKey([destinationKey, conflictCode]), entryPath: entry.relative_path,
          code: conflictCode, conflictingPath: conflictPath,
        });
        totalConflicts += 1;
      } else {
        store.updateEntry(planId, version, entry.relative_path, { destination_relative: destination, destination_key: destinationKey });
      }
    }
    await yieldControl();
  }

  const refreshed = store.getPlan(planId, version);
  const hash = createHash('sha256');
  updateCanonical(hash, {
    schemaVersion: refreshed.schema_version,
    rulesVersion: refreshed.rules_version || rulesVersion,
    plannerVersion: refreshed.planner_version || plannerVersion,
    scopeMode: refreshed.scope_mode,
    aiEnabled: Boolean(refreshed.ai_enabled),
    modelName: refreshed.ai_enabled ? refreshed.model_name : null,
    rootIdentity: initialRootIdentity,
  });
  afterPath = '';
  for (;;) {
    const page = store.listEntries(planId, version, { afterPath, limit: digestPageSize });
    if (!page.length) break;
    for (const entry of page) {
      updateCanonical(hash, {
        path: entry.relative_path,
        kind: entry.entry_kind,
        sourceFingerprint: entry.source_fingerprint,
        protected: Boolean(entry.protected),
        projectRoot: entry.project_root,
        groupId: entry.group_id,
        categoryId: entry.category_id,
        confidence: entry.confidence,
        disposition: entry.disposition,
        destination: entry.destination_relative,
        destinationKey: entry.destination_key,
        reviewReason: entry.review_reason,
        sourceState: entry.source_state,
      });
    }
    afterPath = page.at(-1).relative_path;
  }
  const digest = hash.digest('hex');
  const status = totalConflicts || refreshed.counts.review ? 'needs_review' : 'preview_ready';
  store.setStatus(planId, version, status, {
    digest,
    summary: { ...refreshed.summary, conflicts: totalConflicts, ready: status === 'preview_ready' },
  });
  return { status, digest, conflicts: totalConflicts, summary: refreshed.summary };
}

export async function markInterruptedPlans(store) {
  const interrupted = store.listInterrupted().filter((plan) => plan.status !== 'interrupted');
  for (const item of interrupted) store.setStatus(item.plan_id, item.active_version, 'interrupted', { error: 'Application stopped before planning completed; revalidate before preview.' });
  return interrupted.length;
}
