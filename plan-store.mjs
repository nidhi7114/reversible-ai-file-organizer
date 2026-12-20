import Database from 'better-sqlite3';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { randomUUID } from 'node:crypto';

const schemaVersion = 2;
const insertBatchLimit = 64;
const planStatuses = new Set([
  'scanning', 'classifying', 'validating', 'preview_ready', 'needs_review', 'partial',
  'failed', 'cancelled', 'interrupted', 'stale', 'superseded',
]);
const versionStatuses = new Set(planStatuses);
const entryKinds = new Set(['file', 'directory']);
const confidenceValues = new Set(['high', 'medium', 'low', 'unclassified']);
const dispositions = new Set(['move', 'keep', 'review', 'protected', 'unclassified']);
const batchStates = new Set(['pending', 'complete', 'failed']);
const entryColumns = new Set([
  'category_id', 'confidence', 'disposition', 'destination_relative', 'destination_key',
  'review_reason', 'group_id', 'source_state',
]);

export function defaultPlanDatabasePath(homeDirectory = homedir()) {
  return join(homeDirectory, '.file-organizer', 'plans', 'plans.sqlite');
}

export async function openPlanStore({ databasePath = defaultPlanDatabasePath() } = {}) {
  await mkdir(dirname(databasePath), { recursive: true });
  const database = new Database(databasePath);
  database.pragma('journal_mode = WAL');
  database.pragma('synchronous = FULL');
  database.pragma('foreign_keys = ON');
  database.pragma('busy_timeout = 5000');
  migrate(database);
  return createStore(database);
}

function migrate(database) {
  const current = database.pragma('user_version', { simple: true });
  if (current > schemaVersion) throw new Error(`Plan database schema ${current} is newer than supported schema ${schemaVersion}.`);
  if (current < 1) {
    const migrateV1 = database.transaction(() => {
    database.exec(`
      CREATE TABLE plans (
        plan_id TEXT PRIMARY KEY,
        root_path TEXT NOT NULL,
        root_identity_json TEXT NOT NULL DEFAULT '{}',
        scope_mode TEXT NOT NULL CHECK (scope_mode IN ('preserve', 'tree')),
        ai_enabled INTEGER NOT NULL CHECK (ai_enabled IN (0, 1)),
        model_name TEXT NOT NULL,
        active_version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE plan_versions (
        plan_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        schema_version INTEGER NOT NULL,
        rules_version TEXT NOT NULL,
        planner_version TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('scanning','classifying','validating','preview_ready','needs_review','partial','failed','cancelled','interrupted','stale','superseded')),
        scan_complete INTEGER NOT NULL DEFAULT 0 CHECK (scan_complete IN (0, 1)),
        digest TEXT,
        summary_json TEXT NOT NULL DEFAULT '{}',
        error_text TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (plan_id, version),
        FOREIGN KEY (plan_id) REFERENCES plans(plan_id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE plan_entries (
        plan_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        relative_path TEXT NOT NULL,
        entry_kind TEXT NOT NULL CHECK (entry_kind IN ('file', 'directory')),
        name TEXT NOT NULL,
        extension TEXT NOT NULL DEFAULT '',
        parent_key TEXT NOT NULL DEFAULT '',
        stem_key TEXT NOT NULL DEFAULT '',
        size_bytes TEXT NOT NULL DEFAULT '0',
        device_id TEXT NOT NULL DEFAULT '',
        file_id TEXT NOT NULL DEFAULT '',
        mtime_ns TEXT NOT NULL DEFAULT '',
        ctime_ns TEXT NOT NULL DEFAULT '',
        protected INTEGER NOT NULL DEFAULT 0 CHECK (protected IN (0, 1)),
        protection_reason TEXT,
        project_root TEXT,
        group_id TEXT,
        category_id TEXT,
        confidence TEXT NOT NULL DEFAULT 'unclassified' CHECK (confidence IN ('high','medium','low','unclassified')),
        disposition TEXT NOT NULL DEFAULT 'unclassified' CHECK (disposition IN ('move','keep','review','protected','unclassified')),
        destination_relative TEXT,
        destination_key TEXT,
        review_reason TEXT,
        source_fingerprint TEXT NOT NULL DEFAULT '',
        source_state TEXT NOT NULL DEFAULT 'unverified',
        PRIMARY KEY (plan_id, version, relative_path),
        FOREIGN KEY (plan_id, version) REFERENCES plan_versions(plan_id, version) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE plan_conflicts (
        plan_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        conflict_key TEXT NOT NULL,
        entry_path TEXT NOT NULL,
        code TEXT NOT NULL,
        conflicting_path TEXT NOT NULL DEFAULT '',
        resolution TEXT NOT NULL DEFAULT 'unresolved' CHECK (resolution IN ('unresolved','leave_in_place','user_resolved')),
        PRIMARY KEY (plan_id, version, conflict_key, entry_path, code, conflicting_path),
        FOREIGN KEY (plan_id, version, entry_path) REFERENCES plan_entries(plan_id, version, relative_path) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE ai_batches (
        plan_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        batch_number INTEGER NOT NULL,
        input_digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending','complete','failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        response_json TEXT,
        error_text TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (plan_id, version, batch_number),
        FOREIGN KEY (plan_id, version) REFERENCES plan_versions(plan_id, version) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE plan_issues (
        issue_id INTEGER PRIMARY KEY,
        plan_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        path TEXT NOT NULL,
        kind TEXT NOT NULL,
        reason TEXT NOT NULL,
        FOREIGN KEY (plan_id, version) REFERENCES plan_versions(plan_id, version) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX idx_plan_versions_status_updated ON plan_versions(status, updated_at);
      CREATE INDEX idx_plan_entries_category ON plan_entries(plan_id, version, category_id, confidence, relative_path);
      CREATE INDEX idx_plan_entries_project ON plan_entries(plan_id, version, project_root, relative_path);
      CREATE INDEX idx_plan_entries_destination ON plan_entries(plan_id, version, destination_key);
      CREATE INDEX idx_plan_entries_group ON plan_entries(plan_id, version, group_id, relative_path);
      CREATE INDEX idx_plan_entries_media_stem ON plan_entries(plan_id, version, entry_kind, parent_key, stem_key, extension);
      CREATE INDEX idx_plan_conflicts_review ON plan_conflicts(plan_id, version, resolution, code);
      CREATE INDEX idx_ai_batches_state ON ai_batches(plan_id, version, state, batch_number);
      CREATE INDEX idx_plan_issues_page ON plan_issues(plan_id, version, issue_id);
      CREATE INDEX idx_plan_issues_path ON plan_issues(plan_id, version, path);
    `);
      database.pragma('user_version = 1');
    });
    migrateV1();
  }
  if (database.pragma('user_version', { simple: true }) < 2) {
    const migrateV2 = database.transaction(() => {
      database.exec('ALTER TABLE plan_entries ADD COLUMN source_key TEXT NOT NULL DEFAULT "";');
      const rows = database.prepare('SELECT plan_id, version, relative_path FROM plan_entries').iterate();
      const update = database.prepare('UPDATE plan_entries SET source_key = ? WHERE plan_id = ? AND version = ? AND relative_path = ?');
      for (const row of rows) update.run(row.relative_path.normalize('NFC').toLocaleLowerCase('en-US'), row.plan_id, row.version, row.relative_path);
      database.exec('CREATE INDEX idx_plan_entries_source_key ON plan_entries(plan_id, version, source_key);');
      database.pragma('user_version = 2');
    });
    migrateV2();
  }
}

function createStore(database) {
  let isClosed = false;
  const insertPlan = database.prepare(`
    INSERT INTO plans (plan_id, root_path, root_identity_json, scope_mode, ai_enabled, model_name, active_version, created_at, updated_at)
    VALUES (@planId, @rootPath, @rootIdentity, @scopeMode, @aiEnabled, @modelName, 1, @now, @now)
  `);
  const insertVersion = database.prepare(`
    INSERT INTO plan_versions (plan_id, version, schema_version, rules_version, planner_version, status, created_at, updated_at)
    VALUES (@planId, @version, @schemaVersion, @rulesVersion, @plannerVersion, @status, @now, @now)
  `);
  const insertEntry = database.prepare(`
    INSERT INTO plan_entries (
      plan_id, version, relative_path, entry_kind, name, extension, size_bytes, source_key,
      parent_key, stem_key, device_id, file_id, mtime_ns, ctime_ns, protected, protection_reason,
      project_root, group_id, category_id, confidence, disposition,
      destination_relative, destination_key, review_reason, source_fingerprint, source_state
    ) VALUES (
      @planId, @version, @relativePath, @entryKind, @name, @extension, @sizeBytes, @sourceKey,
      @parentKey, @stemKey, @deviceId, @fileId, @mtimeNs, @ctimeNs, @protected, @protectionReason,
      @projectRoot, @groupId, @categoryId, @confidence, @disposition,
      @destinationRelative, @destinationKey, @reviewReason, @sourceFingerprint, @sourceState
    )
  `);
  const insertEntriesTransaction = database.transaction((planId, version, records) => {
    for (const record of records) insertEntry.run(normalizeEntry(planId, version, record));
  });
  const insertIssuesTransaction = database.transaction((planId, version, issues) => {
    const insertIssue = database.prepare(`
      INSERT INTO plan_issues (plan_id, version, path, kind, reason) VALUES (?, ?, ?, ?, ?)
    `);
    for (const issue of issues) insertIssue.run(planId, version, issue.path, issue.kind, issue.reason);
  });

  function assertVersion(planId, version) {
    const row = database.prepare('SELECT status, scan_complete FROM plan_versions WHERE plan_id = ? AND version = ?').get(planId, version);
    if (!row) throw new Error('Plan version not found.');
    return row;
  }

  return {
    databasePath: database.name,
    close() {
      if (isClosed) return;
      database.close();
      isClosed = true;
    },
    createPlan({ planId = randomUUID(), rootPath, rootIdentity = {}, scopeMode = 'preserve', aiEnabled = true, modelName = 'qwen2.5:3b', schema = 1, rulesVersion = '1', plannerVersion = '1' }) {
      if (!rootPath || !['preserve', 'tree'].includes(scopeMode)) throw new Error('Plan root and supported scope mode are required.');
      const now = new Date().toISOString();
      const transaction = database.transaction(() => {
        insertPlan.run({ planId, rootPath, rootIdentity: JSON.stringify(rootIdentity), scopeMode, aiEnabled: aiEnabled ? 1 : 0, modelName, now });
        insertVersion.run({ planId, version: 1, schemaVersion: schema, rulesVersion, plannerVersion, status: 'scanning', now });
      });
      transaction();
      return planId;
    },
    setRootIdentity(planId, rootIdentity) {
      if (!rootIdentity || typeof rootIdentity !== 'object' || Array.isArray(rootIdentity)) throw new Error('A root identity object is required.');
      const result = database.prepare('UPDATE plans SET root_identity_json = ?, updated_at = ? WHERE plan_id = ?')
        .run(JSON.stringify(rootIdentity), new Date().toISOString(), planId);
      if (!result.changes) throw new Error('Plan not found.');
    },
    resetIncompleteVersion(planId, version) {
      const current = assertVersion(planId, version);
      if (!['interrupted', 'partial', 'failed', 'cancelled'].includes(current.status)) throw new Error('Only incomplete plans can be rescanned.');
      const now = new Date().toISOString();
      const transaction = database.transaction(() => {
        database.prepare('DELETE FROM plan_entries WHERE plan_id = ? AND version = ?').run(planId, version);
        database.prepare('DELETE FROM plan_conflicts WHERE plan_id = ? AND version = ?').run(planId, version);
        database.prepare('DELETE FROM plan_issues WHERE plan_id = ? AND version = ?').run(planId, version);
        database.prepare('DELETE FROM ai_batches WHERE plan_id = ? AND version = ?').run(planId, version);
        database.prepare(`UPDATE plan_versions SET status = 'scanning', scan_complete = 0, digest = NULL,
          summary_json = '{}', error_text = NULL, updated_at = ? WHERE plan_id = ? AND version = ?`).run(now, planId, version);
        database.prepare('UPDATE plans SET root_identity_json = ?, updated_at = ? WHERE plan_id = ?').run('{}', now, planId);
      });
      transaction();
    },
    insertEntryBatch(planId, version, records) {
      if (!Array.isArray(records) || records.length > insertBatchLimit) throw new Error(`Entry batches must contain at most ${insertBatchLimit} records.`);
      const current = assertVersion(planId, version);
      if (!['scanning', 'classifying', 'validating'].includes(current.status)) throw new Error('Entries cannot be appended to a finalized plan version.');
      if (records.length) insertEntriesTransaction(planId, version, records);
      return records.length;
    },
    insertIssueBatch(planId, version, issues) {
      if (!Array.isArray(issues) || issues.length > insertBatchLimit) throw new Error(`Issue batches must contain at most ${insertBatchLimit} records.`);
      const current = assertVersion(planId, version);
      if (!['scanning', 'classifying', 'validating'].includes(current.status)) throw new Error('Issues cannot be appended to a finalized plan version.');
      for (const issue of issues) {
        if (typeof issue.path !== 'string' || typeof issue.kind !== 'string' || typeof issue.reason !== 'string') {
          throw new Error('Unsupported-entry records require a path, kind, and reason.');
        }
      }
      if (issues.length) insertIssuesTransaction(planId, version, issues);
      return issues.length;
    },
    setStatus(planId, version, status, { scanComplete, digest, summary, error } = {}) {
      if (!planStatuses.has(status) || !versionStatuses.has(status)) throw new Error('Invalid plan lifecycle status.');
      const current = assertVersion(planId, version);
      if (current.status === 'superseded') throw new Error('A superseded plan version cannot be changed.');
      if (scanComplete === true && !['scanning', 'classifying', 'validating'].includes(current.status)) {
        throw new Error('Only an active scan/planning version can record scan completion.');
      }
      if (status === 'preview_ready' && (current.scan_complete !== 1 || scanComplete === false)) throw new Error('An incomplete scan cannot produce a preview-ready plan.');
      if (digest !== undefined && !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Plan digest must be a lowercase SHA-256 hex string.');
      if (status === 'preview_ready' && digest === undefined) throw new Error('Preview-ready plans require a canonical digest.');
      const now = new Date().toISOString();
      const updateVersion = database.prepare(`
        UPDATE plan_versions SET status = @status,
          scan_complete = COALESCE(@scanComplete, scan_complete),
          digest = COALESCE(@digest, digest),
          summary_json = COALESCE(@summary, summary_json),
          error_text = COALESCE(@error, error_text), updated_at = @now
        WHERE plan_id = @planId AND version = @version
      `);
      const transaction = database.transaction(() => {
        updateVersion.run({ planId, version, status, scanComplete: scanComplete === undefined ? null : scanComplete ? 1 : 0,
          digest: digest ?? null, summary: summary === undefined ? null : JSON.stringify(summary), error: error ?? null, now });
        database.prepare('UPDATE plans SET updated_at = ? WHERE plan_id = ?').run(now, planId);
      });
      transaction();
    },
    getPlan(planId, version) {
      const plan = database.prepare('SELECT * FROM plans WHERE plan_id = ?').get(planId);
      if (!plan) return null;
      const selectedVersion = version ?? plan.active_version;
      const details = database.prepare('SELECT * FROM plan_versions WHERE plan_id = ? AND version = ?').get(planId, selectedVersion);
      if (!details) return null;
      const counts = database.prepare(`
        SELECT COUNT(*) AS entries,
          SUM(CASE WHEN entry_kind = 'file' THEN 1 ELSE 0 END) AS files,
          SUM(CASE WHEN protected = 1 THEN 1 ELSE 0 END) AS protected,
          SUM(CASE WHEN disposition = 'review' THEN 1 ELSE 0 END) AS review,
          SUM(CASE WHEN disposition = 'move' THEN 1 ELSE 0 END) AS proposed_moves
        FROM plan_entries WHERE plan_id = ? AND version = ?
      `).get(planId, selectedVersion);
      const conflicts = database.prepare(`
        SELECT COUNT(*) AS count FROM plan_conflicts WHERE plan_id = ? AND version = ? AND resolution = 'unresolved'
      `).get(planId, selectedVersion).count;
      return { ...plan, ...details, root_identity: JSON.parse(plan.root_identity_json), summary: JSON.parse(details.summary_json), counts, unresolved_conflicts: conflicts };
    },
    listPlans({ limit = 50, offset = 0 } = {}) {
      const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 50));
      const safeOffset = Math.max(0, Math.trunc(offset) || 0);
      return database.prepare(`
        SELECT p.plan_id, p.scope_mode, p.ai_enabled, p.model_name, p.active_version, p.created_at, p.updated_at,
          v.status, v.digest, v.summary_json
        FROM plans p JOIN plan_versions v ON v.plan_id = p.plan_id AND v.version = p.active_version
        ORDER BY p.updated_at DESC, p.plan_id ASC LIMIT ? OFFSET ?
      `).all(safeLimit, safeOffset).map((row) => ({ ...row, summary: JSON.parse(row.summary_json), summary_json: undefined }));
    },
    listEntries(planId, version, { afterPath = '', limit = 100, categoryId, confidence, disposition, protectedOnly, entryKind } = {}) {
      assertVersion(planId, version);
      const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit) || 100));
      const clauses = ['plan_id = ?', 'version = ?', 'relative_path > ?'];
      const parameters = [planId, version, afterPath];
      if (categoryId) { clauses.push('category_id = ?'); parameters.push(categoryId); }
      if (confidence) { clauses.push('confidence = ?'); parameters.push(confidence); }
      if (disposition) { clauses.push('disposition = ?'); parameters.push(disposition); }
      if (protectedOnly === true) clauses.push('protected = 1');
      if (entryKind) { clauses.push('entry_kind = ?'); parameters.push(entryKind); }
      parameters.push(safeLimit);
      return database.prepare(`SELECT * FROM plan_entries WHERE ${clauses.join(' AND ')} ORDER BY relative_path COLLATE BINARY LIMIT ?`).all(...parameters);
    },
    getEntry(planId, version, relativePath) {
      assertVersion(planId, version);
      return database.prepare('SELECT * FROM plan_entries WHERE plan_id = ? AND version = ? AND relative_path = ?').get(planId, version, relativePath) ?? null;
    },
    findEntriesBySourceKey(planId, version, sourceKey) {
      assertVersion(planId, version);
      return database.prepare('SELECT * FROM plan_entries WHERE plan_id = ? AND version = ? AND source_key = ? ORDER BY relative_path COLLATE BINARY LIMIT 2')
        .all(planId, version, sourceKey);
    },
    clearConflicts(planId, version) {
      assertVersion(planId, version);
      database.prepare('DELETE FROM plan_conflicts WHERE plan_id = ? AND version = ?').run(planId, version);
    },
    listConflicts(planId, version, { afterPath = '', limit = 100 } = {}) {
      assertVersion(planId, version);
      const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit) || 100));
      return database.prepare(`SELECT * FROM plan_conflicts WHERE plan_id = ? AND version = ? AND entry_path > ?
        ORDER BY entry_path COLLATE BINARY, code, conflicting_path COLLATE BINARY LIMIT ?`).all(planId, version, afterPath, safeLimit);
    },
    listMediaStemKeys(planId, version, { afterParent = '', afterStem = '', extensions, limit = 64 }) {
      assertVersion(planId, version);
      const safeLimit = Math.max(1, Math.min(64, Math.trunc(limit) || 64));
      if (!Array.isArray(extensions) || !extensions.length) return [];
      const placeholders = extensions.map(() => '?').join(', ');
      return database.prepare(`
        SELECT parent_key, stem_key FROM plan_entries
        WHERE plan_id = ? AND version = ? AND entry_kind = 'file' AND extension IN (${placeholders})
          AND (parent_key > ? OR (parent_key = ? AND stem_key > ?))
        GROUP BY parent_key, stem_key ORDER BY parent_key, stem_key LIMIT ?
      `).all(planId, version, ...extensions, afterParent, afterParent, afterStem, safeLimit);
    },
    countMediaStemEntries(planId, version, parentKey, stemKey, extensions) {
      assertVersion(planId, version);
      const placeholders = extensions.map(() => '?').join(', ');
      return database.prepare(`
        SELECT COUNT(*) AS count FROM plan_entries WHERE plan_id = ? AND version = ? AND entry_kind = 'file'
          AND parent_key = ? AND stem_key = ? AND extension IN (${placeholders})
      `).get(planId, version, parentKey, stemKey, ...extensions).count;
    },
    listMediaStemEntries(planId, version, parentKey, stemKey, extensions, { afterPath = '', limit = 64 } = {}) {
      assertVersion(planId, version);
      const safeLimit = Math.max(1, Math.min(64, Math.trunc(limit) || 64));
      const placeholders = extensions.map(() => '?').join(', ');
      return database.prepare(`
        SELECT * FROM plan_entries WHERE plan_id = ? AND version = ? AND entry_kind = 'file'
          AND parent_key = ? AND stem_key = ? AND extension IN (${placeholders}) AND relative_path > ?
        ORDER BY relative_path COLLATE BINARY LIMIT ?
      `).all(planId, version, parentKey, stemKey, ...extensions, afterPath, safeLimit);
    },
    updateClassificationBatch(planId, version, classifications) {
      if (!Array.isArray(classifications) || classifications.length > insertBatchLimit) throw new Error(`Classification batches must contain at most ${insertBatchLimit} records.`);
      const current = assertVersion(planId, version);
      if (current.status !== 'classifying') throw new Error('Plan is not in the classifying state.');
      const update = database.prepare(`
        UPDATE plan_entries SET category_id = @categoryId, confidence = @confidence,
          disposition = @disposition, group_id = @groupId, review_reason = @reviewReason
        WHERE plan_id = @planId AND version = @version AND relative_path = @relativePath AND entry_kind = 'file'
      `);
      const transaction = database.transaction((rows) => {
        for (const row of rows) {
          if (!confidenceValues.has(row.confidence) || !dispositions.has(row.disposition)) throw new Error('Classification batch contains invalid confidence or disposition.');
          const result = update.run({ ...row, planId, version });
          if (!result.changes) throw new Error(`File entry was not found: ${row.relativePath}`);
        }
      });
      transaction(classifications);
      return classifications.length;
    },
    updateSourceStateBatch(planId, version, records) {
      if (!Array.isArray(records) || records.length > insertBatchLimit) throw new Error(`Source verification batches must contain at most ${insertBatchLimit} records.`);
      const current = assertVersion(planId, version);
      if (current.status !== 'validating') throw new Error('Plan is not in the validating state.');
      const update = database.prepare('UPDATE plan_entries SET source_state = ? WHERE plan_id = ? AND version = ? AND relative_path = ?');
      const transaction = database.transaction((rows) => {
        for (const record of rows) {
          if (!['verified', 'changed', 'missing'].includes(record.state)) throw new Error('Source verification state is invalid.');
          update.run(record.state, planId, version, record.relativePath);
        }
      });
      transaction(records);
      return records.length;
    },
    markAllSourceStates(planId, version, state) {
      const current = assertVersion(planId, version);
      if (current.status !== 'validating' || !['unverified', 'missing'].includes(state)) throw new Error('Plan cannot be reset for source validation.');
      return database.prepare('UPDATE plan_entries SET source_state = ? WHERE plan_id = ? AND version = ?').run(state, planId, version).changes;
    },
    countSourceStates(planId, version, state) {
      assertVersion(planId, version);
      return database.prepare('SELECT COUNT(*) AS count FROM plan_entries WHERE plan_id = ? AND version = ? AND source_state = ?')
        .get(planId, version, state).count;
    },
    listIssues(planId, version, { afterIssueId = 0, limit = 100 } = {}) {
      assertVersion(planId, version);
      const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit) || 100));
      return database.prepare(`
        SELECT issue_id, path, kind, reason FROM plan_issues
        WHERE plan_id = ? AND version = ? AND issue_id > ? ORDER BY issue_id LIMIT ?
      `).all(planId, version, afterIssueId, safeLimit);
    },
    createNextVersion(planId, expectedVersion) {
      const now = new Date().toISOString();
      const transaction = database.transaction(() => {
        const plan = database.prepare('SELECT active_version FROM plans WHERE plan_id = ?').get(planId);
        if (!plan || plan.active_version !== expectedVersion) throw new Error('Plan version changed; reload the latest preview.');
        const previous = database.prepare('SELECT * FROM plan_versions WHERE plan_id = ? AND version = ?').get(planId, expectedVersion);
        if (!previous || previous.status === 'superseded') throw new Error('Plan version cannot be edited.');
        const nextVersion = expectedVersion + 1;
        database.prepare(`
          INSERT INTO plan_versions (plan_id, version, schema_version, rules_version, planner_version, status, scan_complete, summary_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'validating', ?, ?, ?, ?)
        `).run(planId, nextVersion, previous.schema_version, previous.rules_version, previous.planner_version,
          previous.scan_complete, previous.summary_json, now, now);
        database.prepare(`
          INSERT INTO plan_entries (
            plan_id, version, relative_path, entry_kind, name, extension, size_bytes, source_key, parent_key, stem_key, device_id, file_id,
            mtime_ns, ctime_ns, protected, protection_reason, project_root, group_id, category_id, confidence,
            disposition, destination_relative, destination_key, review_reason, source_fingerprint, source_state
          ) SELECT plan_id, ?, relative_path, entry_kind, name, extension, size_bytes, source_key, parent_key, stem_key, device_id, file_id,
            mtime_ns, ctime_ns, protected, protection_reason, project_root, group_id, category_id, confidence,
            disposition, destination_relative, destination_key, review_reason, source_fingerprint, source_state
          FROM plan_entries WHERE plan_id = ? AND version = ?
          `).run(nextVersion, planId, expectedVersion);
        database.prepare(`
          INSERT INTO plan_conflicts (plan_id, version, conflict_key, entry_path, code, conflicting_path, resolution)
          SELECT plan_id, ?, conflict_key, entry_path, code, conflicting_path, resolution FROM plan_conflicts
          WHERE plan_id = ? AND version = ?
        `).run(nextVersion, planId, expectedVersion);
        database.prepare(`
          INSERT INTO plan_issues (plan_id, version, path, kind, reason)
          SELECT plan_id, ?, path, kind, reason FROM plan_issues WHERE plan_id = ? AND version = ?
        `).run(nextVersion, planId, expectedVersion);
        database.prepare(`UPDATE plan_versions SET status = 'superseded', updated_at = ? WHERE plan_id = ? AND version = ?`).run(now, planId, expectedVersion);
        database.prepare('UPDATE plans SET active_version = ?, updated_at = ? WHERE plan_id = ?').run(nextVersion, now, planId);
        return nextVersion;
      });
      return transaction();
    },
    updateEntry(planId, version, relativePath, changes) {
      const current = assertVersion(planId, version);
      if (current.status !== 'validating') throw new Error('Only a new validating plan version can be edited.');
      const fields = Object.entries(changes).filter(([name]) => entryColumns.has(name));
      if (fields.length !== Object.keys(changes).length || fields.length === 0) throw new Error('Entry update contains unsupported fields.');
      const assignments = fields.map(([name]) => `${name} = ?`).join(', ');
      const result = database.prepare(`UPDATE plan_entries SET ${assignments} WHERE plan_id = ? AND version = ? AND relative_path = ?`)
        .run(...fields.map(([, value]) => value), planId, version, relativePath);
      if (!result.changes) throw new Error('Plan entry not found.');
    },
    saveBatch(planId, version, { batchNumber, inputDigest, state, attempts = 0, response, error }) {
      assertVersion(planId, version);
      if (!Number.isInteger(batchNumber) || batchNumber < 0 || !/^[a-f0-9]{64}$/.test(inputDigest) || !batchStates.has(state)) {
        throw new Error('Classifier batch metadata is invalid.');
      }
      if (state === 'complete' && response === undefined) throw new Error('Completed classifier batches require a validated response.');
      database.prepare(`
        INSERT INTO ai_batches (plan_id, version, batch_number, input_digest, state, attempts, response_json, error_text, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(plan_id, version, batch_number) DO UPDATE SET input_digest = excluded.input_digest,
          state = excluded.state, attempts = excluded.attempts, response_json = excluded.response_json,
          error_text = excluded.error_text, updated_at = excluded.updated_at
      `).run(planId, version, batchNumber, inputDigest, state, attempts,
        response === undefined ? null : JSON.stringify(response), error ?? null, new Date().toISOString());
    },
    listBatches(planId, version) {
      assertVersion(planId, version);
      return database.prepare('SELECT * FROM ai_batches WHERE plan_id = ? AND version = ? ORDER BY batch_number').all(planId, version)
        .map((row) => ({ ...row, response: row.response_json === null ? null : JSON.parse(row.response_json), response_json: undefined }));
    },
    listInterrupted() {
      return database.prepare(`
        SELECT p.plan_id, p.active_version, v.status FROM plans p JOIN plan_versions v
          ON v.plan_id = p.plan_id AND v.version = p.active_version
        WHERE v.status IN ('scanning','classifying','validating','interrupted') ORDER BY p.created_at
      `).all();
    },
    insertConflict(planId, version, conflict) {
      assertVersion(planId, version);
      database.prepare(`
        INSERT OR IGNORE INTO plan_conflicts (plan_id, version, conflict_key, entry_path, code, conflicting_path, resolution)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(planId, version, conflict.conflictKey, conflict.entryPath, conflict.code,
        conflict.conflictingPath ?? '', conflict.resolution ?? 'unresolved');
    },
  };
}

function normalizeEntry(planId, version, record) {
  const relativePath = record.relativePath ?? record.path;
  const entryKind = record.entryKind ?? (record.kind === 'directory' ? 'directory' : 'file');
  if (typeof relativePath !== 'string' || !relativePath || !entryKinds.has(entryKind)) throw new Error('Plan entry path or kind is invalid.');
  const confidence = record.confidence ?? 'unclassified';
  const disposition = record.disposition ?? (record.protected ? 'protected' : 'unclassified');
  if (!confidenceValues.has(confidence) || !dispositions.has(disposition)) throw new Error('Plan entry confidence or disposition is invalid.');
  const timeValue = (value) => value === undefined || value === null ? '' : String(value);
  const size = record.sizeBytes ?? record.size ?? 0;
  const name = record.name ?? relativePath.split('/').at(-1);
  const extension = record.extension ?? '';
  const foldedPath = relativePath.normalize('NFC').toLocaleLowerCase('en-US');
  const parentKey = entryKind === 'directory' ? foldedPath : posix.dirname(foldedPath);
  const stem = extension && name.toLocaleLowerCase('en-US').endsWith(extension)
    ? name.slice(0, -extension.length)
    : name;
  return {
    planId,
    version,
    relativePath,
    entryKind,
    name,
    extension,
    parentKey,
    stemKey: stem.normalize('NFC').toLocaleLowerCase('en-US'),
    sourceKey: foldedPath,
    sizeBytes: String(size),
    deviceId: String(record.deviceId ?? record.identity?.device ?? ''),
    fileId: String(record.fileId ?? record.identity?.file ?? ''),
    mtimeNs: timeValue(record.mtimeNs),
    ctimeNs: timeValue(record.ctimeNs),
    protected: record.protected ? 1 : 0,
    protectionReason: record.protectionReason ?? null,
    projectRoot: record.projectRoot ?? null,
    groupId: record.groupId ?? null,
    categoryId: record.categoryId ?? null,
    confidence,
    disposition,
    destinationRelative: record.destinationRelative ?? null,
    destinationKey: record.destinationKey ?? null,
    reviewReason: record.reviewReason ?? null,
    sourceFingerprint: record.sourceFingerprint ?? '',
    sourceState: record.sourceState ?? 'unverified',
  };
}
