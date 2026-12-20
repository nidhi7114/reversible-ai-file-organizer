import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const inspectorScript = String.raw`
$ErrorActionPreference = 'Stop'
while (($line = [Console]::In.ReadLine()) -ne $null) {
  try {
    $json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
    $request = ConvertFrom-Json -InputObject $json
    $results = [System.Collections.Generic.List[string]]::new()
    foreach ($path in $request.paths) {
      try {
        $attributes = [IO.File]::GetAttributes([string]$path)
        if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { $results.Add('R') }
        else { $results.Add('N') }
      } catch { $results.Add('E') }
    }
    [Console]::Out.WriteLine([string]::Join('', $results.ToArray()))
  } catch { [Console]::Out.WriteLine('!') }
  [Console]::Out.Flush()
}
`;

export function createWindowsReparseInspector({ timeoutMs = 10_000 } = {}) {
  const windowsRoot = process.env.SystemRoot || 'C:\\Windows';
  const executable = join(windowsRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', inspectorScript], {
    cwd: tmpdir(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout });
  const lineIterator = lines[Symbol.asyncIterator]();
  let diagnostic = '';
  let childError = null;
  child.stderr.setEncoding('utf8').on('data', (chunk) => { diagnostic = `${diagnostic}${chunk}`.slice(-2048); });
  child.once('error', (error) => { childError = error; });

  async function inspect(paths) {
    if (childError) throw new Error(`Windows reparse-point inspection is unavailable: ${childError.message}`);
    const request = Buffer.from(JSON.stringify({ paths }), 'utf8').toString('base64');
    const nextLine = lineIterator.next();
    if (!child.stdin.write(`${request}\n`, 'ascii')) await once(child.stdin, 'drain');
    let timeout;
    let value;
    let done;
    try {
      ({ value, done } = await Promise.race([
        nextLine,
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Windows reparse-point inspection timed out.')), timeoutMs); }),
      ]));
    } catch (error) {
      childError = error;
      child.kill();
      throw error;
    } finally {
      clearTimeout(timeout);
    }
    if (done || value === '!') {
      childError = new Error(`Windows reparse-point inspection failed${diagnostic ? `: ${diagnostic.trim()}` : '.'}`);
      child.kill();
      throw childError;
    }
    if (typeof value !== 'string' || value.length !== paths.length || /[^RNE]/.test(value)) {
      childError = new Error('Windows reparse-point inspector returned an invalid response.');
      child.kill();
      throw childError;
    }
    return [...value].map((status) => status === 'N' ? 'regular' : status === 'R' ? 'reparse' : 'unknown');
  }

  async function close() {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      if (!(await waitForExit(child, 1000))) {
        child.kill();
        await waitForExit(child, 1000);
      }
    }
  }

  return { inspect, close };
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  let timeout;
  const exited = once(child, 'exit').then(() => true);
  const timedOut = new Promise((resolveExit) => { timeout = setTimeout(() => resolveExit(false), timeoutMs); });
  const result = await Promise.race([exited, timedOut]);
  clearTimeout(timeout);
  return result;
}
