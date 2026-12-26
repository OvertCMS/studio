# Contributing to OvertCMS Studio

Thank you for your interest in contributing to OvertCMS Studio!

## Code of Conduct

All contributors and community members are expected to abide by our [Code of Conduct](./CODE_OF_CONDUCT.md).

## Fresh-Clone Setup

Requires Node.js 22+ (`npm ci`) and Rust for the desktop backend.

- **Web dev mode (`npm run dev`)**: runs Studio on `http://127.0.0.1:5173` and proxies API requests to `OVERTCMS_API_URL` (defaults to `http://127.0.0.1:8080`).
- **Desktop dev / build (`npm run tauri dev`, `npm run desktop:build`)**: bundles Node, [OvertCMS Core](https://github.com/OvertCMS/overt-cms-core) (`v0.4.2+`), and [OvertCMS Templates](https://github.com/OvertCMS/templates). On a fresh clone, either place `overt-cms-core` and `overt-cms-templates` beside this repository or set:
  - `STUDIO_CORE_BIN` — path to a prebuilt `overtcms` binary (or `STUDIO_CORE_DIR` pointing to an `OvertCMS/overt-cms-core` checkout to build from source with Go).
  - `STUDIO_TEMPLATES_DIR` — path to an `OvertCMS/templates` checkout (used for starter zips and the default local Admin UI).
  - `STUDIO_NODE` — optional path to a Node.js binary matching `TAURI_ENV_TARGET_TRIPLE` when cross-compiling on macOS.
- **End-to-end tests (`npm run e2e`)**: requires Google Chrome (`CHROME_PATH` if not in the default install path), `OVERTCMS_BIN` (or `overtcms` on `PATH`), and `TEMPLATES_DIR` pointing to an `OvertCMS/templates` checkout with `clients/dock` and `clients/ledger` dependencies installed.

## Before Opening a Pull Request

1. For larger features or architectural changes, open an issue first to align on scope and design.
2. Keep pull requests focused and separate UI/frontend changes from Rust desktop backend changes when practical.
3. Run the local verification gates before pushing:

```bash
npm run typecheck
npm test
npm run build
node scripts/css-classes.mjs
cargo test --manifest-path src-tauri/Cargo.toml --locked
```

And when testing end-to-end flows:

```bash
OVERTCMS_BIN=/path/to/overtcms TEMPLATES_DIR=/path/to/templates npm run e2e
```

4. Do not commit secrets, credentials, bundled binaries (`src-tauri/resources/bin/`, `src-tauri/templates/`, `src-tauri/admin-dist/`), or third-party proprietary code.

## Licensing & Developer Certificate of Origin (DCO)

OvertCMS Studio is licensed under the [Apache License, Version 2.0](./LICENSE). Under Section 5 of Apache 2.0, any Contribution intentionally submitted for inclusion in this repository is licensed under Apache 2.0.

To confirm you have the legal right to submit your work, all commits must include a **Developer Certificate of Origin (DCO 1.1)** sign-off line (`git commit -s`):

```text
Signed-off-by: Your Name <your.email@example.com>
```

By adding `Signed-off-by`, you certify that:
- The contribution was created in whole or in part by you and you have the right to submit it under the Apache 2.0 license; or
- The contribution is based upon previous work covered by an appropriate open-source license and you have the right to submit the modified work; or
- The contribution was provided directly to you by someone who certified the above.

## Security Issues

Never open a public issue or pull request for security vulnerabilities. Follow [SECURITY.md](./SECURITY.md) instead.
