# Studio for the desktop

Studio ships as a desktop app first. It is the same Studio (`src/`), wrapped by Tauri 2 (`src-tauri/`). What changes is where the site's code lives and builds: in a folder on the person's computer, with the app's own Node. Content, media and versions stay in OvertCMS Core.

## How it fits together

```
window (WKWebView / WebView2 / WebKitGTK)
  └─ http://127.0.0.1:47821   the app's own server (src-tauri/src/server/)
       ├─ /  and assets         Studio's built interface, embedded in the app
       ├─ /studio-config.json   from the active connection (+ `desktop`)
       ├─ /admin-api /agent /delivery /mcp /oauth /.well-known   → the connection's Core (HTTP, SSE, WebSocket)
       ├─ /cloud-api/…          → OvertCMS Cloud's API, shown Studio's web origin
       ├─ /workspace-api/v1/…   the site folder: files, search, snapshots, builds (port of scripts/workspace-middleware.ts)
       └─ /desktop-api/v1/…     connections, folder picker, browser, Downloads, keychain,
                                the Canvas's views (canvas/…) and the dev server (dev/…)
  └─ http://127.0.0.1:47822   the site's latest build, sandboxed (when there is no dev server)
  └─ native browser views      the Canvas's tabs: one WKWebView each, laid over Studio's page
       └─ http://localhost:47830…   the site's `astro dev`, run by the app with its Node
```

The server reproduces the web deployment's single origin (nginx in front of Core), so Studio runs unchanged. The ports are remembered, so the page's storage persists.

- **Only the window can use it.** It answers to its own Host only (no DNS rebinding). Every API request needs the cookie the window gets at launch (random each launch, HttpOnly, SameSite=Strict). Changes and WebSockets must come from its own Origin.
- **Connections** are kept in `desktop.json`, in the app's settings folder. A connection is either a Core (with an optional site folder) or OvertCMS Cloud. Cookies are stored per connection under a prefix, so two Cores never share a session.
- **Builds** run `astro build` with the bundled Node (`binaries/node-<target>`, copied by `scripts/desktop-node.mjs`). They use a scrubbed environment, one at a time, with the same output checks as the managed workspace, and swap into `.preview-dist`. A warm build of a template takes about 0.7 s.
- **Undo snapshots** are kept in a Git history the app owns (`snapshots/<id>.git` in its settings folder) with the site folder as the work tree. A folder that is the person's own repository is never committed to.
- **AI keys** go to the system keychain (`secrets/ai-keys`). "Session only" keys stay in memory.
- **Links** that leave Studio open in the person's browser. Downloads go to Downloads and are shown in the Finder.
- **The Canvas is a real browser.** Each tab is a native browser view (`src-tauri/src/canvas.rs`, at most 8) with its own history, laid over the `.stage` Studio keeps for it (`src/ai/ui/NativeCanvas.tsx`). The views share a profile of their own and get no access to the app. Studio draws a snapshot in the view's place while one of its menus or dialogs would overlap it.
  - **Tabs are all alike.** Each is titled by its page, any can close (the last one closes the Canvas, as a browser's window does), and + or ⌘T opens an empty New tab listing the site's pages and files. The first tab is the one the chat and the AI's tools show pages in; it comes back when they show one.
  - **The address bar is an input.** It shows the page's address (`localhost:47830/writing`); typed, it takes a path (`/writing`), a page's name, a site file (`/llms.txt` opens Files) or any web address (`example.com`). ⌘L focuses it.
  - **Live changes.** When the site's folder is here, the app runs `astro dev` (`src-tauri/src/server/devserver.rs`, ports from 47830) and the tabs load from it: a change to the code shows in about a second, without a rebuild. A failed start shows its log with Restart and Ask to fix it; Show the last build falls back to the static build.
  - **Tools for the AI.** `src/ai/tools/browser.ts`: screenshot, page outline with refs and source files, click, type, press, scroll, hover, navigate, wait, console, network, eval, device, dev-server logs. A script in each page (`src-tauri/src/canvas.js`) does the reading and acting, and Point to ask.
  - **+ opens Browser (B) or Admin (A).** Admin opens the site's admin in a tab of its own (`src/lib/admin.ts`). On Cloud it is a one-time signed link (`POST /v1/orgs/{org}/projects/{project}/admin-sso`), so it opens signed in. For a Core here it is the address saved on the connection (`adminUrl` in `desktop.json`), else `/admin` beside Core if that serves a page, else Studio asks once and saves it. The admin's own sign-in then keeps it signed in (the tabs keep their cookies).
- **macOS window:** the title bar is Studio's own 40px heads (`data-tauri-drag-region="deep"`), with the traffic lights in the sidebar's head.

## Signing in to Cloud with Google or GitHub

The sign-in screens offer Continue with Google, Continue with GitHub, then email. On the web they use the managed API's redirect flow. The app uses a loopback return address with PKCE (RFC 8252), so no deep link is needed:

1. Studio asks the app to start (`POST /desktop-api/v1/cloud-auth/start {provider}`). The app makes `state` and a PKCE verifier, and opens the person's browser at `{cloud}/v1/auth/oauth/{provider}/start?mode=redirect&client=desktop&redirect_uri=http://127.0.0.1:{port}/__desktop/oauth&state=…&code_challenge=…&code_challenge_method=S256`.
2. Cloud signs the person in and redirects to `redirect_uri?code=…&state=…` (or `?error=…`). The app checks `state`, keeps the code, shows "You can close this tab" and brings its window forward.
3. Studio collects it (`GET /desktop-api/v1/cloud-auth/result`, once) and exchanges it: `POST {cloud}/v1/auth/oauth/desktop/exchange {code, codeVerifier, redirectUri}` → `{accessToken, user}` plus the refresh cookie, as `/v1/auth/login` answers.

**Cloud's part (not built yet):** accept `client=desktop` with a `redirect_uri` on `http://127.0.0.1:<any port>/__desktop/oauth` only; bind the code to the challenge and redirect URI, for one use within a few minutes; add the exchange endpoint; and say so in `GET /v1/auth/oauth/providers` with `"desktop": {"loopback": true}`. Until that flag is there, the app says Google and GitHub sign-in from the app is not switched on yet and offers email.

## Going live from this computer (sync with Cloud)

A site whose code and Core are here can go live on OvertCMS Cloud, then keep syncing, from the Canvas's Go live pill or Settings → General → OvertCMS Cloud (`src/desktop/CloudSync.tsx`). Cloud is reached through the saved Cloud connection (`/cloud-api`; a Cloud connection is added, not activated, if there is none), so one Cloud sign-in serves every local site.

- **Link.** The person picks a running project and a new site (`POST /v1/studio/projects/{id}/sites`, blank) or one already there. The link is kept per connection in `links/<connection-id>.json` in the app's settings folder: project, site, live address, last sync, and the base (each file's SHA-256 at the last sync).
- **Compare.** Like Git, three ways: this folder's files (`GET /workspace-api/v1/sync/manifest`), Cloud's (its export zip, unpacked by the app: `POST /workspace-api/v1/sync/remote`), and the base (`src/lib/sync/plan.ts`). A file changed on one side moves; one changed on both waits for the person to choose. On the first sync this computer's version wins. Only `src/` and `public/` sync, within Cloud's limits (256 KiB a file, 300 files, 10 MiB, its file types). The rest stays as it is on each side and is listed.
- **Sync.** Files go up three at a time (`PUT …/workspace/file`, `DELETE …/workspace/file`). Files coming here are written together as one Undo snapshot (`POST /workspace-api/v1/sync/pull`). With "Send the content too", the Core's portable export is checked on Cloud's Core with a dry run, then imported. "Sync and go live" then builds and publishes (`POST …/workspace/build {mode:"publish"}`).
- **Cloud's part (not built yet):** `GET /v1/studio/capabilities` → `{workspaceRawUpload, mediaSync}`; `PUT /v1/studio/projects/{id}/workspace/raw?site=&path=` (binary files: images, fonts, which `PUT …/file` cannot carry); and media files with the content import (today the records go, not the files). Until then, binary files wait and are listed as not sent.

## AI through the person's own accounts

Settings → AI models and Connect AI list the coding agents signed in on this computer first, then API keys (`src/ai/agents.ts`, `src-tauri/src/server/agents.rs`, after T3 Code's model). The agents are Claude Code, Codex, Antigravity, Gemini CLI, OpenCode, GitHub Copilot CLI and Kiro. For each, the app finds its program on the login shell's PATH and asks it passively whether someone is signed in (`claude auth status --json`, `codex login status`, `kiro-cli whoami`, or the agent's credentials file). Sign in runs the agent's own sign-in: in the browser for Claude Code (`claude auth login`) and Codex (`codex login`), or in Terminal for the others. The account stays the agent's; Studio never reads or stores a token.

**Next (not built yet): chatting through them.** `GET /desktop-api/v1/agents` answers `"chat": false` until it is, and the Use buttons say so. The plan is a provider in `src/ai/providers` per agent, driven by the app. Claude Code: the Agent SDK (`query()` with `cwd` set to the site's folder). Codex: `codex app-server` (JSON-RPC over stdio: `thread/start`, `turn/start`, approvals). The others: ACP (`gemini --experimental-acp`, `agy acp`, `kiro-cli acp`) or OpenCode's `opencode serve`. Studio's own tools would reach the agent as an MCP server, so it edits content as well as code.

## Testing the debug build

`OVERTCMS_STUDIO_TEST_NO_BROWSER=1` (debug builds only) makes the Cloud sign-in return its address instead of opening a browser, so a test can follow it. `POST /desktop-api/v1/debug/eval` runs JavaScript in Studio's page. Neither exists in a release build.

## Build

```bash
npm install
npm run desktop:build      # → src-tauri/target/release/bundle/{macos,dmg}
```

Installing a new build: replace `/Applications/OvertCMS Studio.app`, then move the build outputs' copies (`target/*/bundle/macos/*.app`) to the Trash and unregister them (`lsregister -u`), so only the installed app shows in Launchpad and Open With.

`npm run desktop:dev` runs a development build. It prints its address with the launch token, so you can test the server with curl.

## Not done yet (next)

- **Cloud's side of the above:** the desktop OAuth exchange, capabilities, raw upload and media sync. Core single sign-on in the app could use the same loopback.
- **Cloud sites' code on this computer.** A Cloud connection still edits and builds remotely. The sync above works from a local site; the reverse (start from a Cloud site, clone it here) can reuse it.
- **Chatting through the person's AI accounts** (above).
- **Installing a site's packages.** A folder without `node_modules` gets a clear message ("run npm install once"). The app should run the bundled npm itself.
- **Git.** The app uses the system's `git`, which comes with Xcode's tools on macOS. A bundled git (or gix) would remove that dependency.
- **Windows and Linux builds**, code signing and notarization (Apple Developer ID, Windows signing), and the updater (`tauri-plugin-updater`).
- **The Canvas outside macOS.** The native views use WKWebView calls (`src-tauri/src/webkit.rs`); Windows and Linux keep the framed preview until theirs are written.
