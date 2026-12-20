import { lstat, opendir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, extname, join, relative, sep } from 'node:path';
import { isPathWithinRoot, resolveCanonicalWithinRoot, resolveWithinRoot } from './filesystem-safety.mjs';
import { createWindowsReparseInspector } from './windows-reparse.mjs';

const progressInterval = 256;
const entryBatchSize = 64;
const sampleLimit = 50;
const projectMarkers = new Set([
  '.git', 'package.json', 'pyproject.toml', 'setup.py', 'setup.cfg', 'pipfile', 'cargo.toml', 'go.mod',
  'pom.xml', 'build.gradle', 'build.gradle.kts', 'composer.json', 'gemfile', 'makefile', 'justfile',
  'mix.exs', 'deno.json', 'deno.jsonc', 'bun.lockb', 'bun.lock', 'pnpm-workspace.yaml',
]);
const protectedExtensions = new Set([
  '.7z', '.apk', '.appx', '.appxbundle', '.ar', '.br', '.bz2', '.cab', '.deb', '.dmg', '.egg', '.exe',
  '.gz', '.img', '.iso', '.jar', '.lzh', '.lz', '.lz4', '.msi', '.msix', '.msixbundle', '.msu', '.msp',
  '.pkg', '.rar', '.rpm', '.tar', '.tgz', '.vhd', '.vhdx', '.whl', '.xz', '.z', '.zip', '.zst',
]);
const protectedDirectoryNames = new Set(['.git', 'node_modules']);
const sourceDirectoryNames = new Set(['src', 'source', 'tests', 'test', 'app']);

function normalized(value) {
  return value.toLocaleLowerCase('en-US');
}

function cancellationError() {
  return Object.assign(new Error('Scan cancelled.'), { name: 'AbortError' });
}

function entryIsLink(entry, stat) {
  return entry.isSymbolicLink() || stat?.isSymbolicLink?.() === true;
}

function projectMarkerStatus(name) {
  const folded = normalized(name);
  return projectMarkers.has(folded) || folded.endsWith('.sln') || folded.endsWith('.csproj') ||
    folded.endsWith('.fsproj') || folded.endsWith('.vcxproj');
}

async function detectProjectDirectory(absoluteDirectory, signal, onProgress, relativeDirectory, stats, openDirectory) {
  let hasProjectMarker = false;
  let hasRequirements = false;
  let hasPythonSource = false;
  let hasPythonConfig = false;
  const handle = await openDirectory(absoluteDirectory);
  for await (const entry of handle) {
    if (signal?.aborted) throw cancellationError();
    stats.probeEntries += 1;
    if (!entry.isSymbolicLink()) {
      const folded = normalized(entry.name);
      if (projectMarkerStatus(entry.name)) hasProjectMarker = true;
      if (folded === 'requirements.txt') hasRequirements = true;
      if (folded.endsWith('.py') || (entry.isDirectory() && sourceDirectoryNames.has(folded))) hasPythonSource = true;
      if (['pyproject.toml', 'setup.cfg', 'setup.py', 'pytest.ini', 'tox.ini'].includes(folded)) hasPythonConfig = true;
    }
    if (stats.probeEntries % progressInterval === 0) {
      await onProgress({ phase: 'project-detection', entriesSeen: stats.probeEntries, currentDirectory: relativeDirectory || '.' });
      if (signal?.aborted) throw cancellationError();
    }
  }
  return hasProjectMarker || (hasRequirements && hasPythonSource && hasPythonConfig);
}

function sameDirectorySnapshot(before, after) {
  const sameStableIdentity = before.ino === '0' || after.ino === '0' || before.ino === after.ino;
  return before.dev === after.dev && sameStableIdentity && before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs && before.size === after.size;
}

async function directorySnapshot(path, lstatPath) {
  const stat = await lstatPath(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Directory changed type or became a link during scan.');
  return {
    dev: String(stat.dev), ino: String(stat.ino), mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs), size: String(stat.size),
  };
}

function outsideRoot(root, candidate) {
  return !isPathWithinRoot(root, candidate);
}

function reportReason(error) {
  if (error.code === 'EACCES' || error.code === 'EPERM') return 'Permission denied; entry was not inspected.';
  if (error.code === 'ENOENT') return 'Entry disappeared during scan.';
  if (error.code === 'ENOTDIR') return 'Entry changed type during scan.';
  return error.message || 'Unsupported or inaccessible filesystem entry.';
}

function protectionReason(relativePath, name, projectRoot, protectedTreeReason) {
  const extension = extname(name).toLocaleLowerCase('en-US');
  if (protectedExtensions.has(extension)) return 'Installer, disk image, or archive; protected by default.';
  if (protectedTreeReason) return protectedTreeReason;
  if (projectRoot) return `Belongs to detected project at ${projectRoot}.`;
  if (relativePath.split('/').some((part) => protectedDirectoryNames.has(normalized(part)))) {
    return 'Inside a protected dependency or version-control directory.';
  }
  return null;
}

function relativeCanonicalPath(root, canonicalPath) {
  return relative(root, canonicalPath).split(sep).join('/');
}

function sourceFingerprint(relativePath, stat) {
  const canonical = JSON.stringify({
    path: relativePath.normalize('NFC'), device: String(stat.dev), file: String(stat.ino),
    size: String(stat.size), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Scan a directory without retaining its full inventory. File and directory
 * records are delivered to callbacks as discovered. Only bounded samples and
 * counters are retained unless a caller explicitly stores streamed records.
 */
export async function scanDirectory(rootDirectory, {
  onProgress = () => {}, onFile = () => {}, onDirectory = () => {}, onProject = () => {}, onUnsupported = () => {}, signal,
  openDirectory = opendir, lstatPath = lstat, inspectReparseBatch,
} = {}) {
  const requestedRootStat = await lstatPath(rootDirectory);
  if (!requestedRootStat.isDirectory() || requestedRootStat.isSymbolicLink()) throw new Error('The scan root is not a regular directory or is a symbolic link/junction.');
  const root = await realpath(rootDirectory);
  const rootStat = await lstatPath(root, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('The scan root is not a regular directory.');
  const rootIdentity = {
    device: String(rootStat.dev),
    file: String(rootStat.ino),
    mtimeNs: String(rootStat.mtimeNs),
    ctimeNs: String(rootStat.ctimeNs),
  };

  const summary = {
    files: 0,
    directories: 0,
    bytes: 0,
    protectedFiles: 0,
    protectedDirectories: 0,
    detectedProjectCount: 0,
    detectedProjects: [],
    symlinksSkipped: 0,
    reparsePointsSkipped: 0,
    inaccessibleEntries: 0,
    unsupportedEntries: 0,
    changedEntries: 0,
    changedDirectories: 0,
    complete: true,
    samples: [],
    unsupportedSamples: [],
  };
  const stats = { entriesSeen: 0, probeEntries: 0 };
  let windowsInspector;
  if (inspectReparseBatch === undefined && process.platform === 'win32') {
    windowsInspector = createWindowsReparseInspector();
    inspectReparseBatch = windowsInspector.inspect;
  }
  if (inspectReparseBatch === undefined) inspectReparseBatch = async (paths) => paths.map(() => 'regular');

  const issue = async (path, reason, kind = 'unsupported') => {
    summary.complete = false;
    summary.unsupportedEntries += 1;
    if (kind === 'inaccessible') summary.inaccessibleEntries += 1;
    if (kind === 'symlink') {
      summary.symlinksSkipped += 1;
      summary.reparsePointsSkipped += 1;
    }
    if (kind === 'reparse') summary.reparsePointsSkipped += 1;
    if (kind === 'changed') summary.changedEntries += 1;
    if (kind === 'changed-directory') summary.changedDirectories += 1;
    if (summary.unsupportedSamples.length < sampleLimit) summary.unsupportedSamples.push({ path, reason, kind });
    await onUnsupported({ path, reason, kind });
  };

  async function walk(relativeDirectory, parentProjectRoot = null, parentProtectionReason = null) {
    if (signal?.aborted) throw cancellationError();
    const isRoot = !relativeDirectory || relativeDirectory === '.';
    const absoluteDirectory = isRoot ? root : resolveWithinRoot(root, relativeDirectory);
    let before;
    let isProject;
    try {
      before = await directorySnapshot(absoluteDirectory, lstatPath);
      isProject = await detectProjectDirectory(absoluteDirectory, signal, onProgress, relativeDirectory, stats, openDirectory);
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      await issue(relativeDirectory || '.', reportReason(error), error.code === 'EACCES' || error.code === 'EPERM' ? 'inaccessible' : 'unsupported');
      return;
    }

    const projectRoot = isProject ? (isRoot ? '.' : relativeDirectory) : parentProjectRoot;
    const directoryName = isRoot ? '' : basename(relativeDirectory);
    const specialName = normalized(directoryName);
    const currentProtectionReason = parentProtectionReason ||
      (protectedDirectoryNames.has(specialName) ? `Inside protected ${directoryName} directory.` : null);
    if (isProject) {
      summary.detectedProjectCount += 1;
      if (summary.detectedProjects.length < sampleLimit) summary.detectedProjects.push({ path: relativeDirectory || '.', id: relativeDirectory || '.' });
      await onProject({ path: relativeDirectory || '.', id: relativeDirectory || '.' });
    }
    if (!isRoot) {
      await onDirectory({
        path: relativeDirectory,
        protected: Boolean(projectRoot || currentProtectionReason),
        ...(currentProtectionReason ? { protectionReason: currentProtectionReason } : {}),
        projectRoot,
        identity: { device: before.dev, file: before.ino },
        sizeBytes: before.size,
        mtimeNs: before.mtimeNs,
        ctimeNs: before.ctimeNs,
        sourceFingerprint: sourceFingerprint(relativeDirectory, { ...before, size: BigInt(before.size), dev: BigInt(before.dev), ino: BigInt(before.ino), mtimeNs: BigInt(before.mtimeNs), ctimeNs: BigInt(before.ctimeNs) }),
      });
      if (projectRoot || currentProtectionReason) summary.protectedDirectories += 1;
    } else if (projectRoot) {
      // The selected root is a detected project, so all descendants belong to it.
    }

    let handle;
    try {
      handle = await openDirectory(absoluteDirectory);
    } catch (error) {
      await issue(relativeDirectory || '.', reportReason(error), error.code === 'EACCES' || error.code === 'EPERM' ? 'inaccessible' : 'unsupported');
      return;
    }

    async function processBatch(entries) {
      const candidates = [];
      for (const entry of entries) {
        const childPath = isRoot ? entry.name : `${relativeDirectory}/${entry.name}`;
        if (entry.isSymbolicLink()) {
          candidates.push({ entry, childPath, issue: ['Symbolic link or junction; not followed.', 'symlink'] });
          continue;
        }
        try {
          candidates.push({ entry, childPath, childAbsolute: resolveWithinRoot(root, childPath) });
        } catch (error) {
          candidates.push({ childPath, issue: [`${reportReason(error)} Not included in a future move plan.`, 'unsupported'] });
        }
      }
      const inspectable = candidates.filter((candidate) => candidate.childAbsolute);
      let reparseStatuses;
      try {
        reparseStatuses = await inspectReparseBatch(inspectable.map(({ childAbsolute }) => childAbsolute));
        if (!Array.isArray(reparseStatuses) || reparseStatuses.length !== inspectable.length) throw new Error('Reparse inspector returned the wrong number of results.');
      } catch (error) {
        reparseStatuses = inspectable.map(() => 'unknown');
      }
      let statusIndex = 0;
      for (const candidate of candidates) {
        if (!candidate.childAbsolute) continue;
        const status = reparseStatuses[statusIndex++];
        if (status === 'reparse') candidate.issue = ['Windows reparse point; not included in a future move plan.', 'reparse'];
        else if (status !== 'regular') candidate.issue = ['Could not verify whether this Windows entry is a reparse point; not included in a future move plan.', 'unsupported'];
      }

      const inspected = await Promise.all(candidates.map(async (candidate) => {
        if (candidate.issue) return candidate;
        try {
          const stat = await lstatPath(candidate.childAbsolute, { bigint: true });
          if (entryIsLink(candidate.entry, stat)) return { ...candidate, issue: ['Symbolic link or junction; not followed.', 'symlink'] };
          if (!stat.isDirectory() && !stat.isFile()) return { ...candidate, issue: ['Non-regular filesystem entry; not included in a future move plan.', 'unsupported'] };
          if (process.platform === 'win32' && stat.isDirectory()) {
            const canonical = await resolveCanonicalWithinRoot(root, candidate.childPath);
            const expectedRelative = candidate.childPath.toLocaleLowerCase('en-US');
            const actualRelative = relativeCanonicalPath(root, canonical).toLocaleLowerCase('en-US');
            if (outsideRoot(root, canonical) || expectedRelative !== actualRelative) {
              return { ...candidate, issue: ['Path resolves through an unsupported Windows reparse point or alias; not followed.', 'reparse'] };
            }
          }
          return { ...candidate, stat };
        } catch (error) {
          const kind = error.code === 'EACCES' || error.code === 'EPERM' ? 'inaccessible' : error.code === 'ENOENT' ? 'changed' : 'unsupported';
          return { ...candidate, issue: [`${reportReason(error)} Not included in a future move plan.`, kind] };
        }
      }));

      for (const item of inspected) {
        stats.entriesSeen += 1;
        if (item.issue) await issue(item.childPath, item.issue[0], item.issue[1]);
        else if (item.stat.isDirectory()) {
          summary.directories += 1;
          await walk(item.childPath, projectRoot, currentProtectionReason);
        } else {
          const extension = extname(item.entry.name).toLocaleLowerCase('en-US');
          const reason = protectionReason(item.childPath, item.entry.name, projectRoot, currentProtectionReason);
          const record = {
            path: item.childPath,
            name: item.entry.name,
            extension,
            size: Number(item.stat.size),
            sizeBytes: String(item.stat.size),
            modifiedAt: new Date(Number(item.stat.mtimeNs / 1_000_000n)).toISOString(),
            mtimeNs: String(item.stat.mtimeNs),
            ctimeNs: String(item.stat.ctimeNs),
            identity: { device: String(item.stat.dev), file: String(item.stat.ino) },
            sourceFingerprint: sourceFingerprint(item.childPath, item.stat),
            protected: Boolean(reason),
            ...(reason ? { protectionReason: reason } : {}),
            ...(projectRoot ? { projectRoot } : {}),
          };
          summary.files += 1;
          summary.bytes += record.size;
          if (record.protected) summary.protectedFiles += 1;
          if (summary.samples.length < sampleLimit) {
            const { path, extension: fileExtension, size, protected: isProtected, protectionReason: why, projectRoot: group } = record;
            summary.samples.push({ path, extension: fileExtension, size, protected: isProtected, ...(why ? { protectionReason: why } : {}), ...(group ? { projectId: group } : {}) });
          }
          await onFile(record);
        }

        if (stats.entriesSeen % progressInterval === 0) {
          await onProgress({ phase: 'inventory', entriesSeen: stats.entriesSeen, files: summary.files, directories: summary.directories, bytes: summary.bytes });
          if (signal?.aborted) throw cancellationError();
        }
      }
    }

    let batch = [];
    for await (const entry of handle) {
      if (signal?.aborted) throw cancellationError();
      batch.push(entry);
      if (batch.length >= entryBatchSize) {
        await processBatch(batch);
        batch = [];
      }
    }
    if (batch.length) await processBatch(batch);

    try {
      const after = await directorySnapshot(absoluteDirectory, lstatPath);
      if (!sameDirectorySnapshot(before, after)) await issue(relativeDirectory || '.', 'Directory changed during scan; inventory may be incomplete.', 'changed-directory');
    } catch (error) {
      await issue(relativeDirectory || '.', reportReason(error), error.code === 'EACCES' || error.code === 'EPERM' ? 'inaccessible' : 'changed-directory');
    }
  }

  try {
    await walk('.');
    await onProgress({ phase: 'complete', entriesSeen: stats.entriesSeen, files: summary.files, directories: summary.directories, bytes: summary.bytes, final: true });
    return { root, rootIdentity, summary };
  } finally {
    await windowsInspector?.close();
  }
}
