import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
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
  const child = spawn(process.execPath, [resolve(projectRoot, 'server.mjs')], {
    cwd: projectRoot,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      const closed = once(child, 'exit');
      child.kill();
      await Promise.race([closed, new Promise((resolveClose) => setTimeout(resolveClose, 3000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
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

  // A subsequent successful scan proves the server completed its finally path and released scanRunning.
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
