# Tidyfiles

A localhost-only web app for flattening and organizing a selected folder with the OpenWorker Harness SDK. The default `Downloads/` path resolves to the current user's Downloads folder.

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

Requires Node.js 20 or newer.

```powershell
npm install
# Optional: change the default model for this run.
$env:MODEL_ID = "qwen2.5:3b"
npm start
```

Open <http://127.0.0.1:3000>. The app connects to Ollama's local OpenAI-compatible endpoint at `http://127.0.0.1:11434/v1`. On macOS or Linux, install Ollama using the instructions on the [official download page](https://ollama.com/download), then use the same `ollama pull`, `npm install`, and `npm start` commands in a terminal.

## Organize status

Organize is temporarily disabled while the preview-first, journaled workflow is being built. The previous workflow flattened nested files, renamed basename conflicts, removed empty directories, and could move remaining files into `Unsorted` after an AI failure. Do not use an older running server to organize files. The current server returns HTTP 410 for organize requests and the UI disables the Organize button.

## Undo a failed flattening run

Use **Preview undo** to scan `Downloads/Unsorted` and the Downloads root without moving files. Review the eligible count, sizes, and conflicts, then explicitly confirm **Move eligible files**. Files with a conflicting destination name remain in `Unsorted`; names are never changed. The recovery operation does not use Ollama and does not remove the `Unsorted` directory.

Recovery manifests and per-batch status logs are stored outside Downloads in `~/.file-organizer/recoveries/` (on Windows, under the current user's profile). If the server or browser stops during recovery, reopen the app to reload the saved job and resume after reviewing it. The operation verifies source and destination counts, sizes, and file identities at completion. This restores files to the Downloads root; it cannot restore the original deleted subdirectory hierarchy.
