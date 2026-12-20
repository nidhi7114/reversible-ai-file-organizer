import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer as createTcpServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));

async function unusedPort() {
  const server = createTcpServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  return port;
}

async function startServer(t) {
  const port = await unusedPort();
  const stateRoot = await mkdtemp(join(tmpdir(), 'file-organizer-api-state-'));
  const child = spawn(process.execPath, [resolve(projectRoot, 'server.mjs')], {
    cwd: projectRoot,
    env: { ...process.env, PORT: String(port), USERPROFILE: stateRoot, PLAN_DATABASE_PATH: join(stateRoot, 'plans.sqlite') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      const closed = once(child, 'exit');
      child.kill('SIGKILL');
      await Promise.race([closed, new Promise((resolveClose) => setTimeout(resolveClose, 3000))]);
    }
    await rm(stateRoot, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Test server exited before listening: ${output}`);
    try {
      const response = await fetch(baseUrl, { signal: AbortSignal.timeout(500) });
      if (response.ok) return baseUrl;
    } catch {}
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`Test server did not start: ${output}`);
}

test('scan API validates JSON objects, streams a fixture inventory, and keeps Organize disabled', async (context) => {
  const baseUrl = await startServer(context);
  const headers = { 'content-type': 'application/json' };

  const malformed = await fetch(`${baseUrl}/api/scan`, { method: 'POST', headers, body: '{' });
  assert.equal(malformed.status, 400);
  assert.match((await malformed.json()).error, /valid JSON/i);

  const nullBody = await fetch(`${baseUrl}/api/scan`, { method: 'POST', headers, body: 'null' });
  assert.equal(nullBody.status, 400);
  assert.match((await nullBody.json()).error, /JSON object/i);

  const wrongPathType = await fetch(`${baseUrl}/api/scan`, { method: 'POST', headers, body: JSON.stringify({ directory: 42 }) });
  assert.equal(wrongPathType.status, 400);
  assert.match((await wrongPathType.json()).error, /non-empty string/i);

  const fixtureRoot = await mkdtemp(join(tmpdir(), 'file-organizer-api-'));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await writeFile(join(fixtureRoot, 'safe-fixture.txt'), 'fixture contents remain unread');
  const missing = await fetch(`${baseUrl}/api/scan`, {
    method: 'POST', headers, body: JSON.stringify({ directory: join(fixtureRoot, 'missing') }),
  });
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).error, /not found/i);
  const scan = await fetch(`${baseUrl}/api/scan`, {
    method: 'POST', headers, body: JSON.stringify({ directory: fixtureRoot }),
  });
  assert.equal(scan.status, 200);
  assert.match(scan.headers.get('content-type'), /text\/event-stream/i);
  const events = (await scan.text()).split('\n\n').filter(Boolean).map((event) => JSON.parse(event.slice('data: '.length)));
  const inventory = events.find(({ type }) => type === 'scan');
  assert.equal(inventory.summary.files, 1);
  assert.equal(inventory.summary.complete, true);
  assert.ok(!scanTextHasContent(events, 'fixture contents remain unread'));
  assert.ok(events.some(({ type }) => type === 'progress'));

  const organize = await fetch(`${baseUrl}/api/organize`, {
    method: 'POST', headers, body: JSON.stringify({ directory: join(fixtureRoot, 'missing') }),
  });
  assert.equal(organize.status, 410);
  assert.match((await organize.json()).error, /temporarily disabled/i);
});

test('plan API stores a read-only preview, paginates records, and never changes fixture files', async (context) => {
  const baseUrl = await startServer(context);
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'file-organizer-plan-api-'));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const filePath = join(fixtureRoot, 'invoice.pdf');
  await writeFile(filePath, 'isolated plan fixture data');
  const beforeNames = await readdir(fixtureRoot);
  const beforeContents = await readFile(filePath);
  const response = await fetch(`${baseUrl}/api/plans`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ directory: fixtureRoot, scopeMode: 'tree', aiEnabled: false }),
    signal: AbortSignal.timeout(15_000),
  });
  const responseText = await response.text();
  assert.equal(response.status, 200, responseText);
  const events = responseText.split('\n\n').filter(Boolean).map((event) => JSON.parse(event.slice('data: '.length)));
  const result = events.find(({ type }) => type === 'plan');
  assert.ok(result);
  assert.equal(result.plan.status, 'preview_ready');
  assert.match(result.plan.digest, /^[a-f0-9]{64}$/);
  const entries = await fetch(`${baseUrl}/api/plans/${result.plan.plan_id}/entries?version=1&limit=1`);
  assert.equal(entries.status, 200);
  const page = await entries.json();
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0].destination_relative, 'Documents/invoice.pdf');
  const details = await fetch(`${baseUrl}/api/plans/${result.plan.plan_id}?version=1`);
  assert.equal((await details.json()).plan.status, 'preview_ready');
  const afterNames = await readdir(fixtureRoot);
  const afterContents = await readFile(filePath);
  assert.deepEqual(afterNames, beforeNames);
  assert.deepEqual(afterContents, beforeContents);
  assert.deepEqual(afterNames.sort(), ['invoice.pdf']);

  const edit = await fetch(`${baseUrl}/api/plans/${result.plan.plan_id}/entry`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, relativePath: 'invoice.pdf', categoryId: 'images', disposition: 'review' }),
  });
  assert.equal(edit.status, 200);
  const editedPlan = (await edit.json()).plan;
  assert.equal(editedPlan.version, 2);
  assert.equal(editedPlan.status, 'needs_review');
  const oldVersion = await fetch(`${baseUrl}/api/plans/${result.plan.plan_id}?version=1`);
  assert.equal((await oldVersion.json()).plan.status, 'superseded');
  const newEntries = await fetch(`${baseUrl}/api/plans/${result.plan.plan_id}/entries?version=2&limit=1`);
  assert.equal((await newEntries.json()).entries[0].category_id, 'images');
  assert.deepEqual(await readFile(filePath), beforeContents);

  const revalidate = await fetch(`${baseUrl}/api/plans/${result.plan.plan_id}/validate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: 2 }),
  });
  const revalidatedEvents = (await revalidate.text()).split('\n\n').filter(Boolean)
    .map((frame) => JSON.parse(frame.slice('data: '.length)));
  const revalidated = revalidatedEvents.find(({ type }) => type === 'plan');
  assert.equal(revalidated.plan.version, 3);
  assert.equal(revalidated.plan.status, 'needs_review');

  await writeFile(join(fixtureRoot, 'new-file.txt'), 'fixture changed after preview');
  const staleResponse = await fetch(`${baseUrl}/api/plans/${result.plan.plan_id}/validate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: 3 }),
  });
  const staleEvents = (await staleResponse.text()).split('\n\n').filter(Boolean)
    .map((frame) => JSON.parse(frame.slice('data: '.length)));
  assert.equal(staleEvents.find(({ type }) => type === 'plan')?.plan.status, 'stale');
});

test('concurrent plan creation atomically admits one request and rejects conflicting work', async (context) => {
  const baseUrl = await startServer(context);
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'file-organizer-plan-lock-'));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await createFiles(fixtureRoot, 1_000);
  const before = await readdir(fixtureRoot);
  const headers = { 'content-type': 'application/json' };
  const planBody = JSON.stringify({ directory: fixtureRoot, scopeMode: 'tree', aiEnabled: false });

  // Simultaneous requests against a cold plan store reproduce the check/await/set race.
  const simultaneous = await Promise.all([0, 1].map(() => fetch(`${baseUrl}/api/plans`, {
    method: 'POST', headers, body: planBody,
  })));
  assert.deepEqual(simultaneous.map(({ status }) => status).sort(), [200, 409]);
  const winner = simultaneous.find(({ status }) => status === 200);
  const loser = simultaneous.find(({ status }) => status === 409);
  assert.match((await loser.json()).error, /already in progress/i);

  const reader = winner.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let planId;
  while (!planId) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    buffer += decoder.decode(value, { stream: true });
    const decoded = decodeEvents(buffer);
    buffer = decoded.rest;
    planId = decoded.events.find(({ type }) => type === 'plan-started')?.planId;
  }

  // While planning is active, scan, recovery, validation and edit share the same lock.
  const competingRequests = await Promise.all([
    fetch(`${baseUrl}/api/scan`, { method: 'POST', headers, body: JSON.stringify({ directory: fixtureRoot }) }),
    fetch(`${baseUrl}/api/deorganize/preview`, { method: 'POST', headers, body: JSON.stringify({ directory: fixtureRoot }) }),
    fetch(`${baseUrl}/api/deorganize/apply`, {
      method: 'POST', headers, body: JSON.stringify({ directory: fixtureRoot, jobId: 'unused', confirmed: true }),
    }),
    fetch(`${baseUrl}/api/plans`, { method: 'POST', headers, body: planBody }),
    fetch(`${baseUrl}/api/plans/${planId}/validate`, { method: 'POST', headers, body: JSON.stringify({ version: 1 }) }),
    fetch(`${baseUrl}/api/plans/${planId}/entry`, {
      method: 'PATCH', headers,
      body: JSON.stringify({ version: 1, relativePath: 'item-0.dat', categoryId: 'documents', disposition: 'review' }),
    }),
  ]);
  assert.deepEqual(competingRequests.map(({ status }) => status), [409, 409, 409, 409, 409, 409]);
  for (const response of competingRequests) await response.arrayBuffer();

  while (true) {
    const { done } = await reader.read();
    if (done) break;
  }
  assert.deepEqual(await readdir(fixtureRoot), before);
});

test('plan API cancellation marks a stopped scan and leaves its fixture unchanged', async (context) => {
  const baseUrl = await startServer(context);
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'file-organizer-plan-cancel-'));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await createFiles(fixtureRoot, 1_000);
  const before = await readdir(fixtureRoot);
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/plans`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ directory: fixtureRoot, scopeMode: 'tree', aiEnabled: false }), signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let planId;
  while (!planId) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() || '';
    for (const frame of frames) {
      const line = frame.split('\n').find((part) => part.startsWith('data: '));
      if (line) {
        const event = JSON.parse(line.slice(6));
        if (event.type === 'plan-started') planId = event.planId;
      }
    }
  }
  controller.abort();
  await reader.cancel().catch(() => {});
  let plan;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const detail = await fetch(`${baseUrl}/api/plans/${planId}`);
    if (detail.ok) plan = (await detail.json()).plan;
    if (plan?.status === 'cancelled') break;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  assert.equal(plan?.status, 'cancelled');
  const afterCancellation = await fetch(`${baseUrl}/api/scan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ directory: fixtureRoot }),
  });
  assert.equal(afterCancellation.status, 200, 'shared operation lock should be released after plan cancellation and disconnect');
  await afterCancellation.arrayBuffer();
  assert.deepEqual(await readdir(fixtureRoot), before);
});

test('Deorganize recovery preview remains read-only and reports eligible files and conflicts', async (context) => {
  const baseUrl = await startServer(context);
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'file-organizer-recovery-api-'));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const unsorted = join(fixtureRoot, 'Unsorted');
  await mkdir(unsorted);
  await writeFile(join(fixtureRoot, 'collision.txt'), 'existing destination');
  await writeFile(join(unsorted, 'collision.txt'), 'conflict source');
  await writeFile(join(unsorted, 'eligible.txt'), 'eligible source');
  const beforeRoot = await readdir(fixtureRoot);
  const beforeUnsorted = await readdir(unsorted);
  const beforeContents = await readFile(join(unsorted, 'eligible.txt'));
  const response = await fetch(`${baseUrl}/api/deorganize/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ directory: fixtureRoot }),
  });
  assert.equal(response.status, 200);
  const events = (await response.text()).split('\n\n').filter(Boolean).map((frame) => JSON.parse(frame.slice('data: '.length)));
  const preview = events.find(({ type }) => type === 'preview');
  assert.equal(preview.phase, 'ready');
  assert.equal(preview.summary.eligibleFiles, 1);
  assert.equal(preview.summary.conflictFiles, 1);
  assert.deepEqual(await readdir(fixtureRoot), beforeRoot);
  assert.deepEqual(await readdir(unsorted), beforeUnsorted);
  assert.deepEqual(await readFile(join(unsorted, 'eligible.txt')), beforeContents);
});

function scanTextHasContent(events, value) {
  return JSON.stringify(events).includes(value);
}

async function createFiles(root, count) {
  let cursor = 0;
  await Promise.all(Array.from({ length: 64 }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= count) return;
      await writeFile(join(root, `item-${index}.dat`), '');
    }
  }));
}

function decodeEvents(buffer) {
  const events = [];
  let rest = buffer;
  let boundary;
  while ((boundary = rest.indexOf('\n\n')) >= 0) {
    const frame = rest.slice(0, boundary);
    rest = rest.slice(boundary + 2);
    const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
    if (dataLine) events.push(JSON.parse(dataLine.slice(6)));
  }
  return { events, rest };
}

test('63,000-file scan streams UI progress while a client event loop remains responsive', async (context) => {
  const baseUrl = await startServer(context);
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'file-organizer-ui-perf-'));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await createFiles(fixtureRoot, 63_000);

  const response = await fetch(`${baseUrl}/api/scan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ directory: fixtureRoot }),
  });
  assert.equal(response.status, 200);

  let uiStatus = 'Starting scan';
  let progressUpdates = 0;
  let inventoryUpdates = 0;
  let simulatedInteractions = 0;
  let longestClientLoopDelayMs = 0;
  const timerIntervalMs = 25;
  let nextTimerAt = performance.now() + timerIntervalMs;
  const timer = setInterval(() => {
    const now = performance.now();
    longestClientLoopDelayMs = Math.max(longestClientLoopDelayMs, now - nextTimerAt);
    nextTimerAt = now + timerIntervalMs;
    // Simulate a user-visible interaction being serviced by the client event loop.
    uiStatus = `Client interaction serviced at ${now.toFixed(1)} ms`;
    simulatedInteractions += 1;
  }, timerIntervalMs);

  let streamBuffer = '';
  let finalScan;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      streamBuffer += decoder.decode(value, { stream: true });
      const decoded = decodeEvents(streamBuffer);
      streamBuffer = decoded.rest;
      for (const event of decoded.events) {
        if (event.type === 'progress') {
          progressUpdates += 1;
          if (event.phase === 'project-detection') {
            uiStatus = `Checking project markers: ${event.entriesSeen} entries inspected.`;
          } else if (event.final) {
            uiStatus = `Scanned ${event.entriesSeen} entries.`;
          } else if (event.phase === 'inventory') {
            inventoryUpdates += 1;
            uiStatus = `Scanned ${event.entriesSeen} entries; found ${event.files} files.`;
          }
        }
        if (event.type === 'scan') finalScan = event;
        if (event.type === 'error') throw new Error(event.message);
      }
    }
  } finally {
    clearInterval(timer);
  }

  assert.equal(finalScan?.summary.files, 63_000);
  assert.equal(finalScan?.summary.complete, true);
  assert.ok(progressUpdates > 10, `expected streamed progress updates, got ${progressUpdates}`);
  assert.ok(inventoryUpdates > 10, `expected inventory updates, got ${inventoryUpdates}`);
  assert.match(uiStatus, /^Scanned 63000 entries|^Client interaction serviced/);
  assert.ok(simulatedInteractions > 0, 'client interaction timer should fire during the scan');
  context.diagnostic(
    `63,000-file API/UI-stream surrogate: ${progressUpdates} progress updates (${inventoryUpdates} inventory); ` +
    `longest 25 ms client event-loop timer delay ${longestClientLoopDelayMs.toFixed(1)} ms.`
  );

  const planStartedAt = performance.now();
  const planResponse = await fetch(`${baseUrl}/api/plans`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ directory: fixtureRoot, scopeMode: 'preserve', aiEnabled: false }),
  });
  assert.equal(planResponse.status, 200);
  const planEvents = [];
  let planBuffer = '';
  let planUiTicks = 0;
  let planLongestUiDelayMs = 0;
  const planTimerIntervalMs = 25;
  let planNextTimerAt = performance.now() + planTimerIntervalMs;
  const planTimer = setInterval(() => {
    const now = performance.now();
    planLongestUiDelayMs = Math.max(planLongestUiDelayMs, now - planNextTimerAt);
    planNextTimerAt = now + planTimerIntervalMs;
    planUiTicks += 1;
  }, planTimerIntervalMs);
  const planReader = planResponse.body.getReader();
  const planDecoder = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await planReader.read();
      if (done) break;
      planBuffer += planDecoder.decode(value, { stream: true });
      const decoded = decodeEvents(planBuffer);
      planBuffer = decoded.rest;
      planEvents.push(...decoded.events);
    }
  } finally { clearInterval(planTimer); }
  const finalPlan = planEvents.find(({ type }) => type === 'plan');
  const planProgress = planEvents.filter(({ type }) => type === 'progress');
  assert.equal(finalPlan?.plan.summary.files, 63_000);
  assert.equal(finalPlan?.plan.status, 'needs_review');
  assert.match(finalPlan?.plan.digest, /^[a-f0-9]{64}$/);
  assert.ok(planProgress.some(({ phase }) => phase === 'deterministic-classification'));
  assert.ok(planProgress.some(({ phase }) => phase === 'validation' || phase === 'inventory'));
  assert.ok(planEvents.some(({ type }) => type === 'plan-started'));
  assert.ok(planUiTicks > 0, 'client event loop should remain responsive while the plan streams progress');
  context.diagnostic(
    `63,000-file disk-backed plan: ${(performance.now() - planStartedAt).toFixed(0)} ms; ` +
    `${planProgress.length} streamed progress events, ${planUiTicks} client interaction ticks, ` +
    `longest 25 ms event-loop timer delay ${planLongestUiDelayMs.toFixed(1)} ms; no execution route invoked.`
  );
});

test('API client disconnect cancels an active scan and releases its scan lock', async (context) => {
  const baseUrl = await startServer(context);
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'file-organizer-api-cancel-'));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await createFiles(fixtureRoot, 1_000);
  const before = await readdir(fixtureRoot);
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/scan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ directory: fixtureRoot }),
    signal: controller.signal,
  });
  assert.equal(response.status, 200);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let streamBuffer = '';
  let cancellationPointReached = false;
  while (!cancellationPointReached) {
    const { value, done } = await reader.read();
    assert.equal(done, false, 'scan should still be active when project-detection progress arrives');
    streamBuffer += decoder.decode(value, { stream: true });
    const decoded = decodeEvents(streamBuffer);
    streamBuffer = decoded.rest;
    cancellationPointReached = decoded.events.some((event) => event.type === 'progress' && event.phase === 'project-detection');
  }

  controller.abort();
  await reader.cancel().catch(() => {});

  // A subsequent successful scan proves the shared operation lock was released after disconnect.
  let resumedResponse;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    resumedResponse = await fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directory: fixtureRoot }),
    });
    if (resumedResponse.status !== 409) break;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  assert.equal(resumedResponse?.status, 200, 'scan lock should be released after client disconnect');
  const resumedEvents = (await resumedResponse.text()).split('\n\n').filter(Boolean)
    .map((frame) => JSON.parse(frame.slice('data: '.length)));
  const finalScan = resumedEvents.find((event) => event.type === 'scan');
  assert.equal(finalScan?.summary.files, 1_000);
  assert.deepEqual(await readdir(fixtureRoot), before);
  assert.equal((await stat(join(fixtureRoot, 'item-0.dat'))).size, 0);
});
