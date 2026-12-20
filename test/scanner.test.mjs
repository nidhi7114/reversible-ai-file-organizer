import assert from 'node:assert/strict';
import { mkdtemp, mkdir, opendir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { assertNoLinkComponents, resolveCanonicalWithinRoot, resolveDirectoryInput, resolveReadableDirectory, resolveWithinRoot, validateRelativePath } from '../filesystem-safety.mjs';
import { scanDirectory } from '../scanner.mjs';
import { createWindowsReparseInspector } from '../windows-reparse.mjs';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'file-organizer-scan-'));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function collectFiles(root, options = {}) {
  const files = [];
  const result = await scanDirectory(root, { ...options, onFile: async (file) => files.push(file) });
  return { ...result, files };
}

test('relative paths reject traversal, ADS, reserved Windows names, and invalid components', async (context) => {
  const { root, cleanup } = await fixture();
  context.after(cleanup);
  assert.deepEqual(validateRelativePath('project/src/main.py'), ['project', 'src', 'main.py']);
  for (const unsafe of [
    '../outside.txt', 'a/../../outside.txt', 'C:/outside.txt', 'C:\\outside.txt', '\\rooted.txt',
    '\\\\server\\share\\item.txt', 'C:drive-relative.txt', 'folder\\file.txt',
    'file.txt:stream', 'CON', 'con.txt', 'NUL.log', 'LPT1', 'COM¹', 'LPT²', 'trailingspace ', 'trailingdot.', 'bad?.txt',
  ]) assert.throws(() => validateRelativePath(unsafe));
  assert.throws(() => resolveDirectoryInput('C:relative'));
  assert.throws(() => resolveDirectoryInput('C:'));
  assert.throws(() => resolveWithinRoot(root, '../escape'));
  await mkdir(join(root, 'folder'));
  assert.equal(await assertNoLinkComponents(root, 'folder'), join(root, 'folder'));
});

test('scanner protects descendants of detected and overlapping project roots', async (context) => {
  const { root, cleanup } = await fixture();
  context.after(cleanup);
  await mkdir(join(root, 'outer', 'nested-project', 'src'), { recursive: true });
  await writeFile(join(root, 'outer', 'package.json'), '{"name":"outer"}');
  await writeFile(join(root, 'outer', 'readme.md'), 'file in outer project');
  await writeFile(join(root, 'outer', 'nested-project', 'pyproject.toml'), '[project]');
  await writeFile(join(root, 'outer', 'nested-project', 'requirements.txt'), 'sample');
  await writeFile(join(root, 'outer', 'nested-project', 'src', 'app.py'), 'source');
  await writeFile(join(root, 'unrelated.txt'), 'not in project');

  const result = await collectFiles(root);
  const projects = new Set(result.summary.detectedProjects.map(({ path }) => path));
  assert.ok(projects.has('outer'));
  assert.ok(projects.has('outer/nested-project'));
  assert.equal(result.files.find(({ path }) => path === 'outer/package.json').protected, true);
  assert.equal(result.files.find(({ path }) => path === 'outer/readme.md').projectRoot, 'outer');
  for (const file of result.files.filter(({ path }) => path.startsWith('outer/nested-project/'))) {
    assert.equal(file.protected, true, `${file.path} must remain grouped with its project`);
  }
  assert.equal(result.files.find(({ path }) => path === 'outer/nested-project/src/app.py').projectRoot, 'outer/nested-project');
  assert.equal(result.files.find(({ path }) => path === 'unrelated.txt').protected, false);
  assert.equal(result.summary.complete, true);
});

test('requirements, source, and Python test configuration jointly identify a project', async (context) => {
  const { root, cleanup } = await fixture();
  context.after(cleanup);
  await mkdir(join(root, 'python-project', 'src'), { recursive: true });
  await writeFile(join(root, 'python-project', 'requirements.txt'), 'sample');
  await writeFile(join(root, 'python-project', 'tox.ini'), '[tox]');
  await writeFile(join(root, 'python-project', 'src', 'app.py'), 'source');
  const result = await collectFiles(root);
  assert.ok(result.summary.detectedProjects.some(({ path }) => path === 'python-project'));
  assert.ok(result.files.filter(({ path }) => path.startsWith('python-project/')).every(({ protected: value }) => value));
});

test('scanner protects archives, installers, and node_modules while never returning file contents', async (context) => {
  const { root, cleanup } = await fixture();
  context.after(cleanup);
  await mkdir(join(root, 'node_modules', 'sample-package'), { recursive: true });
  await writeFile(join(root, 'node_modules', 'sample-package', 'index.js'), 'dependency source');
  await writeFile(join(root, 'backup.zip'), 'archive bytes');
  await writeFile(join(root, 'installer.msi'), 'installer bytes');
  await writeFile(join(root, 'photo.png'), 'private contents');
  const result = await collectFiles(root);
  assert.equal(result.summary.files, 4);
  assert.equal(result.files.find(({ path }) => path.includes('node_modules')).protected, true);
  assert.equal(result.files.find(({ path }) => path === 'backup.zip').protected, true);
  assert.equal(result.files.find(({ path }) => path === 'installer.msi').protected, true);
  assert.equal(result.files.find(({ path }) => path === 'photo.png').protected, false);
  assert.ok(!JSON.stringify(result).includes('private contents'));
});

test('scanner skips names that cannot be safely represented as Windows destinations', async (context) => {
  if (process.platform === 'win32') return context.skip('Windows does not allow creating this reserved fixture name.');
  const { root, cleanup } = await fixture();
  context.after(cleanup);
  await writeFile(join(root, 'CON.txt'), 'fixture');
  const result = await scanDirectory(root);
  assert.equal(result.summary.files, 0);
  assert.equal(result.summary.complete, false);
  assert.equal(result.summary.unsupportedEntries, 1);
  assert.match(result.summary.unsupportedSamples[0].reason, /Windows cannot safely create/i);
});

test('scanner excludes entries identified as uncertain reparse points', async (context) => {
  const { root, cleanup } = await fixture();
  context.after(cleanup);
  await writeFile(join(root, 'uncertain.bin'), 'fixture');
  await writeFile(join(root, 'regular.txt'), 'fixture');
  const result = await collectFiles(root, {
    inspectReparseBatch: async (paths) => paths.map((path) => basename(path) === 'uncertain.bin' ? 'reparse' : 'regular'),
  });
  assert.equal(result.summary.files, 1);
  assert.equal(result.summary.complete, false);
  assert.equal(result.files[0].path, 'regular.txt');
  assert.ok(result.summary.unsupportedSamples.some(({ path, kind }) => path === 'uncertain.bin' && kind === 'reparse'));
});

test('scanner streams precise source fingerprints, root identity, and every unsupported record', async (context) => {
  const { root, cleanup } = await fixture();
  context.after(cleanup);
  await mkdir(join(root, 'nested'));
  await writeFile(join(root, 'nested', 'photo.jpg'), 'photo fixture');
  await writeFile(join(root, 'uncertain.bin'), 'fixture');
  const files = [];
  const directories = [];
  const issues = [];
  const result = await scanDirectory(root, {
    onFile: (record) => files.push(record),
    onDirectory: (record) => directories.push(record),
    onUnsupported: (record) => issues.push(record),
    inspectReparseBatch: async (paths) => paths.map((path) => basename(path) === 'uncertain.bin' ? 'unknown' : 'regular'),
  });
  assert.match(result.rootIdentity.device, /^\d+$/);
  assert.match(result.rootIdentity.file, /^\d+$/);
  assert.match(result.rootIdentity.mtimeNs, /^\d+$/);
  const file = files.find(({ path }) => path === 'nested/photo.jpg');
  assert.equal(file.sizeBytes, String(Buffer.byteLength('photo fixture')));
  assert.match(file.mtimeNs, /^\d+$/);
  assert.match(file.ctimeNs, /^\d+$/);
  const directory = directories.find(({ path }) => path === 'nested');
  assert.match(directory.mtimeNs, /^\d+$/);
  assert.match(directory.ctimeNs, /^\d+$/);
  assert.deepEqual(issues, [{
    path: 'uncertain.bin',
    reason: 'Could not verify whether this Windows entry is a reparse point; not included in a future move plan.',
    kind: 'unsupported',
  }]);
  assert.equal(result.summary.complete, false);
});

test('scanner streams inventory, reports progress, and measures a synthetic 63,000-file directory', async (context) => {
  const { root, cleanup } = await fixture();
  context.after(cleanup);
  const targetCount = 63_000;
  let cursor = 0;
  const workers = Array.from({ length: 64 }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= targetCount) return;
      await writeFile(join(root, `item-${index}.dat`), '');
    }
  });
  await Promise.all(workers);

  global.gc?.();
  const readMemory = () => {
    const { heapUsed, rss } = process.memoryUsage();
    return { heapUsed, rss };
  };
  const baseline = readMemory();
  const peak = { ...baseline };
  let memorySamples = 1;
  const sampleMemory = () => {
    const sample = readMemory();
    peak.heapUsed = Math.max(peak.heapUsed, sample.heapUsed);
    peak.rss = Math.max(peak.rss, sample.rss);
    memorySamples += 1;
  };
  const sampler = setInterval(sampleMemory, 20);
  const progressEvents = [];
  let streamedFiles = 0;
  const startedAt = performance.now();
  let result;
  try {
    result = await scanDirectory(root, {
      onFile: () => { streamedFiles += 1; },
      onProgress: (progress) => { progressEvents.push(progress); },
    });
  } finally {
    clearInterval(sampler);
  }
  const durationMs = performance.now() - startedAt;
  sampleMemory();
  const finalBeforeGc = readMemory();
  global.gc?.();
  const finalAfterGc = readMemory();
  const mib = (bytes) => (bytes / 1024 / 1024).toFixed(1);
  const retainedHeapBytes = Math.max(0, finalAfterGc.heapUsed - baseline.heapUsed);
  context.diagnostic(
    `63,000 files: ${durationMs.toFixed(0)} ms scan; ${progressEvents.length} progress events; ${memorySamples} memory samples at 20 ms intervals. ` +
    `Node heapUsed baseline/peak/final: ${mib(baseline.heapUsed)}/${mib(peak.heapUsed)}/${mib(finalBeforeGc.heapUsed)} MiB ` +
    `(post-GC final ${mib(finalAfterGc.heapUsed)} MiB); RSS baseline/peak/final: ${mib(baseline.rss)}/${mib(peak.rss)}/${mib(finalBeforeGc.rss)} MiB.`
  );

  assert.equal(result.summary.files, targetCount);
  assert.equal(streamedFiles, targetCount);
  assert.equal(result.files, undefined, 'scanner must not retain or return the full inventory');
  assert.ok(result.summary.samples.length <= 50);
  assert.ok(result.summary.detectedProjects.length <= 50);
  assert.ok(progressEvents.some(({ phase }) => phase === 'inventory'));
  assert.ok(progressEvents.at(-1).final);
  assert.ok(memorySamples > 2, 'memory must be sampled periodically while scanning');
  if (global.gc) assert.ok(retainedHeapBytes < 64 * 1024 * 1024, 'retained JS heap should remain bounded after the streamed scan');
});

test('concurrent directory changes make the result explicitly partial', async (context) => {
  const { root, cleanup } = await fixture();
  context.after(cleanup);
  for (let index = 0; index < 600; index += 1) await writeFile(join(root, `item-${index}.dat`), 'x');
  let changed = false;
  const result = await scanDirectory(root, {
    onProgress: async ({ phase }) => {
      if (!changed && phase === 'project-detection') {
        changed = true;
        await writeFile(join(root, 'created-during-scan.txt'), 'late');
      }
    },
  });
  assert.equal(changed, true);
  assert.equal(result.summary.complete, false);
  assert.ok(result.summary.changedDirectories > 0);
  assert.ok(result.summary.unsupportedSamples.some(({ kind }) => kind === 'changed-directory'));
});

test('scanner cancellation stops traversal and reports AbortError', async (context) => {
  const { root, cleanup } = await fixture();
  context.after(cleanup);
  for (let index = 0; index < 600; index += 1) await writeFile(join(root, `item-${index}.dat`), 'x');
  const controller = new AbortController();
  await assert.rejects(scanDirectory(root, {
    signal: controller.signal,
    onProgress: ({ phase }) => {
      if (phase === 'project-detection') controller.abort();
    },
  }), { name: 'AbortError', message: 'Scan cancelled.' });
});

test('scanner reports permission-denied directories without requiring OS ACL changes', async (context) => {
  const { root, cleanup } = await fixture();
  context.after(cleanup);
  await mkdir(join(root, 'locked'));
  await writeFile(join(root, 'locked', 'secret.txt'), 'fixture');
  const openedPaths = [];
  const openDirectory = (path) => {
    openedPaths.push(path);
    if (basename(path).toLocaleLowerCase('en-US') === 'locked') {
      return Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }));
    }
    return opendir(path);
  };
  const result = await scanDirectory(root, { openDirectory });
  assert.ok(openedPaths.some((path) => basename(path).toLocaleLowerCase('en-US') === 'locked'));
  assert.equal(result.summary.complete, false);
  assert.ok(result.summary.inaccessibleEntries > 0);
  assert.ok(result.summary.unsupportedSamples.some(({ path, kind }) => path === 'locked' && kind === 'inaccessible'));
});

test('junctions or symbolic links outside the selected root are skipped', async (context) => {
  const { root, cleanup } = await fixture();
  context.after(cleanup);
  const selected = join(root, 'selected');
  const outside = join(root, 'outside');
  await mkdir(selected);
  await mkdir(outside);
  await writeFile(join(outside, 'should-not-appear.txt'), 'outside');
  try {
    await symlink(outside, join(selected, 'redirect'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) return context.skip('This environment does not allow creating a junction or symbolic link.');
    throw error;
  }
  const result = await collectFiles(selected);
  assert.equal(result.summary.files, 0);
  assert.equal(result.summary.complete, false);
  assert.equal(result.summary.reparsePointsSkipped, 1);
  await assert.rejects(resolveCanonicalWithinRoot(selected, 'redirect'), /outside/i);
});

test('Windows attribute inspector identifies a real junction reparse point', async (context) => {
  if (process.platform !== 'win32') return context.skip('Windows reparse attributes are platform-specific.');
  const { root, cleanup } = await fixture();
  context.after(cleanup);
  const target = join(root, 'junction-target');
  const linkPath = join(root, 'junction-link');
  await mkdir(target);
  try {
    await symlink(target, linkPath, 'junction');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) return context.skip('This environment does not allow creating junctions.');
    throw error;
  }
  const inspector = createWindowsReparseInspector();
  try {
    assert.deepEqual(await inspector.inspect([target, linkPath]), ['regular', 'reparse']);
  } finally {
    await inspector.close();
  }
});

test('actual NTFS alternate data stream syntax is rejected where supported', async (context) => {
  if (process.platform !== 'win32') return context.skip('Alternate data streams are Windows-specific.');
  const { root, cleanup } = await fixture();
  context.after(cleanup);
  const hostFile = join(root, 'stream-host.txt');
  await writeFile(hostFile, 'host fixture');
  const streamPath = `${hostFile}:organizer-audit`;
  try {
    await writeFile(streamPath, 'stream fixture');
  } catch (error) {
    if (['EINVAL', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) return context.skip('The temporary filesystem does not support NTFS alternate data streams.');
    throw error;
  }
  assert.throws(() => resolveWithinRoot(root, 'stream-host.txt:organizer-audit'), /invalid|relative path/i);
});
