const form = document.querySelector('#organize-form');
const button = document.querySelector('#organize-button');
const directoryInput = document.querySelector('#directory');
const modelInput = document.querySelector('#model');
const ollamaState = document.querySelector('#ollama-state');
const panel = document.querySelector('#activity-panel');
const title = document.querySelector('#activity-title');
const runState = document.querySelector('#run-state');
const statusMessage = document.querySelector('#status-message');
const toolList = document.querySelector('#tool-list');
const resultBox = document.querySelector('#agent-result');
const scanButton = document.querySelector('#scan-button');
const scanPanel = document.querySelector('#scan-panel');
const scanTitle = document.querySelector('#scan-title');
const scanState = document.querySelector('#scan-state');
const scanStatus = document.querySelector('#scan-status');
const scanSummary = document.querySelector('#scan-summary');
const scanProjects = document.querySelector('#scan-projects');
const scanSamples = document.querySelector('#scan-samples');
const scanSkipped = document.querySelector('#scan-skipped');
const planButton = document.querySelector('#plan-button');
const planScope = document.querySelector('#plan-scope');
const planAiEnabled = document.querySelector('#plan-ai-enabled');
const planPanel = document.querySelector('#plan-panel');
const planTitle = document.querySelector('#plan-title');
const planState = document.querySelector('#plan-state');
const planStatus = document.querySelector('#plan-status');
const planSummary = document.querySelector('#plan-summary');
const planEntries = document.querySelector('#plan-entries');
const planIssues = document.querySelector('#plan-issues');
const planCancel = document.querySelector('#plan-cancel');
const planRefresh = document.querySelector('#plan-refresh');
const planResume = document.querySelector('#plan-resume');
const planNextPage = document.querySelector('#plan-next-page');
const planHistory = document.querySelector('#plan-history');
const planHistoryRefresh = document.querySelector('#plan-history-refresh');
const items = new Map();
const undoForm = document.querySelector('#undo-form');
const undoDirectoryInput = document.querySelector('#undo-directory');
const undoPreviewButton = document.querySelector('#undo-preview-button');
const undoPanel = document.querySelector('#undo-panel');
const undoTitle = document.querySelector('#undo-title');
const undoState = document.querySelector('#undo-state');
const undoStatus = document.querySelector('#undo-status');
const undoSummaryBox = document.querySelector('#undo-summary');
const undoConflicts = document.querySelector('#undo-conflicts');
const undoApplyButton = document.querySelector('#undo-apply-button');
let undoJobId = null;
let undoJobPhase = null;
let undoSummary = null;
let activePlan = null;
let activePlanId = null;
let planCursor = null;
let planPageLoading = false;

const planCategories = [
  ['documents', 'Documents'], ['images', 'Images'], ['videos', 'Videos'], ['audio', 'Audio'],
  ['spreadsheets', 'Spreadsheets'], ['presentations', 'Presentations'], ['code-projects', 'Code & Projects'],
  ['archives', 'Archives'], ['installers', 'Installers'], ['other', 'Other'],
];

function setOllamaState(available, modelInstalled) {
  ollamaState.classList.toggle('ready', available && modelInstalled);
  ollamaState.replaceChildren();
  const dot = document.createElement('span');
  dot.className = 'state-dot';
  const label = document.createElement('span');
  label.textContent = !available ? 'Ollama not running' : modelInstalled ? 'Local model ready' : 'Download model first';
  ollamaState.append(dot, label);
}

fetch('/api/status').then((response) => response.json()).then((data) => {
  setOllamaState(data.available, data.modelInstalled);
  if (data.modelId) modelInput.value = data.modelId;
}).catch(() => setOllamaState(false, false));

function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let amount = bytes / 1024;
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index += 1;
  }
  return `${amount.toFixed(1)} ${units[index]}`;
}

function renderScan(summary) {
  scanSummary.replaceChildren();
  const values = [
    ['Files', summary.files], ['Folders', summary.directories], ['Total size', formatBytes(summary.bytes)],
    ['Detected projects', summary.detectedProjectCount], ['Protected files', summary.protectedFiles], ['Protected folders', summary.protectedDirectories],
    ['Skipped links / reparse points', summary.reparsePointsSkipped], ['Inaccessible entries', summary.inaccessibleEntries],
    ['Unsupported or skipped entries', summary.unsupportedEntries], ['Changed entries', summary.changedEntries],
    ['Changed folders', summary.changedDirectories],
  ];
  for (const [label, value] of values) {
    const card = document.createElement('div');
    card.className = 'undo-stat';
    const heading = document.createElement('span');
    heading.textContent = label;
    const number = document.createElement('strong');
    number.textContent = String(value ?? 0);
    card.append(heading, number);
    scanSummary.append(card);
  }

  scanProjects.replaceChildren();
  const projects = summary.detectedProjects || [];
  if (projects.length) {
    scanProjects.hidden = false;
    const heading = document.createElement('h3');
    heading.textContent = `Detected project roots (showing ${projects.length} of ${summary.detectedProjectCount})`;
    const list = document.createElement('ul');
    for (const project of projects) {
      const item = document.createElement('li');
      item.textContent = project.path;
      list.append(item);
    }
    scanProjects.append(heading, list);
  } else scanProjects.hidden = true;

  scanSamples.replaceChildren();
  const samples = summary.samples || [];
  if (samples.length) {
    scanSamples.hidden = false;
    const heading = document.createElement('h3');
    heading.textContent = 'Metadata sample';
    const list = document.createElement('ul');
    for (const sample of samples.slice(0, 20)) {
      const item = document.createElement('li');
      const protection = sample.protected ? ` — protected: ${sample.protectionReason}` : '';
      item.textContent = `${sample.path} — ${sample.extension || 'no extension'} · ${formatBytes(sample.size)}${protection}`;
      list.append(item);
    }
    scanSamples.append(heading, list);
  } else scanSamples.hidden = true;

  scanSkipped.replaceChildren();
  const skipped = summary.unsupportedSamples || [];
  if (skipped.length) {
    scanSkipped.hidden = false;
    const heading = document.createElement('h3');
    heading.textContent = 'Skipped items (representative sample)';
    const list = document.createElement('ul');
    for (const entry of skipped.slice(0, 20)) {
      const item = document.createElement('li');
      item.textContent = `${entry.path}: ${entry.reason}`;
      list.append(item);
    }
    scanSkipped.append(heading, list);
  } else scanSkipped.hidden = true;
}

scanButton.addEventListener('click', async () => {
  scanPanel.hidden = false;
  scanTitle.textContent = 'Scanning selected folder';
  scanStatus.textContent = 'Reading directory names and file metadata only. File contents are not opened.';
  scanState.textContent = 'Scanning';
  scanState.className = 'run-state';
  scanSummary.replaceChildren();
  scanProjects.hidden = true;
  scanSamples.hidden = true;
  scanSkipped.hidden = true;
  scanButton.disabled = true;
  try {
    let scanReceived = false;
    await consumeUndoEvents(await fetch('/api/scan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directory: directoryInput.value }),
    }), (message) => {
      if (message.type === 'progress') {
        if (message.phase === 'project-detection') scanStatus.textContent = `Checking project markers: ${message.entriesSeen ?? 0} entries inspected.`;
        else scanStatus.textContent = message.final
          ? `Scanned ${message.entriesSeen} entries.`
          : `Scanned ${message.entriesSeen ?? 0} entries; found ${message.files ?? 0} files and ${message.directories ?? 0} folders.`;
      }
      if (message.type === 'scan') {
        scanReceived = true;
        const { summary } = message;
        scanTitle.textContent = summary.complete ? 'Read-only scan complete' : 'Scan completed with skipped items';
        scanStatus.textContent = summary.complete
          ? `Scanned ${message.root}. No file contents were read and no changes were made.`
          : `Partial inventory of ${message.root}: ${summary.unsupportedEntries} item(s) were skipped or changed during scanning. Review the skipped-item sample; incomplete scans must not be used to prepare moves.`;
        scanState.textContent = summary.complete ? 'Complete' : 'Partial';
        scanState.className = `run-state ${summary.complete ? 'complete' : 'partial'}`;
        renderScan(message.summary);
      }
      if (message.type === 'error') throw new Error(message.message);
    });
    if (!scanReceived) throw new Error('Scan stream ended before a result was returned.');
  } catch (error) {
    scanTitle.textContent = 'Scan could not be completed';
    scanStatus.textContent = `${error.message} No files were changed.`;
    scanState.textContent = 'Failed';
    scanState.className = 'run-state failed';
  } finally {
    scanButton.disabled = false;
  }
});

function setUndoState(label, state = '') {
  undoState.textContent = label;
  undoState.className = `run-state ${state}`;
}

function renderUndoSummary(summary) {
  undoSummaryBox.replaceChildren();
  const values = [
    ['Files in Unsorted', summary.sourceFiles],
    ['Eligible to move', summary.eligibleFiles],
    ['Eligible size', formatBytes(summary.eligibleBytes)],
    ['Name conflicts', summary.conflictFiles],
    ['Existing root files', summary.rootFilesBefore],
    ['Unsupported entries', summary.unsupportedEntries],
  ];
  for (const [label, value] of values) {
    const card = document.createElement('div');
    card.className = 'undo-stat';
    const heading = document.createElement('span');
    heading.textContent = label;
    const number = document.createElement('strong');
    number.textContent = String(value ?? 0);
    card.append(heading, number);
    undoSummaryBox.append(card);
  }

  undoConflicts.replaceChildren();
  const samples = [...(summary.conflictSamples || []), ...(summary.unsupportedSamples || [])].slice(0, 100);
  if (samples.length) {
    undoConflicts.hidden = false;
    const heading = document.createElement('h3');
    heading.textContent = 'Items that will stay in place';
    const list = document.createElement('ul');
    for (const item of samples) {
      const row = document.createElement('li');
      row.textContent = `${item.name}: ${item.reason}`;
      list.append(row);
    }
    undoConflicts.append(heading, list);
  } else {
    undoConflicts.hidden = true;
  }
}

function showUndoJob(data) {
  undoPanel.hidden = false;
  undoJobId = data.jobId;
  undoJobPhase = data.phase;
  undoSummary = data.summary;
  if (undoSummary) renderUndoSummary(undoSummary);
  const verification = data.verification;
  if (verification) {
    undoTitle.textContent = verification.verificationPassed ? 'Recovery verified' : 'Recovery needs review';
    undoStatus.textContent = `${verification.verifiedFiles} files verified (${formatBytes(verification.verifiedBytes)}). ${verification.conflicts} conflicts remain in Unsorted; Unsorted was not deleted.`;
    setUndoState(verification.phase === 'complete' ? 'Complete' : 'Review', verification.verificationPassed ? 'complete' : 'failed');
  } else if (['ready', 'applying', 'partial'].includes(data.phase)) {
    undoTitle.textContent = data.phase === 'ready' ? 'Review before moving' : 'Recovery can resume';
    const remaining = data.remainingFiles ?? data.summary?.eligibleFiles ?? 0;
    undoStatus.textContent = data.phase === 'ready'
      ? `${data.summary?.eligibleFiles ?? 0} files (${formatBytes(data.summary?.eligibleBytes)}) can move. ${data.summary?.conflictFiles ?? 0} filename conflicts will remain in Unsorted.`
      : `${remaining} files remain eligible to move. Review the saved plan before resuming.`;
    setUndoState(data.phase === 'ready' ? 'Preview ready' : 'Resume available');
  }
  const complete = ['complete', 'completed_with_conflicts'].includes(data.phase);
  const remainingFiles = data.remainingFiles ?? undoSummary?.eligibleFiles ?? 0;
  const remainingBytes = data.remainingBytes ?? undoSummary?.eligibleBytes ?? 0;
  undoApplyButton.disabled = complete || !undoSummary || remainingFiles === 0;
  undoApplyButton.dataset.remainingFiles = String(remainingFiles);
  undoApplyButton.dataset.remainingBytes = String(remainingBytes);
  undoApplyButton.querySelector('span').textContent = ['applying', 'partial'].includes(data.phase) ? 'Resume recovery' : 'Move eligible files';
  if (undoJobId) {
    try { localStorage.setItem('fileOrganizerUndoJob', undoJobId); } catch {}
  }
}

async function restoreSavedUndoJob() {
  let savedId;
  try { savedId = localStorage.getItem('fileOrganizerUndoJob'); } catch { return; }
  if (!savedId) return;
  try {
    const response = await fetch(`/api/deorganize/job?jobId=${encodeURIComponent(savedId)}`);
    if (response.ok) showUndoJob(await response.json());
  } catch {
    // A saved recovery remains available even when the local app is offline.
  }
}

async function consumeUndoEvents(response, onEvent) {
  if (!response.ok) {
    let detail = '';
    try {
      const payload = await response.json();
      detail = payload.error || '';
    } catch {
      detail = (await response.text()).trim();
    }
    if (response.status === 404 && (!detail || detail === 'Not found.')) {
      throw new Error('The running server does not recognize the recovery preview endpoint. Stop it, restart this project with npm start, and refresh the page. No files were changed.');
    }
    throw new Error(detail || `Recovery request failed (HTTP ${response.status}).`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() || '';
    for (const block of blocks) {
      const line = block.split('\n').find((part) => part.startsWith('data: '));
      if (line) onEvent(JSON.parse(line.slice(6)));
    }
  }
}

undoForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (undoJobId && ['applying', 'partial'].includes(undoJobPhase) &&
      !window.confirm('Create a fresh preview from the current folder state? The existing recovery log will be kept, and this preview will not move files.')) return;
  undoPanel.hidden = false;
  undoTitle.textContent = 'Building a read-only preview';
  undoStatus.textContent = 'Scanning names and file sizes. Nothing in Downloads will be moved.';
  setUndoState('Scanning');
  undoPreviewButton.disabled = true;
  undoApplyButton.disabled = true;
  undoSummaryBox.replaceChildren();
  undoConflicts.hidden = true;
  undoJobId = null;
  undoSummary = null;
  try {
    let previewReceived = false;
    await consumeUndoEvents(await fetch('/api/deorganize/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directory: undoDirectoryInput.value }),
    }), (message) => {
      if (message.type === 'progress') undoStatus.textContent = message.message || `Scanned ${message.filesScanned ?? message.seen ?? 0} entries; ${message.eligibleFiles ?? 0} eligible so far.`;
      if (message.type === 'preview') {
        previewReceived = true;
        showUndoJob(message);
      }
      if (message.type === 'error') throw new Error(message.message);
    });
    if (!previewReceived) throw new Error('Preview stream ended before a recovery plan was returned.');
  } catch (error) {
    undoTitle.textContent = 'Preview could not be created';
    undoStatus.textContent = error.message;
    setUndoState('No changes made', 'failed');
  } finally {
    undoPreviewButton.disabled = false;
  }
});

undoApplyButton.addEventListener('click', async () => {
  if (!undoJobId || !undoSummary) return;
  const canResume = ['applying', 'partial'].includes(undoJobPhase);
  const moveCount = Number(undoApplyButton.dataset.remainingFiles || undoSummary.eligibleFiles || 0);
  const moveBytes = Number(undoApplyButton.dataset.remainingBytes || undoSummary.eligibleBytes || 0);
  const action = canResume ? 'Resume the saved recovery' : 'Move the eligible files';
  if (!window.confirm(`${action} for ${moveCount} file(s) (${formatBytes(moveBytes)}) from Unsorted to the Downloads root? Existing-name conflicts will stay in Unsorted. No files will be overwritten and no directories will be deleted.`)) return;
  undoApplyButton.disabled = true;
  undoPreviewButton.disabled = true;
  undoTitle.textContent = 'Moving files in batches';
  undoStatus.textContent = 'Recovery is running. The Unsorted folder will be kept.';
  setUndoState('Working');
  try {
    let recoveryCompleted = false;
    await consumeUndoEvents(await fetch('/api/deorganize/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: undoJobId, directory: undoDirectoryInput.value, confirmed: true }),
    }), (message) => {
      if (message.type === 'progress') {
        undoStatus.textContent = message.phase === 'verify'
          ? `Verifying ${message.processed ?? 0} of ${message.total ?? 0} moved files…`
          : `Processed ${message.processed ?? message.filesScanned ?? 0} of ${message.total ?? message.eligibleFiles ?? 0} file(s); ${message.movedThisRun ?? 0} moved this run.`;
      }
      if (message.type === 'complete') {
        recoveryCompleted = true;
        undoJobPhase = message.summary.phase;
        showUndoJob({ jobId: undoJobId, phase: message.summary.phase, summary: undoSummary, verification: message.summary });
      }
      if (message.type === 'error') throw new Error(message.message);
    });
    if (!recoveryCompleted) throw new Error('Recovery stream ended before verification completed.');
  } catch (error) {
    undoTitle.textContent = 'Recovery paused';
    undoStatus.textContent = `${error.message} The saved manifest can be used to resume after reviewing the folder.`;
    undoJobPhase = 'partial';
    setUndoState('Resume available', 'failed');
  } finally {
    undoPreviewButton.disabled = false;
    if (undoJobPhase !== 'complete' && undoJobPhase !== 'completed_with_conflicts') undoApplyButton.disabled = false;
  }
});

void restoreSavedUndoJob();

function toolLabel(name) {
  return ({
    'files.list_directory': 'List directory',
    'files.read_file': 'Read file',
    'files.create_subdirectory': 'Create subdirectory',
    'files.remove_empty_subdirectory': 'Remove empty subdirectory',
    'files.move_file': 'Move file',
  })[name] || name;
}

function argumentsLabel(args = {}) {
  const fields = Object.entries(args).filter(([, value]) => typeof value === 'string');
  if (!fields.length) return 'No arguments';
  return fields.map(([key, value]) => `${key}: ${value}`).join(' · ');
}

function renderTool(event) {
  const identity = event.callId || `${event.source}-${event.name}-${argumentsLabel(event.arguments)}`;
  let row = items.get(identity);
  if (!row) {
    row = document.createElement('article');
    row.className = 'tool-row';
    const icon = document.createElement('span');
    icon.className = 'tool-icon';
    icon.textContent = '↗';
    const copy = document.createElement('div');
    copy.className = 'tool-copy';
    const heading = document.createElement('div');
    heading.className = 'tool-title';
    const label = document.createElement('span');
    label.className = 'tool-name';
    const source = document.createElement('span');
    source.className = 'tool-source';
    const detail = document.createElement('div');
    detail.className = 'tool-arguments';
    const status = document.createElement('span');
    status.className = 'tool-status';
    heading.append(label, source);
    copy.append(heading, detail);
    row.append(icon, copy, status);
    toolList.prepend(row);
    items.set(identity, row);
  }
  row.querySelector('.tool-name').textContent = toolLabel(event.name);
  row.querySelector('.tool-source').textContent = event.source === 'preparation' ? 'PREP' : 'AGENT';
  row.querySelector('.tool-arguments').textContent = argumentsLabel(event.arguments);
  const status = row.querySelector('.tool-status');
  status.textContent = event.status === 'completed' ? 'Done' : event.status === 'failed' ? 'Failed' : 'Running';
  status.className = `tool-status ${event.status}`;
  if (event.error) row.querySelector('.tool-arguments').textContent += ` · ${event.error}`;
}

function showError(message) {
  panel.hidden = false;
  title.textContent = 'Could not organize this folder';
  statusMessage.textContent = message;
  runState.className = 'run-state failed';
  runState.textContent = 'Needs attention';
  button.disabled = false;
}

let currentPlan = null;
let currentPlanCursor = null;
let currentPlanId = null;
let currentPlanWorking = false;

function planStateLabel(label, state = '') {
  planState.textContent = label;
  planState.className = `run-state ${state}`;
}

function renderCurrentPlan(plan) {
  currentPlan = plan;
  currentPlanId = plan.plan_id;
  planPanel.hidden = false;
  planTitle.textContent = `Plan v${plan.version}`;
  const summary = plan.summary || {};
  const counts = plan.counts || {};
  planSummary.replaceChildren();
  for (const [label, value] of [
    ['Files', summary.files], ['Folders', summary.directories], ['Total size', formatBytes(summary.bytes)],
    ['Proposed moves', counts.proposed_moves], ['Needs review', counts.review], ['Protected', counts.protected],
    ['Unsupported / skipped', summary.unsupportedEntries], ['Conflicts', plan.unresolved_conflicts],
  ]) {
    const card = document.createElement('div');
    card.className = 'undo-stat';
    const name = document.createElement('span'); name.textContent = label;
    const count = document.createElement('strong'); count.textContent = String(value ?? 0);
    card.append(name, count); planSummary.append(card);
  }
  if (plan.digest) {
    const digest = document.createElement('p'); digest.className = 'plan-digest';
    digest.textContent = `Version ${plan.version} · SHA-256 ${plan.digest}`; planSummary.append(digest);
  }
  const labels = { preview_ready: ['Preview ready', 'complete'], needs_review: ['Review needed', 'partial'], stale: ['Stale', 'failed'], partial: ['Partial scan', 'partial'], interrupted: ['Interrupted', 'partial'], cancelled: ['Cancelled', 'partial'], failed: ['Failed', 'failed'] };
  const [label, state] = labels[plan.status] || [plan.status, ''];
  planStateLabel(label, state);
  planStatus.textContent = plan.status === 'preview_ready'
    ? 'Read-only plan. Revalidate before relying on it. No files or folders have been changed.'
    : plan.status === 'needs_review'
      ? 'Some entries require review or have conflicts. Nothing has been changed.'
      : !plan.scan_complete
        ? 'Inventory is incomplete and cannot be used as a ready plan.'
        : plan.error_text || 'Plan needs attention.';
  planRefresh.hidden = !['preview_ready', 'needs_review', 'stale'].includes(plan.status);
  planResume.hidden = !['partial', 'failed', 'cancelled', 'interrupted'].includes(plan.status);
  planCancel.hidden = !currentPlanWorking;
  currentPlanCursor = null;
  planEntries.replaceChildren();
  planNextPage.hidden = true;
  void loadPlanEntries(true);
  void loadPlanIssues();
}

async function loadPlanEntries(reset = false) {
  if (!currentPlan) return;
  try {
    const params = new URLSearchParams({ version: String(currentPlan.version), limit: '100' });
    if (!reset && currentPlanCursor) params.set('afterPath', currentPlanCursor);
    const response = await fetch(`/api/plans/${encodeURIComponent(currentPlan.plan_id)}/entries?${params}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load plan entries.');
    if (reset) planEntries.replaceChildren();
    for (const entry of data.entries) {
      const row = document.createElement('div'); row.className = 'plan-entry-row';
      const path = document.createElement('strong'); path.textContent = entry.relative_path;
      const target = document.createElement('span'); target.textContent = entry.destination_relative ? `→ ${entry.destination_relative}` : `${entry.category_id || 'Unclassified'} · ${entry.disposition}`;
      const meta = document.createElement('small'); meta.textContent = `${entry.confidence} confidence${entry.protected ? ' · protected' : ''}${entry.review_reason ? ` · ${entry.review_reason}` : ''}`;
      row.append(path, target, meta); planEntries.append(row);
    }
    currentPlanCursor = data.nextCursor;
    planNextPage.hidden = !currentPlanCursor;
  } catch (error) { planStatus.textContent = error.message; }
}

async function loadPlanIssues() {
  if (!currentPlan) return;
  const response = await fetch(`/api/plans/${encodeURIComponent(currentPlan.plan_id)}/issues?version=${currentPlan.version}`);
  if (!response.ok) return;
  const { issues } = await response.json();
  planIssues.replaceChildren();
  if (!issues.length) { planIssues.hidden = true; return; }
  planIssues.hidden = false;
  const heading = document.createElement('h3'); heading.textContent = 'Skipped or inaccessible items';
  const list = document.createElement('ul');
  for (const issue of issues.slice(0, 50)) { const item = document.createElement('li'); item.textContent = `${issue.path}: ${issue.reason}`; list.append(item); }
  planIssues.append(heading, list);
}

async function refreshPlanHistory() {
  planHistory.replaceChildren();
  try {
    const response = await fetch('/api/plans?limit=50');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load history.');
    if (!data.plans.length) { planHistory.textContent = 'No plans yet.'; return; }
    for (const plan of data.plans) {
      const row = document.createElement('button'); row.type = 'button'; row.className = 'plan-history-item';
      row.textContent = `v${plan.active_version} · ${plan.status} · ${plan.scope_mode} · ${new Date(plan.updated_at).toLocaleString()}`;
      row.addEventListener('click', async () => {
        const detail = await fetch(`/api/plans/${encodeURIComponent(plan.plan_id)}`);
        if (detail.ok) renderCurrentPlan((await detail.json()).plan);
      });
      planHistory.append(row);
    }
  } catch (error) { planHistory.textContent = error.message; }
}

async function readPlanStream(response) {
  await consumeUndoEvents(response, (message) => {
    if (message.type === 'plan-started') { currentPlanId = message.planId; planCancel.hidden = false; }
    else if (message.type === 'progress') {
      planStatus.textContent = message.message || (message.phase === 'inventory'
        ? `Scanning ${message.files ?? 0} files and ${message.directories ?? 0} folders.`
        : message.phase === 'deterministic-classification'
          ? `Applying deterministic categories: ${message.processed ?? 0} of ${message.total ?? 0} files.`
        : message.phase === 'classification'
          ? `Classifying filenames: ${message.processed ?? 0} processed.`
          : `Preparing read-only plan (${message.phase || 'working'}).`);
    } else if (message.type === 'plan') {
      renderCurrentPlan(message.plan); void refreshPlanHistory();
    } else if (message.type === 'error') throw new Error(message.message);
  });
}

planButton.addEventListener('click', async () => {
  planPanel.hidden = false; planTitle.textContent = 'Preparing a read-only plan';
  planStatus.textContent = 'Scanning file names and metadata. No files or folders will be changed.';
  planStateLabel('Working'); planEntries.replaceChildren(); planSummary.replaceChildren();
  currentPlanWorking = true; planButton.disabled = true; planCancel.hidden = false;
  try {
    await readPlanStream(await fetch('/api/plans', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directory: directoryInput.value, scopeMode: planScope.value, aiEnabled: planAiEnabled.checked, modelName: modelInput.value.trim() }),
    }));
  } catch (error) { planTitle.textContent = 'Plan failed'; planStatus.textContent = `${error.message} No files were changed.`; planStateLabel('Failed', 'failed'); }
  finally { currentPlanWorking = false; currentPlanId = null; planCancel.hidden = true; planButton.disabled = false; void refreshPlanHistory(); }
});

planCancel.addEventListener('click', async () => {
  if (!currentPlanId) return;
  planCancel.disabled = true;
  try { await fetch(`/api/plans/${encodeURIComponent(currentPlanId)}/cancel`, { method: 'POST' }); planStatus.textContent = 'Cancellation requested. No files were changed.'; }
  catch (error) { planStatus.textContent = error.message; }
  finally { planCancel.disabled = false; }
});

planNextPage.addEventListener('click', () => { void loadPlanEntries(false); });
planHistoryRefresh.addEventListener('click', () => { void refreshPlanHistory(); });
planRefresh.addEventListener('click', async () => {
  if (!currentPlan) return;
  planRefresh.disabled = true; planStatus.textContent = 'Revalidating source files and proposed destinations; no files will change.';
  currentPlanWorking = true; currentPlanId = currentPlan.plan_id; planCancel.hidden = false;
  try {
    await readPlanStream(await fetch(`/api/plans/${encodeURIComponent(currentPlan.plan_id)}/validate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: currentPlan.version }),
    }));
    void refreshPlanHistory();
  } catch (error) { planStatus.textContent = error.message; }
  finally { currentPlanWorking = false; currentPlanId = null; planCancel.hidden = true; planRefresh.disabled = false; }
});

planResume.addEventListener('click', async () => {
  if (!currentPlan) return;
  currentPlanWorking = true; planResume.disabled = true;
  try {
    await readPlanStream(await fetch(`/api/plans/${encodeURIComponent(currentPlan.plan_id)}/resume`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: currentPlan.version }),
    }));
  } catch (error) { planStatus.textContent = error.message; }
  finally { currentPlanWorking = false; currentPlanId = null; planCancel.hidden = true; planResume.disabled = false; }
});

void refreshPlanHistory();

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  // Phase 0: a disabled button is a UI affordance; this guard also blocks implicit/programmatic submits.
  return;

  if (!window.confirm(`Organize files in “${directoryInput.value.trim()}”? Files will be moved into subfolders. File names and text contents the agent reads will be sent to your local Ollama model.`)) return;
  panel.hidden = false;
  title.textContent = 'Getting things in order';
  statusMessage.textContent = 'Connecting to the local organizer…';
  runState.className = 'run-state';
  runState.replaceChildren();
  const spinner = document.createElement('span');
  spinner.className = 'spinner';
  runState.append(spinner, document.createTextNode(' Working'));
  toolList.replaceChildren();
  items.clear();
  resultBox.hidden = true;
  resultBox.textContent = '';
  button.disabled = true;

  try {
    const response = await fetch('/api/organize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directory: directoryInput.value, modelId: modelInput.value }),
    });
    if (!response.ok) {
      const data = await response.json();
      throw new Error(data.error || 'The organizer could not start.');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split('\n\n');
      buffer = chunks.pop() || '';
      for (const chunk of chunks) {
        const line = chunk.split('\n').find((part) => part.startsWith('data: '));
        if (!line) continue;
        const message = JSON.parse(line.slice(6));
        if (message.type === 'status') statusMessage.textContent = message.message;
        if (message.type === 'tool') renderTool(message);
        if (message.type === 'text') {
          resultBox.hidden = false;
          resultBox.textContent = message.text;
        }
        if (message.type === 'error') showError(message.message);
        if (message.type === 'done') {
          title.textContent = 'All sorted';
          statusMessage.textContent = message.message;
          runState.className = 'run-state complete';
          runState.textContent = 'Complete';
        }
      }
    }
    if (!runState.classList.contains('complete') && !runState.classList.contains('failed')) {
      showError('The connection ended before the organizer confirmed completion. Check the folder before trying again.');
    }
  } catch (error) {
    showError(error.message);
  } finally {
    button.disabled = false;
  }
});
