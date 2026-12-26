<div align="center">
  <a href="https://overtcms.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/logo-wordmark-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./.github/assets/logo-wordmark-light.svg" />
      <img src="./.github/assets/logo-wordmark-light.svg" alt="OvertCMS" width="280" />
    </picture>
  </a>

  <h1>OvertCMS™ Studio</h1>

  <p>An open-source desktop AI studio for building, editing, and publishing 100% static sites on <a href="https://github.com/OvertCMS/overt-cms-core">OvertCMS Core</a>—chat beside the live site, approve sensitive changes, and publish in one click.</p>

  <p>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0" /></a>
    <a href="https://docs.overtcms.com"><img src="https://img.shields.io/badge/Docs-docs.overtcms.com-18181B" alt="Documentation" /></a>
    <a href="https://x.com/overtcms"><img src="https://img.shields.io/badge/X-%40overtcms-000000?logo=x&logoColor=white" alt="Follow @overtcms on X" /></a>
  </p>

  <p>
    <a href="https://github.com/OvertCMS/studio/releases/latest/download/OvertCMS-Studio-macOS-Apple-Silicon.dmg"><strong>Download for macOS (Apple Silicon)</strong></a> ·
    <a href="https://github.com/OvertCMS/studio/releases/latest/download/OvertCMS-Studio-macOS-Intel.dmg"><strong>macOS (Intel)</strong></a> ·
    <a href="https://github.com/OvertCMS/studio/releases/latest/download/OvertCMS-Studio-Windows-x64-setup.exe"><strong>Windows (x64)</strong></a>
  </p>

  <p>
    <a href="https://overtcms.com"><strong>Website</strong></a> ·
    <a href="https://docs.overtcms.com"><strong>Documentation</strong></a> ·
    <a href="https://x.com/overtcms"><strong>X (@overtcms)</strong></a> ·
    <a href="https://github.com/OvertCMS/studio/releases"><strong>All Releases</strong></a> ·
    <a href="./CONTRIBUTING.md"><strong>Contributing</strong></a>
  </p>
</div>

## Why Studio

- **Zero-setup local stack:** Bundles [OvertCMS Core](https://github.com/OvertCMS/overt-cms-core), Node.js, and Astro starters in a native Tauri desktop app—create a site and start editing immediately with no Docker or CI configuration.
- **Live Canvas beside the chat:** Preview real Astro pages and CMS drafts as you build, point directly at elements on the page to ask for changes, inspect responsive viewports, and preview Markdown documents side by side.
- **Use your own AI account or API keys:** Connect local coding agents you already pay for (Claude Code, Codex, OpenCode, Antigravity) or bring your own API keys (Anthropic, OpenAI, Google Gemini, DeepSeek, OpenRouter, Ollama / OpenAI-compatible). Keys stay in your OS Keychain.
- **Full CMS, Headless Forms & SEO built in:** Design content models, manage media, configure headless forms and submissions, store per-site build environment variables, and ship clean static HTML with JSON-LD, `sitemap.xml`, `robots.txt`, and `llms.txt` out of the box.
- **Safe by default:** Every draft edit and file change is undoable turn by turn, high-impact actions (publish, delete, take-down, form deletion, env var requests) require explicit human approval, and pre-publish checks catch broken links, missing metadata, and build errors before anything goes live.
- **One-click Publish to Cloud:** Three-way sync reconciles schema, content, media, forms, environment variables, and site code to OvertCMS Cloud—or export your static site code and content anytime with zero lock-in.

## Quickstart

### Download the Desktop App

Install directly for your platform (signed and notarized on macOS; NSIS installer on Windows):

- **macOS (Apple Silicon):** [Download `.dmg`](https://github.com/OvertCMS/studio/releases/latest/download/OvertCMS-Studio-macOS-Apple-Silicon.dmg)
- **macOS (Intel):** [Download `.dmg`](https://github.com/OvertCMS/studio/releases/latest/download/OvertCMS-Studio-macOS-Intel.dmg)
- **Windows (x64):** [Download installer `.exe`](https://github.com/OvertCMS/studio/releases/latest/download/OvertCMS-Studio-Windows-x64-setup.exe)

All versions and release notes are also listed on [GitHub Releases](https://github.com/OvertCMS/studio/releases).

### Run From Source

Requires Node.js 22+ and Rust (for the desktop app).

```bash
git clone https://github.com/OvertCMS/studio.git
cd studio
npm ci
npm run dev
```

For the native desktop app (with bundled local OvertCMS Core and native Canvas), you also need [OvertCMS Core](https://github.com/OvertCMS/overt-cms-core) (`v0.4.2+`) and [OvertCMS Templates](https://github.com/OvertCMS/templates) either cloned alongside this repository (`../overt-cms-core` and `../overt-cms-templates`) or configured via environment variables:

```bash
# Optional when repositories are not in sibling folders (or using a prebuilt Core binary):
export STUDIO_CORE_BIN=/path/to/overtcms         # or STUDIO_CORE_DIR=/path/to/overt-cms-core (requires Go)
export STUDIO_TEMPLATES_DIR=/path/to/templates   # checkout of https://github.com/OvertCMS/templates

npm run tauri dev
```

For cross-architecture macOS builds (`TAURI_ENV_TARGET_TRIPLE`), set `STUDIO_NODE` to a Node.js binary matching the target architecture (`arm64` or `x86_64`).

## AI Providers

- **Connected AI accounts (desktop):** Claude Code, OpenAI Codex, OpenCode 1.x, and Antigravity (site code edits). Studio drives the local CLI directly without reading or storing your subscription tokens, and gates CMS mutations through Studio's own MCP approval layer.
- **Bring your own API key:** Anthropic, OpenAI (Responses API), Google Gemini, DeepSeek, OpenRouter, or any OpenAI-compatible endpoint (Ollama, LM Studio). Keys are stored locally in your OS keychain (macOS Keychain or Windows Credential Manager) on desktop or browser storage on web, and never sent to OvertCMS Core.
- **External AI clients via MCP:** Connect Claude Desktop, Cursor, ChatGPT, or other MCP clients directly to your site's Core endpoint from **Settings › Connect external AI**.

## Development & Verification

```bash
npm run typecheck                        # Strict TypeScript check
npm test                                 # Unit tests (Vitest)
npm run build                            # Production frontend bundle
node scripts/css-classes.mjs             # Stylesheet class collision check
cd src-tauri && cargo test --locked      # Rust desktop server & sync tests
```

To run the headless Chrome end-to-end suite (`npm run e2e`), provide an `overtcms` binary and a checkout of `OvertCMS/templates` (with client template dependencies installed in `clients/dock` and `clients/ledger`):

```bash
OVERTCMS_BIN=/path/to/overtcms TEMPLATES_DIR=/path/to/templates npm run e2e
```

## License & Governance

- **License:** [Apache License 2.0](./LICENSE) (see [NOTICE](./NOTICE)).
- **Security:** Report vulnerabilities privately as described in [SECURITY.md](./SECURITY.md).
- **Contributing:** See [CONTRIBUTING.md](./CONTRIBUTING.md) and the [Code of Conduct](./CODE_OF_CONDUCT.md).
