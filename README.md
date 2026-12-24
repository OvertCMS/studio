# Studio

A chat-first studio for static sites built on [OvertCMS Core](https://github.com/OvertCMS/overt-cms-core). Describe what you want; the assistant changes the site's drafts through Core's Admin API while the real site, drawn by its own code, updates on a live canvas beside the chat. Point at any part of the page to ask about it, check the changes, then publish. Media and Settings are a click away in the sidebar, and outside assistants (Claude Desktop, ChatGPT, Cursor) can connect to the same site over MCP. One Studio serves every static template; only its accent changes to match the site.

**[Try the Live Demo →](https://overtcms.github.io/templates/demos/admin-studio/)**

Built with Vite, React 19 and TypeScript, in the system's own typeface (no web fonts). No CSS framework, no router library, no Markdown library, no AI SDK: the first load is about 133 kB of gzipped script and CSS, and nothing else; the chat, Media and Settings load when first opened.

![Studio: a chat beside the live site](./preview.png)

| New chat | A chat beside the live canvas |
| :---: | :---: |
| ![New chat](./screenshots/new-chat.png) | ![A chat](./screenshots/chat-preview.png) |
| **Media** | **Search & AI, with llms.txt** |
| ![Media](./screenshots/media.png) | ![Search & AI](./screenshots/settings-search-ai.png) |
| **AI models** | **Connect external AI (MCP)** |
| ![AI models](./screenshots/settings-ai-models.png) | ![Connect external AI](./screenshots/settings-connect-ai.png) |
| **Team & invitations** | **A chat, dark (Ledger)** |
| ![Team](./screenshots/settings-team.png) | ![A chat, dark](./screenshots/chat-preview-dark.png) |

Dark versions of the other views are in [`screenshots/`](./screenshots).

## How it works

```text
 Studio (admin origin)                                  Site (site origin)
 ┌───────────────────────────────┐   postMessage   ┌──────────────────────────────┐
 │ chat, AI tools, drafts, undo, │ ─ snapshot ───► │ /studio-canvas               │
 │ publish                       │ ─ render ─────► │  the site's model + render   │
 │ live preview, Point to ask    │ ◄─ rendered ─── │  code, CSS, fonts, scripts   │
 │ /admin-api/v1 (Core)          │ ◄─ navigate ─── │  never talks to Core         │
 └───────────────────────────────┘                 └──────────────────────────────┘
```

- **The preview is the site.** A template that wants a live preview ships one extra page in its own build, `/studio-canvas`. Studio frames it from another origin and sends it the drafts; the page draws them with the same functions that build the site. The canvas around it fills its pane. The main canvas follows the chat and cannot be closed; **+** opens another, and a link opens in a new one with ⌘-click or a middle click (behind, as in a browser) or right-click › **Open in new canvas** (Studio's own link menu, with Open here, Open live and Copy link). Every canvas stays loaded, has its own Back and Forward, and closes with × or a middle click on its tab. Each has Back, Forward and Reload, an address bar (the site's domain and the page's path, with a dot when the page has drafts, and ↗ to open the live page) that lists every page, a viewport menu (Desktop, or a 390 × 844 phone), a ⋯ menu (zoom from 50% to 200%, also ⌘−, ⌘= and ⌘0, remembered per site; the site's own light or dark; Copy link; Open live; Reload), ⤢ to hide the chat and give the canvas the whole window (Esc brings it back), who else is editing the page, and at the right, beside Publish, **Changes** (an icon with a dot while something waits to be published; Drafts: a quiet row per change, its words +added −removed, opening to a unified diff of its fields in the site's own words, "Hero · Heading", the changed words marked; History: the open page's versions, what changed between two, and Restore; Scheduled, with Cancel; Trash, with Restore and, for owners and admins, Delete forever) and **Files** (llms.txt, llms-full.txt, robots.txt, sitemap.xml, rss.xml as Core serves them). Links in the preview move it to another page; **Point to ask** outlines the block under the pointer and attaches it to the next message. The protocol is [CANVAS.md](./CANVAS.md) (Studio Canvas Protocol v1); the shared runtime is [`canvas/bridge.ts`](./canvas/bridge.ts).
- **The site describes itself.** On connect the canvas sends a small manifest: theme colours, routes, which post type holds the pages and their blocks, the home page, block labels and icons. Studio takes on the site's accent from it.
- **Everything else comes from Core.** Post types, fields, instructions, permissions, versions, schedules, redirects and visibility are all read from Core's schema and Admin API, so Studio works with any content model. Its API client ([`src/lib/api.ts`](./src/lib/api.ts)) covers every Admin API route of Core, and a unit test checks its route table against Core's `openapi.json` so the two cannot drift; its permissions ([`src/lib/permissions.ts`](./src/lib/permissions.ts)) mirror Core's roles and capabilities. When Core asks to confirm a sensitive action, Studio asks for a fresh authenticator code or security key and then carries on.
- **No canvas, no problem.** A site without a canvas page (or an operator who sets `STUDIO_CANVAS_URL=off`) gets a structured preview of each page (its blocks, in order) instead of the live site.

Templates with a canvas today: **Dock** and **Ledger**. Others can add one with the steps in [CANVAS.md](./CANVAS.md#12-adding-a-canvas-to-a-template).

## What you can do

Six places, each with its own address, so refreshing, bookmarking and the browser's back and forward buttons work:

| Address | What it shows |
| :--- | :--- |
| `/sites` | **All sites**: a card for each site (OvertCMS Cloud's projects in Cloud mode, the Core's sites otherwise) with its mark, name, address, state and when it last changed; a click opens its workspace, and its ⋯ menu opens the live site or exports the site's code as a .zip. **New site** (Cloud only) asks for a name, an optional address and a starter, and the card shows "Setting up…" until the site runs. Studio lands here when opened at `/` with more than one site to choose from |
| `/` | A new chat for the active site (open the preview beside it before the first message, if you like) |
| `/chat/:threadId` | A chat beside the live canvas |
| `/media` | The active site's media library |
| `/forms`, `/forms/:slug` | The active site's forms, and one form's submissions (Core 0.4 or later) |
| `/settings/:tab` | Settings, a page beside the sidebar (⌘, opens it, Back leaves it, Search finds any setting): Site (General, Search & AI, Redirects & webhooks), AI & agents (AI models, Connect external AI), Workspace (Team & invitations, Audit & system, Account) |

Addresses of earlier versions (`/sites/:site/…`, `/publish`, `/chat`) open a new chat, with the site they name made active; older settings tabs (`webhooks`, `api-keys`, `agents`, `portability`, `system`) open the tab that now holds them, at the right section.

- **Sidebar:** under a 40px head whose hairline runs on across the chat's and the canvas's heads, the site switcher (**All sites** first; each site's initial, name, and a dot: live, drafts waiting, or not published anywhere; **New site** in Cloud), **New chat**, Media, Forms and Settings (with a dot until an AI model is connected), then the active site's chats: Pinned first, then Today, Yesterday, Previous 7 days and Older (each group folds; rename, pin or delete a chat from its ⋯ menu, or from the ⋯ beside the chat's title), and at the foot your account: your initial, name and role, and a menu with Settings, Appearance (System, Light or Dark, in its row), Keyboard shortcuts, Help & docs and Sign out. ⌘\ hides it; below 900 pixels it slides over the page.
- **Chat:** the assistant changes pages, blocks, entries, media details, redirects and visibility as drafts, with every change undoable a turn at a time (**Undo changes**). Its steps read the way Claude Code's do: each run of them is one muted line that says what it did and the words it changed ("Listed 5 pages, read Home, updated Home +4 −1"), shimmering with the step at work while it runs (and between two steps, so nothing jumps; "Thinking…" holds the same line before the first step or word); edits to the site's code read as its areas ("Updated site layout, built preview in 1.6s"); opened, the steps are rows, with the file or address each worked on in muted type, that open to their input, output and "Show Home in the browser". A turn that changed entries ends with an **Edited 1 page** card and **View changes**. Publishing, deleting and other high-impact tools wait on an Approval Card. Images dropped on the composer are uploaded by the `upload_media` tool. See [AI chat](#ai-chat-bring-your-own-key).
- **Media:** search, **Upload** and files dropped anywhere on the page, with progress; a grid of thumbnails that keep their proportions, with name, size and dimensions. On hover or focus a file offers **Use in chat** (the site's last chat, or a new one, with the file attached), **Copy URL** and **Inspect**: a large preview (click it to set the focal point, what crops keep in view), where it is used, alt text, caption, title and credit, **Replace** (every use follows) and **Delete** (when Core says the file is still in use, it lists where, and **Delete anyway** is one more click). **Import from URL** fetches a file from an address (Core does the fetching, safely).
- **Forms:** what visitors send, stored by Core, while the site's own code draws the form. The list shows each form's state and counts; **New form** sets its name, address, optional fields, spam protection, CAPTCHA, email notices and where it may be posted from, and **Use on the site** has its address and ready HTML and fetch code. A form opens its submissions: filters with counts, starred, search, a column per field (declared or sent), a panel with notes and state, changes to many at once, and export as CSV, JSON or NDJSON. Publishing to Cloud moves form definitions only: submissions stay on the Core that received them.
- **Saving and publishing:** ⌘P lists every change (new, changed, deleted, address moved), lets you pick, publish now or later (later for pages not yet live, as Core allows), set a time to take them down again and a note kept with the version, and offers redirects for moved addresses; then it watches the site rebuild (`/studio-build.json`) and says when the change is live.
- **Accounts:** first-run owner setup with the setup token, sign-in, forgot and reset password (when Core can send email), invitations, change password, two-step sign-in with an authenticator app (set up from a QR code or its key, with recovery codes) or security keys and passkeys (WebAuthn), single sign-on through Core's OIDC provider, and the managed dashboard sign-in when Core offers it.
- **Site settings:** General (name, address, locales, the site's instructions for AI; **Site code**: the site's templates, styles and build setup as a .zip, also in the canvas's ⋯ menu and on its All sites card), Search & AI (indexing, title template, description, sharing image; the sitemap's change frequency and priority; robots.txt's sitemap line, kept-out paths and custom rules; the RSS feed; the site's identity for structured data: organization or person, name, logo, profiles elsewhere; llms.txt and llms-full.txt, extra Markdown, AI crawlers and rules per crawler; and per model which files list it, its frequency, priority and the fields its summary and body come from; with a live preview of each file), Redirects & webhooks (presets for Cloudflare Pages, Vercel, Netlify and GitHub Actions, test, delivery log, replay) and Export & import (an NDJSON dry run before anything is applied).
- **AI & agents:** AI models (your keys, Test connection, the Demo, Session only, Wipe all keys) and **Connect external AI**: this deployment's MCP endpoint, copy-ready setups for Claude Desktop, ChatGPT and Cursor (and sign-in with OAuth, no key, when Core offers it: Core's consent page wears the same look as Studio's sign-in), the agent discovery file, scoped Agent and Delivery API keys (the secret shown once, with the prompt Core writes for that key to paste into an assistant; Advanced narrows a key to some collections, IP ranges, requests a minute, writes and upload bytes a day) and the **Pause agent writes** kill switch.
- **Workspace:** Team & invitations (the organization's name, two-step policy and which emails Core sends; roles and the collections someone may work in, invites, two-step reset, sessions), Audit & system (the audit log with CSV and JSON export, Core's runtime, email checks) and Account (your profile: photo, name, title, bio, time zone, language and the author entry that is you; password, an authenticator app, security keys and passkeys, and Sign out of all devices).
- **Only what your role allows.** Settings tabs, Media's actions and the assistant's tools follow Core's roles and capabilities; what you may not do is not shown.
- **Everywhere:** ⌘K finds chats, sites, settings and actions; Studio's own small tooltips on icon buttons (and the full text of a cut-off label), never the browser's; Studio's own light and dark look (warm alabaster and charcoal, never pure black); help behind the "?" beside a label; keyboard and screen-reader friendly (WCAG 2.2 AA contrast in both themes, focus rings, focus kept in dialogs, reduced motion respected).

## AI chat (bring your own key)

Connect Anthropic, OpenAI, Google Gemini, DeepSeek, OpenRouter or any OpenAI-compatible server (Ollama, LM Studio, a gateway) in **Settings › AI & models**, or from Home the first time you send a prompt.

**DeepSeek** uses `deepseek-flash` until you pick another model (Test connection lists the rest), and the key dialog links to its key page. Its models think before they answer. That reasoning never shows up in the reply. Studio keeps it with the turn and sends it back to DeepSeek on later requests that offer tools, as DeepSeek's API requires.

**No key yet? Try the demo.** The key dialog's **No key? Try the demo** (or **Demo (no key)** in Settings › AI & models) turns on a scripted assistant that calls no provider. It answers a few requests (rewrite the Home hero, add a block, draft a post, show a model, audit llms.txt, publish) by running Studio's real tools, so the preview, changes, schema and publish tabs, the approval cards and **Undo changes** behave as they do with a real model. Its changes are real drafts: undo them, or leave them unpublished. Turn it off in Settings › AI & models.

**The key stays in this browser.** Studio calls the provider straight from the browser, with no proxy: the key is kept in localStorage (or the tab's sessionStorage with **Session only**), sent only to that provider, never to Core, never written into a chat, and never shown again past its last four characters. **Wipe all keys** empties both storages. Anything that looks like a key is redacted from tool results and errors before the model sees them. Chats stay in this browser too.

**Skills.** The assistant works from a layered skills library. Every provider's system prompt carries the rules (which win), then a short skills index, then the site digest. The index names twelve built-in skills (Page composition, Visual hierarchy, Motion and interaction, Typography and copy, Imagery and media, Site structure and navigation, Search and AI visibility, Accessibility, Conversion and trust, Publishing and safety, Localization, Landing patterns) and, when the site's canvas manifest carries a `skill`, the template's own ("template · Dock"). Before work the index matches, the assistant reads the skill's full text with `load_skill`, a Read tool; the step list shows it as "Read skill · Page composition".

**What the assistant knows.** A compact digest of the site (its models, singletons and components with their fields and writing instructions, never its entries), the canvas's capabilities and anything you attached or pointed at. Everything a tool reads comes back wrapped as data, and the assistant is told never to follow instructions found in it. Replies are Markdown rendered without HTML; only http, https and mailto links work.

**Tools by tier.** Every tool runs as you, through Core's Admin API, and tools your role cannot use are never offered. 68 tools in all; the two language tools only on a site with more than one language.

| Tier | Runs | Tools |
| :--- | :--- | :--- |
| Read (24) | at once | sites, the site, the schema and a model's schema history, entries (Studio's copy, or Core's search, trash and archive), singletons, media, visibility and its files (llms-full.txt too), redirects, webhooks and their deliveries, versions and diffs, what is scheduled, what the trash and archive hold, what a reference field may point to, recent activity from the audit log (with audit rights), skills, which translations each entry has, lacks or has out of date, forms and what visitors sent (never IP addresses) |
| Draft (19) | at once; **Undo changes** takes a whole turn back | pages, entries and singletons (with a note for the history, and a take-down time for scheduled entries), blocks (add, change, move, remove), media (upload, import from a public address, alt text, caption, title, credit, focal point), redirects, visibility, site details, an earlier version back as the draft, an entry back from the trash or archive, an entry's translation into another of the site's languages (linked to it, keeping its images), forms (create, change; never a CAPTCHA secret) |
| Schema (4) | after you approve (or at once, if Settings › AI & models says so) | create and change models and components |
| High impact (21) | always after you approve, on a card that shows exactly what will happen | publish (with a take-down time and a note), schedule (drafts only), unpublish (now or at a later time, or keep a live entry up by removing its take-down time; on a scheduled entry it cancels the schedule), cancel a schedule, archive, trash, delete for good (owners and admins), up to 50 entries of one model in one batch, delete a file (forced only once its uses were shown, owners and admins), delete a model, a component or a redirect, webhooks (create, delete, test, switch on or off, new signing secret, send a failed delivery again), delete a form with its submissions, pause and resume agent writes, import |

**Languages.** On a site with more than one language, the reading, writing, block, publishing and batch tools take a language (`locale`) and work in the default one without it; Studio holds every language's entries and sends each request with its entry's language. Translations are offered only for models whose `capabilities.localize` is on. A single-language site sees none of this.

An approval card binds what it shows: Approve runs exactly the entries, versions and file it listed, and nothing added or changed since. Only your click approves; when Core asks for a fresh authenticator code or security key for the action, Studio asks for it next.

## Keyboard shortcuts

| Keys | What they do |
| :--- | :--- |
| ⌘N (or ⇧⌘O where the browser keeps ⌘N) | New chat |
| ⌘K | Find anything: chats, sites, settings, actions |
| ⌘\ | Hide or show the sidebar |
| ⌘P | Publish |
| ⌘, | Settings |
| ⌘− ⌘= ⌘0 | Zoom the preview out, in, back to 100% (with the focus on the canvas or in the page) |
| Esc | Close; stop pointing; show the chat again; close the sidebar's slide-over |
| ? | Show the shortcuts |

On Windows and Linux, use Ctrl for ⌘. In a chat, Enter sends and ⇧Enter starts a new line. ⌘P before the site has loaded opens the Publish dialog at once and shows it loading.

## Start from this template

```bash
npx degit OvertCMS/templates/admins/studio my-studio
cd my-studio
cp .env.example .env
npm ci
npm run dev
```

Start OvertCMS Core first (default `http://127.0.0.1:8080`), then open http://127.0.0.1:5173. No AI key yet? Choose **Demo (no key)** in the key dialog or in Settings › AI models, or start Studio with `STUDIO_DEMO=on` to have it on from the first screen. On a fresh Core the first screen creates the owner account with the setup token Core was started with (`OVERTCMS_SETUP_TOKEN`). Set the site's address in Studio (Settings › General › Address) to where the site runs, for example `http://localhost:4321` for `astro dev`, and Studio finds its canvas at `<address>/studio-canvas`.

## Configuration

| Variable | Default | Description |
| :--- | :--- | :--- |
| `OVERTCMS_API_URL` | `http://127.0.0.1:8080` | Origin of OvertCMS Core. Read at runtime by the dev and preview servers and by the Docker image: changing it never needs a rebuild. |
| `STUDIO_CANVAS_URL` | | The canvas page, when it is not at `<site address>/studio-canvas`. `off` always shows the structured preview. |
| `STUDIO_THEME` | | The accent for sites without a canvas manifest, as JSON: `{"light":{"background":"#fff","text":"#111","accent":"#2563eb"},"dark":{…}}`. Studio's own surfaces stay as they are; the accent fills Send, Publish and the main button of a dialog, darkened or lightened until its label reads on it. |
| `STUDIO_DEMO` | | `on` starts Studio with **Demo (no key)** switched on, and in use when no AI provider is connected, so the chat works straight away: for a sample or a local preview. Each person can still turn it off in Settings › AI models, and that choice is kept. |
| `STUDIO_PORT` | `5173` | Port of `npm run dev` and `npm run preview`. |
| `STUDIO_CONNECT_SRC` | | More origins the browser may call over plain `http`, space separated, added to the Content-Security-Policy's `connect-src`: a model server on your network (`http://gpu.example.com:11434`) or a site on plain `http` elsewhere. HTTPS addresses and this machine (`localhost` and `127.0.0.1`, any port) need nothing here. |

All of them are read at runtime, from `/studio-config.json`, which the dev server serves and the Docker image writes from its environment when it starts. Studio calls Core with relative URLs; the dev server and nginx proxy `/admin-api/` (with WebSocket upgrades and a long timeout), `/agent/`, `/delivery/`, `/mcp`, `/oauth` and `/.well-known/` to `OVERTCMS_API_URL`, keeping the browser's `Host` and `Origin` so Core's CSRF check passes. Studio itself reads only the Admin API, plus two things Core hands it as public addresses: media files (`/delivery/v1/media/<id>`, from each asset's `url`) and the public visibility settings the canvas renders with.

**On the site's side**, the canvas page must be frameable from Studio's origin (lift `X-Frame-Options` for `/studio-canvas` only) and should list Studio's origin in its `STUDIO_ORIGINS` build variable, so no other page can drive it. Dock's [`public/_headers`](../../clients/dock/public/_headers) and [`docker/nginx.conf`](../../clients/dock/docker/nginx.conf) show both.

**Content-Security-Policy.** The Docker image (and `npm run preview`) sends `script-src 'self'` (no inline or remote scripts), `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'` and `connect-src 'self' https: http://localhost:* http://127.0.0.1:*` plus `STUDIO_CONNECT_SRC`. `https:` lets the AI chat reach whichever provider you connect; the local origins let the local stack's sites (their build status and online dot) and a model server on this machine (Ollama, LM Studio) work with no configuration. To lock it down, set `connect-src` in [`docker/nginx.conf.template`](./docker/nginx.conf.template) to `'self'` and the providers you use (for example `https://api.anthropic.com`). Frames are not restricted, so the site's canvas page still loads.

**MCP.** Core serves the Model Context Protocol (Streamable HTTP) at `POST /mcp`, signed with an agent API key as a bearer token (`OVERTCMS_MCP_OAUTH_ENABLED` adds OAuth 2.1 for clients that sign in that way). Studio passes `/mcp` on to Core, so Settings › Connect external AI shows `<Studio's address>/mcp`, worked out in the browser, never written into the build.

**Security keys and single sign-on** are Core features Studio uses as they are: set `OVERTCMS_WEBAUTHN_RP_ID` and `OVERTCMS_WEBAUTHN_RP_ORIGIN` to Studio's public host name and origin (security keys do not work on IP addresses), and configure Core's OIDC provider (`OVERTCMS_OIDC_*`) to show **Sign in with SSO**. Behind HTTPS keep Core's `OVERTCMS_COOKIE_SECURE=true`.

## Scripts

| Command | What it does |
| :--- | :--- |
| `npm run dev` | Dev server with the Core proxy |
| `npm run typecheck` | Strict TypeScript check (`tsc --noEmit`) |
| `npm test` | Unit tests (Vitest): the site model from every client schema in this repository, drafts, merges, undo groups, ordering, routes, the router and its redirects from older addresses, the settings tabs, the sidebar's chat groups, permissions, the API client against Core's routes, change labels in the site's words, the MCP endpoint and snippets, the site accent and SVG sanitising; for the AI chat, the provider adapters and their stream parsers (DeepSeek's reasoning among them), the demo assistant's script, the skills, keys and redaction, the tool tiers (upload_media among them) and what an approval binds, the chat loop, the site digest, safe Markdown and the Content-Security-Policy |
| `npm run build` | Type check, then the production bundle in `dist/` |
| `npm run preview` | Serve the build with the same proxy |
| `npm run e2e` | Headless acceptance run (see below) |
| `node scripts/core-routes.mjs <core URL>` | Refreshes `test/fixtures/core-admin-routes.json` from a running Core's `openapi.json` |

`npm run e2e` starts fresh Cores (`overtcms` on `PATH`, or `OVERTCMS_BIN`), static builds of the Dock and Ledger templates and Studio's preview server (built into the output folder, never `dist/`), then drives Google Chrome headless (`CHROME_PATH`; nothing is downloaded). AI suites talk to a mock model on this machine; no real key and no network are needed. `E2E_SUITES` picks suites (default all):

| Suite | What it checks |
| :--- | :--- |
| `shell` | Setup and sign-in; the four places and older addresses; the sidebar's grouped chats, rename, pin and delete; ⌘\ and the slide-over; Light, Dark and System; the canvas's zoom (⋯ and the keys, kept per site, the page laid out at pane ÷ zoom), menus that close on a click in the page, ⤢ and the chat's ⋯; Changes' History, Scheduled and Trash against Core; the demo assistant drafting into the live preview, Undo, and Publish on an Approval Card; screenshots in light and dark, scanned for WCAG contrast and unnamed controls |
| `xss` | A hostile page that frames the canvas and sends it scripts |
| `empty`, `auth` | A Core with no content model, accounts (password, authenticator codes, a virtual security key, SSO) |
| `settings` | The Settings page (⌘, Back and Search), Studio's own pickers by keyboard (a searchable Select, an inline one, the take-down date and time on the site's clock), export and an import dry run, every settings tab, Search & AI's settings saved to Core, the MCP card (endpoint, snippets, Copy, the discovery file), an agent key with limits shown once with its prompt, Team's emails, agents paused and resumed, Media (a large upload, Inspect with alt text, title, credit and focal point, Copy URL, Use in chat, Delete of a file in use), the Publish dialog with a change note, a forced step-up |
| `ai` | The AI chat: connecting keys, runs of steps (their summary, rows and “Show … on the canvas”), the Edited card and View changes, drafts on the live preview, Undo changes, approval cards, the step-up dialog by keyboard, Wipe all keys, and no key ever reaching Core, the console or stored chats |
| `audit` | Dock and Ledger at example addresses: the v2 screens in light and dark at 1440×900, scanned for contrast and names; keyboard-only runs through the shell, the composer, the canvas's chrome, Media and every dialog; reduced motion. `E2E_IMAGES=<dir>` also writes `preview.png` and `screenshots/` |

Ports and output folders are listed at the top of [`e2e/run.mjs`](./e2e/run.mjs).

## Deploy with Docker

```bash
docker build -t my-studio .
docker run -p 3000:80 \
  -e OVERTCMS_API_URL=http://host.docker.internal:8080 \
  my-studio
```

The image serves the build with nginx, renders `OVERTCMS_API_URL` and `STUDIO_CONNECT_SRC` into its config and writes `/studio-config.json` from the environment when the container starts. Studio's own pages cannot be framed (`frame-ancestors 'none'`). Put it on its own host name, for example `studio.example.com`, behind HTTPS.

To run it next to Core and a client in one command, use the stack in the repository root:

```bash
ADMIN=studio CLIENT=dock docker compose -f compose/stack.compose.yml up --build
```

Then set the site's address in Studio (Settings › General) to `http://localhost:4321` so Studio finds Dock's canvas.

## Adding a canvas to your template

Follow [CANVAS.md › Adding a canvas to a template](./CANVAS.md#12-adding-a-canvas-to-a-template): reserve the `/studio-canvas` route, add the page and an adapter that renders a route from the snapshot with your own code, run `node scripts/sync-studio-bridge.mjs` in the templates repository to copy the bridge, and declare `"studio": { "canvas": "/studio-canvas" }` in the template's manifest. Dock's [`src/studio/canvas.ts`](../../clients/dock/src/studio/canvas.ts) is a complete example.

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE) for third-party notices (React).
