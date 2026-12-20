# Tidyfiles

A localhost-only file management app with a read-only scanner, Ollama, and the OpenWorker Harness SDK. The default `Downloads/` path resolves to the current user's Downloads folder.

## Install Ollama and the model

Install Ollama from the [official download page](https://ollama.com/download). On Windows, use the installer or run the official PowerShell installer:

```powershell
irm https://ollama.com/install.ps1 | iex
```

Download the [default Qwen2.5 3B model](https://ollama.com/library/qwen2.5) (about 1.9 GB):

```powershell
ollama pull qwen2.5:3b
```

The Ollama desktop app starts its local service automatically. If you use the CLI without the desktop app, run `ollama serve` in a separate terminal.

The model is configurable with `MODEL_ID`; it defaults to `qwen2.5:3b`. The same model can be changed in the web form. No paid API key or OpenAI credentials are used.

## Start the app

Requires Node.js 24 or newer. Phase 2 uses `better-sqlite3` 13.2.0 for disk-backed plan data; on Windows x64 it installs a native addon and needs no separate SQLite server. If a prebuilt addon is unavailable, install the Visual Studio C++ build tools and Python required by node-gyp before running npm install.

```powershell
npm install
# Optional: change the default model for this run.
$env:MODEL_ID = "qwen2.5:3b"
npm start
```

Open <http://127.0.0.1:3000>. The app connects to Ollama's local OpenAI-compatible endpoint at `http://127.0.0.1:11434/v1`. On macOS or Linux, install Ollama using the instructions on the [official download page](https://ollama.com/download), then use the same `ollama pull`, `npm install`, and `npm start` commands in a terminal.

## Read-only planning

Use **Prepare read-only plan** to stage a selected directory in a SQLite database outside that directory, classify supported extensions deterministically, and optionally ask local Ollama to suggest categories for uncertain filenames. Ollama receives only bounded batches of basenames, extensions, size buckets, and opaque IDs. It does not receive file contents, paths, or filesystem tools. AI suggestions stay review-only.

Existing folders are preserved by default. **Plan across selected folder** may propose moving files from nested folders; detected project roots and descendants, installers, and archives remain protected. Video/subtitle pairs are grouped only when the filename stem match is unambiguous. Unknown and uncertain files remain for review. Existing destinations and case-insensitive name collisions are reported, never renamed or overwritten.

Plans are paginated and stored under `%USERPROFILE%\\.file-organizer\\plans\\plans.sqlite` (override with `PLAN_DATABASE_PATH`). Incomplete scans cannot produce ready plans. A source fingerprint recheck and read-only destination check run before plan finalization. Use **Revalidate plan** before relying on a previous preview; changed sources mark the plan stale. Editing a plan creates a new immutable version. There is no plan execution endpoint in this release; **Organize** continues returning HTTP 410.

## Read-only directory scan

Use **Inspect folder (read-only)** to inventory a selected directory. The scanner records relative paths, extensions, file sizes, modification timestamps, and filesystem identity metadata. It does not open file contents or change files. It reports progress and summarizes detected project roots, protected files, inaccessible entries, and skipped symbolic links, junctions, or other recognized reparse points. Existing folders are inventoried in place. `.git`, `node_modules`, detected project trees, installers, and archives are marked protected for the later planning workflow. A partial scan shows skipped items and must not be used to prepare moves.

The scan API is `POST /api/scan`; plan creation is `POST /api/plans`, with `GET /api/plans`, `/api/plans/:id`, `/api/plans/:id/entries`, and `/api/plans/:id/issues` for paginated history and preview. `POST /api/plans/:id/validate` rechecks an existing plan, `POST /api/plans/:id/resume` restarts an incomplete read-only scan, and `PATCH /api/plans/:id/entry` creates a new plan version. These routes do not move or create user files. Relative file paths reject traversal, Windows alternate data streams, reserved device names, and trailing dots or spaces. Scanner records are staged to SQLite in batches of 64; previews use keyset pagination.

On Windows, the scanner uses the built-in Windows PowerShell/.NET `FileAttributes.ReparsePoint` flag in bounded batches, skips symlinks, junctions, volume mount points, and other tagged reparse entries, then checks canonical paths for directories. If the attribute check fails or times out, those entries are excluded and the scan is marked partial. No package is installed for this check. Platform-specific provider behavior still needs testing on target filesystems. Directory snapshots flag visible concurrent changes, but path-based checks cannot eliminate TOCTOU races. The later transaction engine must revalidate identity immediately before each move and fail closed on uncertain entries; it must not treat a scan as an atomic snapshot.

Run the isolated scanner and path-safety fixtures, including a synthetic 63,000-file scan, with:

```powershell
npm test
```

The 63,000-file scanner benchmark samples the test Node process's RSS and V8 heap every 20 ms and reports baseline, sampled peak, and final values alongside scan duration and progress count. Sampling can miss brief peaks and does not include a Windows PowerShell child process. The API progress responsiveness test consumes the same SSE stream as the UI and measures client event-loop timer delay while applying progress updates; it is a Node client surrogate, not a browser paint/input-latency measurement. No browser automation package is currently installed.

## Undo a failed flattening run

Use **Preview undo** to scan `Downloads/Unsorted` and the Downloads root without moving files. Review the eligible count, sizes, and conflicts, then explicitly confirm **Move eligible files**. Files with a conflicting destination name remain in `Unsorted`; names are never changed. The recovery operation does not use Ollama and does not remove the `Unsorted` directory.

Recovery manifests and per-batch status logs are stored outside Downloads in `~/.file-organizer/recoveries/` (on Windows, under the current user's profile). If the server or browser stops during recovery, reopen the app to reload the saved job and resume after reviewing it. The operation verifies source and destination counts, sizes, and file identities at completion. This restores files to the Downloads root; it cannot restore the original deleted subdirectory hierarchy.
