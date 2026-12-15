# Repository Guidelines

## Project Structure & Module Organization

This is a local Node.js web app. `server.mjs` runs the HTTP server and OpenWorker Harness integration; `public/` contains the browser UI (`index.html`, `app.js`, and `styles.css`). Keep filesystem access and provider configuration in the server process. The app is intentionally dependency-light apart from the pinned Harness SDK.

## Build, Test, and Development Commands

- `npm install` installs the pinned SDK and platform runtime from `package-lock.json`.
- `npm start` starts the app on `http://127.0.0.1:3000`.
- In PowerShell, optionally set `$env:MODEL_ID` before starting; it defaults to `qwen2.5:3b`. Ollama must be installed, running, and have the model pulled locally.

There is no separate build step or test suite yet. Do not claim a run is verified unless it has been exercised with a local Ollama model.

## Coding Style & Naming Conventions

Use modern JavaScript ES modules, two-space indentation, semicolons, and single-quoted strings. Use `camelCase` for functions and variables, descriptive names for filesystem tools, and kebab-case for static asset filenames. Keep UI rendering text-based and escape or avoid injecting model output as HTML.

## Testing Guidelines

No test framework or coverage threshold is configured. For changes to filesystem behavior, keep operations scoped to the selected directory, reject symlinks and traversal paths, and never overwrite a destination. Test only with a disposable sample directory when verification is requested.

## Commit & Pull Request Guidelines

This checkout has no Git history, so no existing commit convention can be inferred. Use concise imperative commit subjects (for example, `Add local organize workflow`). PRs should explain behavior and safety boundaries, list manual checks, and include a screenshot for visible UI changes.

## Security & Configuration

Bind the server to loopback. Use the local Ollama endpoint without API credentials. File tools must validate both source and destination paths against the selected root; expose no shell or arbitrary path tool.
