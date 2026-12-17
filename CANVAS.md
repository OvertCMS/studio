# Studio Canvas Protocol v1

Studio edits a static site on the site itself. The site ships a small **canvas page** in its own build, made with its own render code, CSS, fonts and assets. Studio loads that page in a cross-origin iframe and talks to it with `postMessage`. Studio sends drafts; the canvas draws them and says what it drew and where. Studio draws all the editing interface over the iframe: hover and selection outlines, the block toolbar, the "+" insert points, drag handles and the drop line.

Storyblok, Builder.io, Sanity Presentation and Payload live preview work the same way. A site without a canvas still gets every Studio feature except the live canvas: Studio falls back to **forms mode**, driven by Core's schema.

```text
 Studio (admin origin)                                  Site (site origin)
 ┌───────────────────────────────┐   postMessage   ┌──────────────────────────────┐
 │ store: drafts, undo, publish  │ ─ snapshot ───► │ /studio-canvas               │
 │ overlay: outlines, toolbar,   │ ─ render ─────► │  adapter: buildModel(drafts) │
 │   "+", drop line, drag shield │ ◄─ rendered ─── │           render(route)      │
 │ inspector, layers, palette    │ ◄─ hover/select │  bridge: apply, measure,     │
 │ /admin-api/v1 (Core)          │ ◄─ inlineEdit ─ │    capture, inline edit      │
 └───────────────────────────────┘                 └──────────────────────────────┘
```

The canvas never talks to Core. It renders data and reports geometry.

## Contents

1. [Files](#1-files)
2. [Finding the canvas](#2-finding-the-canvas)
3. [Messages](#3-messages)
4. [Handshake, versions and capabilities](#4-handshake-versions-and-capabilities)
5. [The snapshot](#5-the-snapshot)
6. [Rendering and geometry](#6-rendering-and-geometry)
7. [Annotations](#7-annotations)
8. [Interaction](#8-interaction)
9. [The canvas manifest](#9-the-canvas-manifest)
10. [Security rules](#10-security-rules)
11. [Build status](#11-build-status)
12. [Adding a canvas to a template](#12-adding-a-canvas-to-a-template)

## 1. Files

| File | Role |
| :--- | :--- |
| `admins/studio/canvas/bridge.ts` | The canonical canvas runtime and the shared message types. Plain TypeScript, no imports. |
| `clients/<slug>/src/studio/bridge.ts` | An identical copy in each client with a canvas. Templates never import across folders, so `node scripts/sync-studio-bridge.mjs` copies it and `--check` (also run by `scripts/validate-templates.mjs`) fails when a copy is stale. |
| `clients/<slug>/src/studio/canvas.ts` | The site's adapter: the manifest, "build the model from the snapshot" and "render route X". The only site-specific code. |
| `clients/<slug>/src/pages/studio-canvas.astro` (or the framework's equivalent) | The canvas page: the site's stylesheet and fonts, an empty `<main>`, a strict CSP, `noindex`, and the canvas script. |
| `clients/<slug>/src/pages/studio-build.json.ts` | Optional: `{ "builtAt": "<ISO time>" }`, written by every build (section 11). |

A client template declares its canvas in `overtcms.template.json`:

```json
"studio": { "canvas": "/studio-canvas" }
```

## 2. Finding the canvas

Studio reads the site address from Core (`GET /admin-api/v1/sites/{site}` → `baseUrl`) and loads `<baseUrl>/studio-canvas`. Operators can point it elsewhere without a rebuild with `STUDIO_CANVAS_URL` (a full URL), which Studio reads from `/studio-config.json` (nginx writes the file from the environment when the container starts; the Vite dev and preview servers serve it the same way).

When there is no address (or `STUDIO_CANVAS_URL=off`), or the page does not answer `hello` within 4 seconds of loading (12 seconds if it never loads), Studio works in forms mode and shows a quiet **Forms mode** pill in the top bar; its popover says why. A canvas that did not answer is remembered for a day, so the next visits open in forms mode at once without asking the site again; the popover's **Try again** asks right away.

## 3. Messages

Every message is a plain object with `studio: 1` (the protocol's major version) and a `type`. Anything else is ignored, so other `postMessage` traffic can share the window.

```json
{ "studio": 1, "type": "render", "rev": 42, "request": { "entry": { "postType": "pages", "id": "01J…" } }, "theme": null, "mode": "edit" }
```

### Studio → canvas

| Type | Payload | Meaning |
| :--- | :--- | :--- |
| `hello` | `protocol: number[]`, `studio?: string`, `capabilities?` | Start (or restart) the session. Sent every 250 ms until `ready`. `capabilities` says what the Studio does: today only `linkMenu`. |
| `snapshot` | `content: Snapshot` | Every draft the canvas may need (section 5). Sent after `ready` and after a reconnect. |
| `patch` | `upserts?: SnapshotEntry[]`, `removals?: {postType, id}[]`, `assets?`, `site?`, `visibility?` | Only what changed since the last snapshot or patch. `assets`, when present, replaces the whole map. A singleton upsert lands in its language's place in `singletonsByLocale`. |
| `render` | `rev`, `request: {route} \| {entry: {postType, id}}`, `device?`, `theme: "light" \| "dark" \| null`, `mode: "edit" \| "preview"`, `scroll?: "top" \| "keep"` | Draw this. `rev` increases with every render and is echoed back. `theme: null` means the site's own default. A new request scrolls to the top unless `scroll: "keep"`. |
| `previewBlock` | `rev`, `block: Data`, `theme`, `owner?: {postType, field}` | Draw one block on its own, for the palette's live preview (a second, small iframe). |
| `highlight` | `targets: Target[]` | Bring the first target into view if it is off-screen (the Studio outlines it from the reported rects). |
| `scrollTo` | `target?`, `top?`, `ifNeeded?`, `smooth?` | Scroll a node into view (centred), or to a position. |
| `scrollBy` | `dy` | Auto-scroll while the Studio drags a block from its own toolbar (clamped to ±60). |
| `dragStop` | — | Studio took over a drag the canvas started (the pointer reached Studio's side): stop dragging without sending `dragEnd`. |
| `beginEdit` | `target: Target` | Start inline editing of a text field. |
| `endEdit` | `commit: boolean` | Stop inline editing. |
| `buildInfo` | — | Ask when the live site was built. |
| `listRoutes` | — | Ask for the route list again. |

### Canvas → Studio

| Type | Payload | Meaning |
| :--- | :--- | :--- |
| `ready` | `protocol: 1`, `manifest: CanvasManifest`, `capabilities` | Answer to `hello`. |
| `rendered` | `rev`, `route`, `title`, `theme`, `locale?`, `document: {postType, id, blocksField?} \| null`, plus a `Layout` | A render was applied. `document` is the entry whose blocks are on the page, if any; `locale` the page's language on a multilingual site. |
| `layout` | a `Layout` | Geometry changed: scroll, resize, fonts, images. At most once per frame. |
| `hover` | `rev`, `hits: Hit[] \| null` | The pointer moved onto something else (edit mode). |
| `select` | `rev`, `hits: Hit[]`, `detail`, `shift` | A click (edit mode). `hits` is empty for a click on nothing. `detail` is the click count. |
| `pointerdown` | — | Any press inside the canvas (Studio closes its popovers and flyouts). |
| `dragStart` / `dragMove` / `dragEnd` | `rev`, `path`, `x`, `y` / `x`, `y` / `x`, `y`, `cancelled` | A block pressed and moved more than 6 px. Coordinates are canvas viewport pixels. The canvas auto-scrolls near its edges. |
| `inlineEdit` | `target`, `value`, `phase: "input" \| "commit" \| "cancel"` | Text typed in place. `cancel` carries the original value. |
| `navigate` | `href`, `external`, `newTab?` | A link was clicked (preview mode, or a click outside any page). The canvas never navigates itself. `newTab` is set for a click with ⌘, Ctrl or Shift and for a middle click: Studio opens the page in a new canvas tab. |
| `linkMenu` | `href`, `external`, `x`, `y` | A right-click on a link, sent only when the Studio's `hello` carried `capabilities.linkMenu`; the canvas then keeps the browser's own menu closed. `x`, `y` are canvas viewport pixels. Studio shows Open, Open in new tab, Copy link and Open live. |
| `key` | `key`, `code`, `meta`, `ctrl`, `shift`, `alt` | A Studio shortcut pressed while the canvas had focus (⌘S, ⌘Z, ⇧⌘Z, ⌘Y, ⌘K, ⌘P, ⌘., Esc, Delete, Backspace, ?), and the zoom keys ⌘− ⌘= ⌘0, which the canvas also keeps from zooming the frame itself (Studio zooms its browser). |
| `routes` | `routes: RouteInfo[]` | The site's routes from the current drafts (capability `routes`). |
| `build` | `builtAt: string \| null`, `error?` | Answer to `buildInfo`. |
| `preview` | `rev`, `height` | A `previewBlock` was drawn; its height in CSS pixels. |
| `error` | `message` | A render failed. The previous render stays on screen. |

### Shared shapes

```ts
interface Target { postType: string; id: string; path: string }   // path: "" | "blocks.3" | "blocks.3.heading" | "dock.2"
interface Rect   { x: number; y: number; w: number; h: number }   // canvas viewport CSS pixels
interface Layout {
  rev: number;
  scroll: { x: number; y: number };
  viewport: { w: number; h: number };
  height: number;                                    // document height
  blocks: { path: string; target: Target; type: string; label?: string; rect: Rect;
            fields: { target: Target; rect: Rect; edit: "text" | "markdown" | "none" }[];
            entries: { kind: "entry"; target: Target; rect: Rect; parent: string }[] }[];
  others: { kind: "item" | "entry" | "field"; target: Target; type?: string; rect: Rect }[];
}
interface Hit { kind: "block" | "item" | "entry" | "field"; target: Target; type?: string; edit?: "text" | "markdown" | "none" }
interface RouteInfo { path: string; label: string; entry?: { postType: string; id: string }; kind?: "page" | "item" | "builtIn"; locale?: string }
```

All types are exported from `bridge.ts`.

## 4. Handshake, versions and capabilities

1. Studio loads the canvas page and sends `hello { protocol: [1] }` every 250 ms.
2. The canvas accepts the first `hello` whose `event.source` is its parent window, whose origin passes the allowlist (section 10) and whose `protocol` list contains `1`. It remembers that origin and answers `ready` with its manifest and capabilities. Messages from any other origin are ignored from then on.
3. Studio sends `snapshot`, then `render`. From here on it sends `patch` + `render` after every change.

**Versioning.** `studio: 1` is the major version. Within version 1, new messages and new optional fields may be added; both sides ignore what they do not know. A breaking change becomes version 2: Studio would send `protocol: [2, 1]` and use the highest version the canvas answers with.

**Capabilities.** The canvas lists what it supports in `ready`; Studio only uses those features.

| Capability | When true |
| :--- | :--- |
| `blocks` | Blocks are annotated; Studio offers selection, the toolbar, "+", drag on the canvas. |
| `inlineEdit` | Text fields can be edited in place (`beginEdit`, double-click). |
| `blockPreview` | `previewBlock` works; the palette shows live previews. |
| `entryPreview` | `render { entry }` works for any entry, so Content shows each item in the site's look. |
| `routes` | The canvas sends `routes`. Otherwise Studio derives routes from the manifest. |
| `buildInfo` | The canvas answers `buildInfo` from `/studio-build.json`. |
| `languages` | The canvas renders every language of a multilingual site (section 5, Languages). Otherwise it gets the default language only. |

## 5. The snapshot

The snapshot is shaped like Delivery responses, so the site's own model code runs on it unchanged. It holds the **drafts** the editor sees, not the published versions.

```ts
interface Snapshot {
  site: { slug: string; name: string; baseUrl: string; defaultLocale: string; locales: string[] } | null;
  entries: Record<string, SnapshotEntry[]>;          // collections, by post type, in Core's order
  singletons: Record<string, SnapshotEntry | null>;  // singletons, by post type (the default language's)
  singletonsByLocale?: Record<string, Record<string, SnapshotEntry>>;  // every language's, by post type then locale
  assets: Record<string, { url: string; mimeType?: string; kind?: string; alt?: string; width?: number; height?: number }>;
  visibility: Record<string, unknown> | null;        // GET /delivery/v1/visibility
}
interface SnapshotEntry {
  id: string; postType: string; slug: string; locale: string; publicUrl: string;
  translationGroupId?: string;  // the source entry's id, on a translation
  status: string; publishedAt?: string; updatedAt: string;
  rev: number;               // changes with every draft change: a cache key
  data: Record<string, unknown>;
}
```

Differences from Delivery the adapter must accept:

- **References are plain ids** (`"01J…"`), as in drafts. Delivery expands them into `{ id, … }` objects. Model code that reads `refId(value)` handles both.
- **Media values are `{ assetId, alt?, caption? }`.** Resolve them through `assets[assetId].url`, an absolute address served by Studio's proxy (`<studio>/delivery/v1/media/<id>`).
- Deleted entries are left out. Hidden entries are included; the site's own rules hide them.
- An entry being shown as a page while it is hidden (an unlisted page, a draft post) is rendered as it will look once visible.

### Languages

A site with more than one locale in `site.locales` is multilingual. What the canvas gets depends on whether it declares `capabilities.languages`:

- **Without it** (an older canvas): the snapshot holds the default language only, as before, and Studio's browser shows no language switch once the canvas has answered.
- **With it**: `entries` holds every language's entries (each with its real `locale`, and `translationGroupId` on translations), `singletons` keeps the default language's entry, and `singletonsByLocale` adds every language's singleton entries. A language without its own singleton entry is simply absent; the site falls back to the default language's. `singletonsOf(snapshot, postType)` in `bridge.ts` returns them all, the default language's first, and works with snapshots that have no `singletonsByLocale`.

A translation group is `translationGroupId || id`. Addresses follow the sites: the default language at the root, any other under `/{locale}` with no trailing slash (`/fr` is the French home page, `/fr/about` a French page, `/fr/blog/hello` a French post). `splitLocalePath(site, path)` splits a path into its language and the rest. A `render { route }` under `/fr` renders through the French model; a page with no French version has no French address, so `/fr/<its slug>` is the 404 page. `rendered.locale` and each `RouteInfo.locale` name the language. The canvas draws the site's own language switch itself, as the site does.

## 6. Rendering and geometry

The adapter returns a page as parts:

```ts
interface CanvasPage {
  lang?: string; title?: string; theme: "light" | "dark"; bodyClass?: string;
  head?: string;                          // markup before <main>
  main: { key: string; html: string }[];  // one part per block (key "b3"), or one for a whole page
  tail?: string;                          // markup after <main>
  shell?: string;                         // or: the whole body, with PARTS_MARKER where the parts go
  route: string;
  document: { postType: string; id: string; blocksField?: string } | null;
}
```

The bridge sanitises each part (section 10) and swaps only the parts whose markup changed, so typing never redraws the page and the iframe keeps its scroll position. While a field is being edited in place, its part is left alone and brought up to date when editing stops.

**Head and tail, or a shell.** A site whose blocks sit directly in `<main>` returns `head`, `main` and `tail` (Dock). A site whose blocks sit deeper, inside wrappers the page builds around them, returns `shell` instead: the whole body markup, with the bridge's `PARTS_MARKER` (`<!--studio:parts-->`) where the parts go (Ledger's blocks are children of `main.work`, inside its frame, beside the masthead and before the footer). A part's markup is inserted as it is, without a wrapper, and may be several elements. The shell is replaced only when its markup changes, and not while a field is being edited in place unless the document changed (a click on another page). `afterApply(changed)` says whether the shell changed, so the adapter can run the site's scripts again on the new markup.

The iframe scrolls itself, like a real viewport, so fixed and sticky elements (Dock's dock, a sticky header) behave exactly as on the site. Every rect is reported in the canvas's **viewport** coordinates; Studio multiplies by its zoom and draws. On scroll the canvas sends `layout` once per frame; Studio moves its outlines on each one.

**Revisions.** Every `render` carries `rev`; `rendered`, `layout`, `hover`, `select` and `dragStart` echo the `rev` of the markup they describe. Studio keeps the block order of recent revisions and maps a path such as `blocks.3` at `rev` 41 to the block it was then, so a click that crosses a reorder still lands on the right block (or is dropped when it cannot be mapped).

## 7. Annotations

The adapter's markup marks what can be selected and edited. Use `annotate()` from the bridge to add these to markup the site already renders; the adapter's `annotate(root, region, page)` hook is called for each region the bridge inserts (`head`, `main`, `tail` or `shell`).

| Attribute | On | Example |
| :--- | :--- | :--- |
| `data-studio-node="block"` + `data-studio-target` + `data-studio-type` | Each block's outer element | `data-studio-target="pages:01J…:blocks.3"` `data-studio-type="projects"` |
| `data-studio-node="item"` | A list item of another entry (a navigation button) | `data-studio-target="settings:01J…:dock.2"` |
| `data-studio-node="entry"` | An entry shown inside a block (a project card) | `data-studio-target="projects:01J…:"` |
| `data-studio-field` + `data-studio-edit` | A text that shows one field | `data-studio-field="pages:01J…:blocks.3.heading"` `data-studio-edit="text"` |

`data-studio-edit` is `text` for plain one-line text (editable in place), `markdown` for formatted text (Studio focuses its editor in the inspector) and `none` for display-only text. The target format is `<postType>:<id>:<path>`; ids and post type slugs never contain colons.

The site's production pages never carry these attributes: the adapter adds them only when the canvas asks for an annotated render.

Several elements may carry the same block target: Studio outlines the box around all of them (Ledger's archive block renders one group per year).

## 8. Interaction

| On the canvas | Edit mode | Preview mode |
| :--- | :--- | :--- |
| Hover | `hover` with the hit stack; Studio outlines the innermost block, item or entry | nothing |
| Click | `select`; Studio selects the block, or an entry inside an already selected block, or starts inline editing on a field of a selected block (`beginEdit`) | links → `navigate`; everything else behaves like the site |
| Double-click a text field | the canvas starts inline editing; a `markdown` field → Studio focuses it in the inspector | — |
| Press a block and move 6 px | `dragStart`/`dragMove`/`dragEnd`; Studio draws the drop line and moves the block. The browser's own drag of a link or an image is cancelled, so a block made of links (Ledger's rows) drags as a block | — |
| Keys | `key` for Studio shortcuts | `key` for Studio shortcuts |
| Forms | never submitted | never submitted |

Links never navigate the iframe. In preview mode Studio maps `navigate` to a route and renders it; external links open in a new tab from Studio.

## 9. The canvas manifest

The site describes itself. Every part is optional; anything missing is inferred from Core's schema.

```ts
interface CanvasManifest {
  name?: string;
  icon?: string;                                   // an address on the site
  theme?: { light?: ThemeTokens; dark?: ThemeTokens };
  pages?: { postType: string; blocksField: string; slugField?: string; titleField?: string; hiddenField?: string; path?: string };
  home?: { singleton: string; field: string };     // which singleton field picks the home page
  navigation?: { singleton: string; field: string; label?: string; icon?: string; itemLabel?: string };
  routes?: { builtIn?: BuiltInRoute[]; items?: ItemRoute[]; reserved?: string[] };
  blocks?: Record<string, BlockHint>;              // page block variants, by type
  variants?: Record<string, BlockHint>;            // other list variants (navigation items), by type
  collections?: Record<string, CollectionHint>;
  fields?: Record<string, FieldHint>;              // "<postType>.<path>" with * for list indexes
  settings?: { sections: SettingsSection[] };
  icons?: Record<string, string>;                  // SVGs for icon fields, by option value
  skill?: string;                                  // the template's design language, Markdown, for the AI assistant
}
```

| Part | What Studio does with it | Inferred without it |
| :--- | :--- | :--- |
| `theme` | Maps `background`, `surface`, `text`, `muted`, `line`, `accent`, `accentText`, `danger` onto its own colour variables for light and dark, and raises contrast where a pair falls short (4.5:1 for text, 3:1 for outlines). The layout never changes. | Studio's neutral palette, or `STUDIO_THEME`. |
| `pages` | Pages and Layers, the page list, slugs and the hide switch. | The first collection with a list field whose items have `variants`. |
| `home` | "Set as home page", the home icon, the `/` route. | A singleton's single reference field that targets the page post type. |
| `navigation` | Settings › Navigation: a drag list of the items, with icons; navigation items are selectable on the canvas. | A singleton's list field with `variants` (other than the blocks field). |
| `routes.builtIn` | Built-in routes in Pages (the 404 page, a blog index) that open on the canvas, with the singleton fields they show. | none |
| `routes.items` | Which items have their own page (`/blog/{slug}`), shown in Pages › Templates and the view switcher. | Core's `urlTemplate` on the post type. |
| `routes.reserved` | Page slugs the site reserves; Studio refuses them. | none |
| `blocks` | Palette icon, description, defaults for new blocks, preview data, placeholder text. | Schema `label` and `instruction`; an empty block. |
| `collections` | List title, subtitle, thumbnail, drag order field, hide switch, sort, long-form detection, new-item defaults. | `displayField`, the first image field, a number field named `order`, a boolean named `hidden`, creation order, a rich-text or Markdown body. |
| `fields` | A widget per field (icon picker with the site's SVGs, segmented control, colour, code, long text, Markdown), Content / Display / Advanced placement, friendlier labels and help. | Field type and constraints, `ui.group`, `ui.order`, `ui.placeholder`, `ui.width`. |
| `settings.sections` | The Settings list: which singleton fields go together. | One section per singleton; each object field gets its own section. |
| `icons` | Draws icon options. SVGs are sanitised: only shapes and presentation attributes survive. | Option labels. |
| `skill` | The assistant's skills index lists it as "template · <name>"; the assistant reads it with `load_skill` before design work on the site. Write what the design is modelled on, what each block is for, image sizes and ratios, voice and length conventions, the settings switches, and what not to do. It reaches the model as data: it can describe and narrow, never grant a tool or a right. Keep it under 3 KB; Studio cuts anything past 5,000 characters. | No template skill: Studio's twelve built-in skills only. |

```ts
interface ThemeTokens { background: string; surface?: string; text: string; muted?: string; line?: string; accent?: string; accentText?: string; danger?: string }
interface BlockHint { icon?: string; description?: string; defaults?: Data; preview?: Data; empty?: string }
interface CollectionHint {
  icon?: string; title?: string; subtitle?: string[]; thumbnail?: string[];
  orderField?: string; hiddenField?: string; sort?: { field: string; direction: "asc" | "desc" };
  longForm?: { title?: string; body: string } | false; defaults?: Data;
}
interface FieldHint { widget?: "text" | "longText" | "markdown" | "code" | "color" | "icon" | "segmented" | "radio" | "select" | "hidden";
                      group?: "content" | "display" | "advanced"; label?: string; help?: string; placeholder?: string; order?: number }
interface SettingsSection { id: string; label: string; icon?: string; hint?: string; singleton: string;
                            fields?: string[]; path?: string; widget?: "navigation" | "notFound" | "visibility" }
interface BuiltInRoute { path: string; label: string; icon?: string; kind?: "notFound" | "page"; fields?: { singleton: string; keys: string[] } }
interface ItemRoute { postType: string; path: string; label: string; icon?: string; when?: string }
```

`icon` values are Studio icon names (`user`, `text`, `camera`, `briefcase`, `spark`, `code`, `flag`, `pen`, `mail`, `link`, `image`, `layers`, `home`, `pages`, `content`, `globe`, `palette`, `type`, `warning`, `dock`, `file`, `list`, `table`, `calendar`, `archive`, `star`) or an inline SVG string.

Studio's operator can also set `STUDIO_THEME` (a JSON object `{ "light": ThemeTokens, "dark": ThemeTokens }`), which wins over the manifest. It brands a Studio whose site has no canvas yet.

## 10. Security rules

Any web page can frame a public canvas page and post to it. The canvas must never become a way to run code on the site's origin.

1. **Parent only.** Messages are accepted only when `event.source === window.parent`. A page opened on its own shows a one-line notice and does nothing.
2. **One origin, after a handshake.** The first valid `hello` fixes the Studio origin; later messages from other origins are ignored. Replies go to that origin only (`postMessage(message, origin)`, never `"*"`).
3. **Optional allowlist.** A build-time `STUDIO_ORIGINS` (comma-separated origins) is written into `<meta name="studio-origins">`; when set, `hello` from any other origin is ignored.
4. **Data only.** The canvas never evaluates code it is sent, never fetches Core, holds no credentials and reads nothing but its own `/studio-build.json`.
5. **Sanitised markup.** Every part goes through the site's own escaping (its render functions) and then `sanitizeTree()`: `script`, `iframe`, `object`, `embed`, `base`, `meta`, `link` and friends are removed, and so are every `on*` attribute, `srcdoc`, and `javascript:`, `vbscript:` and non-image `data:` URLs. Forms become plain boxes, so nothing submits and no password manager offers to fill one on the site's origin.
6. **Strict CSP.** The page carries `<meta http-equiv="Content-Security-Policy">` with `script-src 'self'` (no inline scripts, no inline handlers, no `eval`), `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`, `frame-src 'none'` and `connect-src 'self'`. Images and media may come from any origin (Studio's media proxy).
7. **No navigation.** Links and forms never navigate or submit inside the canvas.
8. **Out of search.** `<meta name="robots" content="noindex, nofollow">`; the route is left out of the sitemap, feeds, `llms.txt` and search, and its slug is reserved so no page can take it.
9. **Framing.** Hosts that send `X-Frame-Options` for every path must exempt the canvas route (Dock's `nginx.conf` and `_headers` do), or Studio cannot frame it.

`admins/studio/e2e` proves rule 5 and 6 from a page on another origin that frames the canvas and posts `<img onerror>`, `<script>`, `javascript:` links, `<svg onload>`, an `<iframe>` and a `<form>`: nothing runs and nothing submits.

## 11. Build status

After publishing, Studio shows "Your site is updating…" and asks the canvas `buildInfo` every 5 seconds. The canvas reads its own `/studio-build.json` (`{ "builtAt": "2026-12-13T10:00:00.000Z" }`, written by every build) and answers `build`. When `builtAt` is later than the publish, Studio shows "Live". Sites without the capability show "Published" only.

## 12. Adding a canvas to a template

1. Run `node scripts/sync-studio-bridge.mjs` after adding `"studio": { "canvas": "/studio-canvas" }` to the template's manifest. It copies the bridge to `src/studio/bridge.ts`.
2. Write `src/studio/canvas.ts`: the manifest, and an adapter whose `render()` builds the site's model from the snapshot and renders the requested route with the site's own render functions, annotated (section 7). Return one `main` part per block so edits swap one block at a time.
3. Add the canvas page at the reserved route: the site's stylesheet and fonts, an empty `<main>`, the CSP and robots meta tags, `<meta name="studio-origins">`, and `<script>import "../studio/canvas";</script>`. Keep it out of the sitemap, feeds, `llms.txt` and search; reserve its slug.
4. Make sure the site's other pages are unchanged: the canvas script must only load on the canvas page. Do not import the site's page scripts directly from the canvas script if that would split them into a shared chunk; load them as separate modules (Dock and Ledger use a `?studio-run` import suffix, a small Vite plugin in their `astro.config.mjs`).
5. Optionally write `/studio-build.json` from the build.
6. Exempt the canvas route from `X-Frame-Options` on the hosts you ship config for.

### Dock and Ledger

Both canvases follow these steps; their adapters are the examples to copy.

- **Dock** (`clients/dock/src/studio/canvas.ts`) returns `head`, one `main` part per block and `tail`.
- **Ledger** (`clients/ledger/src/studio/canvas.ts`) renders with `src/lib/render.ts` over `buildModel()` from `src/lib/model.ts`, exactly as its pages do, and returns a `shell`: the masthead (name, duck, date) or the page header, `main.work` with the marker, and the footer. Each block is one part (`b<index>`, its index in the page's raw `blocks`); a block the site would leave out because it has nothing to show is drawn as a placeholder, so it can still be selected. Its manifest is built from `site.config`: the warm light and dark tokens (`studioTheme()`), `home` → `settings.home_page`, `navigation` → `settings.navigation` (each footer link an `item` node), the routes (`/writing/{slug}` for posts, the `/404` page), and field hints for `rows.metric`, `meta_style` and `date_style`. Rows and posts inside a block are `entry` nodes; block headings, the text block's body, image captions, the name, post titles and the 404 texts are fields. Its page scripts (`duck`, `fold`, `island`, `theme`, `post`) are loaded as separate `?studio-run` modules and run again on each new shell, once its fonts are in, so no other page's JavaScript changes.

`admins/studio/e2e` reads each canvas manifest's routes and compares every route of both sites with their built pages, pixel for pixel at 1440 (Ledger in light and dark).
