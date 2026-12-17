# OvertCMS Studio Architecture

**OvertCMS Studio** (`https://studio.overtcms.com`) is the studio for building and managing static websites — combining a full AI static-site code builder (Astro) with a real, open-source headless CMS (**OvertCMS Core**).

Studio is built strictly for **websites managed end-to-end on our platform** (both the Astro client codebase and the OvertCMS Core backend). There is no `/studio-canvas` bridge, no external client setup, and no split between "template code you can't touch" and "CMS content you can edit". You describe what you want in chat, watch the real static website update in an interactive browser right beside you, undo any turn in one click, and publish static HTML/CSS/JS live.

---

## 1. Repository Split & Ownership

| Layer | Repository | Open / Private | What It Owns |
| :--- | :--- | :--- | :--- |
| **Headless CMS Engine** | `OvertCMS/overt-cms-core` | Public (Open Source) | 100% of structured site data: content models, components, drafts, published entries, versions, media, redirects, webhooks, SEO/`llms.txt`, `/collab` presence, MCP, Admin & Delivery APIs. |
| **Default Admin UI** | `OvertCMS/templates` (`admins/default/`) | Public (Open Source) | Classic form/table CMS UI for manual editing and operations. Available one click away on every project. |
| **Starter Templates** | `OvertCMS/templates` (`clients/*`) | Public (Open Source) | Ready-to-clone Astro static site templates (Ledger, Dock, Nocturne, Reel, Cadence, Evergreen, Byline, Devlog, Almanac, Logbook) + their CMS seed content. |
| **OvertCMS Studio** | `Weelkit/overt-cms-studio` | Private (Managed) | Chat-first static site builder & live preview browser hosted on Cloudflare Pages (`https://studio.overtcms.com`). |
| **Studio Control Plane** | `Weelkit/overt-cms-managed-api` | Private | Cloud auth, Core reverse proxy, Git-backed Astro client workspaces, build runner, SSRF-safe `web_fetch`, Postgres chat history, encrypted BYOK vault + AI streaming proxy. |
| **Cloud Dashboard** | `Weelkit/overt-cms-managed-ui` | Private | Billing, domains, team seats, project lifecycle (`https://app.overtcms.com`). One-click **Open Studio** & **Open Admin**. |

---

## 2. How Studio Works End to End

```
┌─────────────────────────────────────────────────────────────────────────────┐
│  Browser: https://studio.overtcms.com  (React SPA on Cloudflare Pages)      │
│                                                                             │
│  ┌─────────────────────┐   ┌───────────────────────┐   ┌─────────────────┐  │
│  │ Agentic Chat Loop   │──▶│ Unified Tools (71)    │──▶│ Live Preview    │  │
│  │ (up to 24 steps,    │   │ • Code Workspace (8)  │   │ Browser iframe  │  │
│  │  13 built-in skills,│   │ • Web Fetch (1)       │   │ (real built     │  │
│  │  custom skills,     │   │ • Core CMS (62)       │   │  Astro site)    │  │
│  │  Git + Draft Undo)  │   │ • Native Web Search   │   │                 │  │
│  └──────────┬──────────┘   └─────┬───────────┬─────┘   └────────▲────────┘  │
└─────────────┼────────────────────┼───────────┼──────────────────┼───────────┘
              │ SSE stream         │ Code API  │ Core REST + WS   │ Static HTML
              ▼                    ▼           ▼                  │
┌────────────────────────────────────────────────────────┐        │
│  Control Plane: https://api.overtcms.com               │        │
│  • Same-site om_refresh SSO cookie                     │        │
│  • Git-backed Astro Workspace + Astro Build Runner ────┼────────┘
│  • SSRF-safe web_fetch + BYOK AES-256-GCM AI Proxy     │
│  • Core Reverse Proxy (mints real Core JWT via SSO)    │
│  • Postgres: studio_threads, studio_provider_keys,     │
│    studio_user_prefs                                   │
└───────────────────────────┬────────────────────────────┘
                            │ Docker internal network
                            ▼
┌────────────────────────────────────┐
│  Tenant OvertCMS Core Container    │
│  • /admin-api/v1/* (drafts/publish)│
│  • /delivery/v1/*  (public/media)  │
│  • /collab WS      (live presence) │
└────────────────────────────────────┘
```

### Starting a Site
Every site in Studio consists of **one OvertCMS Core instance + one Git-tracked Astro workspace**:
- **Start from Blank:** initializes a clean minimal Astro starter workspace (`src/pages/index.astro`, `src/styles/global.css`, `astro.config.mjs`) beside an empty OvertCMS Core. You start describing your site and the AI designs & writes both the Astro pages/components/CSS and the Core schema/content.
- **Start from a Template:** clones the template's full Astro codebase into the site's workspace and seeds Core with its content model and starter entries. **100% of the template is editable** — both its CMS entries and its Astro source code, CSS, layouts, and footer.

---

## 3. The Agentic Loop, Tools & Skills

Studio runs a bounded autonomous tool loop (`MAX_TURNS = 24` steps per prompt in `src/ai/runtime.ts`) that inspects before editing, verifies builds, self-heals compiler errors, and records unified Undo steps.

### 71 Tools Across 4 Safety Tiers

1. **Read (26 tools) — runs immediately:**
   - **Codebase (4):** `list_files`, `read_file`, `search_files`, `get_build_status`
   - **Web (1):** `web_fetch` (server-side SSRF-safe URL fetcher returning clean title, meta description, and extracted text)
   - **Core CMS (21):** `list_sites`, `get_site`, `get_schema`, `list_entries`, `get_entry`, `get_singleton`, `list_media`, `get_visibility`, `preview_visibility_artifact`, `list_redirects`, `list_webhooks`, `list_versions`, `diff_versions`, `load_skill`, `list_schema_versions`, `list_trash`, `list_scheduled`, `search_reference_options`, `list_webhook_deliveries`, `recent_activity`, `list_translations`

2. **Draft (21 tools) — runs immediately, 1-click Undo:**
   - **Codebase & Build (4):** `write_file`, `edit_file`, `delete_file`, `build_preview`
     - Every code write/edit/delete commits a Git snapshot and registers an Undo compensation (`revert` + preview rebuild), so clicking **Undo changes** reverts both CMS drafts and Astro code changes together.
     - `build_preview` runs `astro build` against the site's Core, refreshes the live browser preview immediately on success, and returns compiler output on error so the agent fixes broken code automatically before replying.
   - **Core CMS (17):** `create_page`, `create_entry`, `update_entry_draft`, `update_singleton_draft`, `add_block`, `update_block`, `move_block`, `remove_block`, `upload_media`, `update_media_meta`, `create_redirect`, `update_visibility`, `update_site_details`, `restore_version`, `restore_entry`, `import_media_from_url`, `translate_entry`

3. **Schema (4 tools) — asks confirmation by default (toggleable to auto-run):**
   - `create_component`, `update_component`, `create_post_type`, `update_post_type`

4. **High-Impact (20 tools) — always requires explicit click on an Approval Card:**
   - `publish_entries` (flushes all drafts fail-closed, publishes to Core, and automatically triggers a static build), `schedule_entry`, `unpublish_entry`, `trash_entry`, `delete_post_type`, `delete_component`, `delete_redirect`, `create_webhook`, `delete_webhook`, `test_webhook`, `pause_agent_writes`, `resume_agent_writes`, `import_site_ndjson`, `cancel_schedule`, `archive_entry`, `purge_entry`, `batch_entries`, `delete_media`, `replay_webhook_delivery`, `update_webhook`

### Native Web Search & BYOK Providers
- Supports **Anthropic, OpenAI, Google Gemini, DeepSeek, OpenRouter, Custom OpenAI-compatible**, and keyless **Demo** mode.
- **Native Web Search** (toggleable in Settings → AI & models, on by default) is passed automatically for providers that natively support it (**Anthropic** `web_search_20250305`, **OpenRouter** web plugin). All providers (including DeepSeek) have `web_fetch`.

### 13 Built-In Skills + User Custom Skills
On-demand playbooks loaded via `load_skill`:
- `astro-static-site`, `page-composition`, `visual-hierarchy`, `motion-and-interaction`, `typography-and-copy`, `imagery-and-media`, `site-architecture-and-navigation`, `seo-and-aeo`, `accessibility`, `conversion-and-trust`, `publishing-and-safety`, `localization`, `landing-patterns`.
- Users can also import or paste their own **Agent Skills (`SKILL.md`)** in Settings → AI & models → Skills (synced across devices in Cloud mode).

---

## 4. Interactive Live Preview Browser

The right-hand pane (`src/ai/ui/PreviewBrowser.tsx`) renders the **actual built static site** directly in a standard interactive `<iframe>` — no custom canvas bridge or duplicate client-side renderer:
- Interact with the site like a real browser (click links, scroll, test theme toggles, inspect mobile 390×844 vs. desktop viewports, zoom 50%–200%, open live in a new tab).
- Automatically cache-busts and refreshes whenever `build_preview` or `publish_entries` finishes a build.
- Shows a live `Building…` indicator while Astro compiles.
- Includes **Changes** (CMS draft diff & revert) and **Files** (`llms.txt`, `robots.txt`, `sitemap.xml`, `rss.xml`).

---

## 5. Cloud Mode, Security & Coexistence With Default Admin

### Managed Cloud Mode (`studio.overtcms.com`)
- **Zero-click sign-in:** reuses the same-site `HttpOnly` `om_refresh` cookie from `app.overtcms.com`.
- **Real Core RBAC & Audit Logs:** `api.overtcms.com` exchanges a short-lived `managed-sso` token with the tenant Core container over Docker's private network and forwards requests with the user's real Core `Authorization: Bearer` JWT.
- **Encrypted BYOK Vault:** LLM API keys are encrypted at rest with **AES-256-GCM** in Postgres (`studio_provider_keys`), never stored in `localStorage`, and only decrypted server-side during `/v1/studio/ai/stream` and `/v1/studio/ai/models`.
- **SSRF Protection:** both custom AI base URLs and `web_fetch` use a strict dialer that blocks loopback, private RFC1918, link-local, CGNAT, and metadata IPs, and rejects redirects.
- **Workspace Static-Site Confinement (6-Layer Defense in Depth):**
  1. **Immutable Config & Strict Write Boundary:** Studio can only write/edit/delete inside `src/` and `public/`. `package.json`, `astro.config.*`, `tsconfig.json`, `vite.config.*`, `scripts/*`, and all dotfiles (`.env`, `.npmrc`, `.git`) are strictly read-only/blocked so a site can never install packages, add SSR adapters, or inject custom build scripts.
  2. **Strict Extension & Quota Limits:** Only static web file extensions are permitted (no `.sh`, `.php`, `.cjs`, `.wasm`, binaries, or symlinks), capped at 256 KiB/file, 300 files, and 10 MiB total workspace size.
  3. **Pre-Write Source Guard:** Blocks Node system modules (`node:child_process`, `node:fs`, `node:net`, `node:os`, `node:http`, `node:vm`, etc.), `require(`, `execSync`, `eval(`, `new Function(`, `globalThis.process`, and `export const prerender = false`.
  4. **Hardened Ephemeral Docker Build Sandbox (Production):** In `ProvisionerDocker` mode, `astro build` never executes in `managed-api`. It runs in an isolated container (`--user 1000:1000`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--read-only`, `--tmpfs /tmp:rw,noexec,nosuid,size=128m`, `--memory=512m --memory-swap=512m`, `--cpus=1`, `--pids-limit=64`, `--network=none`), workspace mounted `:ro`, scrubbed 5-var environment (zero host secrets), 45s timeout, per-project single-flight lock, and per-user build rate limit (15/min).
  5. **Post-Build Static Output Verifier:** Walks compiled output before promotion and rejects symlinks, `server/` SSR bundles, non-static asset types, >500 files, or >25 MiB output.
  6. **Isolated Sandboxed Preview Origin:** Preview files served from the API carry `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups; connect-src 'none'` (opaque `null` origin without `allow-same-origin`) so preview JS can never access `api.overtcms.com` cookies or authenticated endpoints.
- **Persisted Chat History (Plan Retention):** stored in Postgres (`studio_threads`) and auto-pruned on write and hourly:
  - **Free:** 30 days / 25 chats per project
  - **Starter:** 90 days / 100 chats
  - **Pro:** 180 days / 250 chats
  - **Scale / Enterprise:** 365 days / 500 chats

### Default Admin Coexistence
- Studio and Default Admin talk to the **exact same OvertCMS Core**.
- Live `/collab` WebSocket presence (authenticated via 30s HMAC `ws-ticket` in Cloud mode) keeps Studio aware of edits made in Default Admin or via MCP, with 3-way merge (`merge3`) on version conflicts.
- **Open Default Admin** is always one click away from Studio's account menu and the Cloud Dashboard.

---

## 6. Local Development Parity

In local dev/preview (`vite.config.ts` + `scripts/workspace-middleware.ts`), setting `STUDIO_WORKSPACE_DIR` and `STUDIO_PREVIEW_PORT` runs the **exact same Workspace API, Git Undo, Astro Preview Builder, Static Preview Server, and SSRF-safe `web_fetch`** locally — so testing Studio locally matches Cloud production end-to-end.
