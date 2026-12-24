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
    <a href="https://overtcms.com"><strong>Website</strong></a> ·
    <a href="https://docs.overtcms.com"><strong>Documentation</strong></a> ·
    <a href="https://x.com/overtcms"><strong>X (@overtcms)</strong></a> ·
    <a href="https://github.com/OvertCMS/studio/releases"><strong>Releases</strong></a> ·
    <a href="./ARCHITECTURE.md"><strong>Architecture</strong></a> ·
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

Download the latest signed macOS installer (`.dmg`, Apple Silicon and Intel) from [GitHub Releases](https://github.com/OvertCMS/studio/releases).

### Run From Source

Requires Node.js 22+ and Rust (for the desktop app).

```bash
git clone https://github.com/OvertCMS/studio.git
cd studio
npm ci
npm run dev
```

For the native desktop app (with bundled local OvertCMS Core and native Canvas):

```bash
npm run tauri dev
```

## AI Providers

- **Connected AI accounts (desktop):** Claude Code, OpenAI Codex, OpenCode 1.x, and Antigravity (site code edits). Studio drives the local CLI directly without reading or storing your subscription tokens, and gates CMS mutations through Studio's own MCP approval layer.
- **Bring your own API key:** Anthropic, OpenAI (Responses API), Google Gemini, DeepSeek, OpenRouter, or any OpenAI-compatible endpoint (Ollama, LM Studio). Keys are stored locally in the macOS Keychain (desktop) or browser storage (web) and never sent to OvertCMS Core.
- **External AI clients via MCP:** Connect Claude Desktop, Cursor, ChatGPT, or other MCP clients directly to your site's Core endpoint from **Settings › Connect external AI**.

## Development & Verification

```bash
npm run typecheck         # Strict TypeScript check
npm test                  # Unit tests (Vitest)
npm run build             # Production frontend bundle
cd src-tauri && cargo test --locked   # Rust desktop server & sync tests
```

For architectural details, see [ARCHITECTURE.md](./ARCHITECTURE.md), [DESKTOP.md](./DESKTOP.md), and [CANVAS.md](./CANVAS.md).

## License & Governance

- **License:** [Apache License 2.0](./LICENSE) (see [NOTICE](./NOTICE)).
- **Security:** Report vulnerabilities privately as described in [SECURITY.md](./SECURITY.md).
- **Contributing:** See [CONTRIBUTING.md](./CONTRIBUTING.md) and the [Code of Conduct](./CODE_OF_CONDUCT.md).
