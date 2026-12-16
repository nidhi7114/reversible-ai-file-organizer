# Repository Guidelines

## Project Structure & Module Organization

This is a local Node.js web app. `server.mjs` runs the HTTP server and OpenWorker Harness integration; `scanner.mjs` and `filesystem-safety.mjs` provide read-only inventory and path validation; `recovery.mjs` contains the existing undo workflow; `public/` contains the browser UI; `test/` contains isolated filesystem fixtures. Keep filesystem access and provider configuration in the server process. The app is intentionally dependency-light apart from the pinned Harness SDK.

## Build, Test, and Development Commands

- `npm install` installs the pinned SDK and platform runtime from `package-lock.json`.
- `npm start` starts the app on `http://127.0.0.1:3000`.
- In PowerShell, optionally set `$env:MODEL_ID` before starting; it defaults to `qwen2.5:3b`. Ollama must be installed, running, and have the model pulled locally.

`npm test` runs the built-in Node.js test runner against temporary fixture directories, including a synthetic 63,000-file scan. Do not claim an Ollama model run is verified unless it has been exercised with a local model.

## Coding Style & Naming Conventions

Use modern JavaScript ES modules, two-space indentation, semicolons, and single-quoted strings. Use `camelCase` for functions and variables, descriptive names for filesystem tools, and kebab-case for static asset filenames. Keep UI rendering text-based and escape or avoid injecting model output as HTML.

## Testing Guidelines

The built-in Node.js test runner is used without a coverage threshold. For filesystem behavior, keep operations scoped to the selected directory, reject symlinks and traversal paths, and never overwrite a destination. Test only with disposable fixture directories.

## Commit & Pull Request Guidelines

Git history currently contains only the initial publication commit, so no established commit convention can be inferred. Use concise imperative commit subjects (for example, `Add read-only directory scanner`). PRs should explain behavior and safety boundaries, list manual checks, and include a screenshot for visible UI changes.

## Security & Configuration

Bind the server to loopback. Use the local Ollama endpoint without API credentials. File tools must validate both source and destination paths against the selected root; expose no shell or arbitrary path tool.
