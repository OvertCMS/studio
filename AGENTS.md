# OvertCMS Studio: design and engineering standards

These standards apply to everyone who changes Studio, people and coding agents alike. For setup, tests and pull requests, see [CONTRIBUTING.md](./CONTRIBUTING.md).

**Core goal: limit the number of details, and make every detail perfect.** The person using Studio is building and publishing a real site, not debugging internals. If they cannot tell what something means and why it matters in two seconds, simplify it or remove it.

This is a public repository. Code, comments, commit messages, documentation and interface copy must be safe for anyone to read: no secrets, no customer details, no private project names, no internal planning notes.

## 1. Words

- **Cut first.** Use at most one short description per card or section, and none if the title already explains it. Sibling cards on a settings screen either all have a description or none do.
- **Use plain English.** No jargon, unexplained abbreviations or names from the implementation.
- **Keep internals off the screen.** No formulas, debug scores, review language or planning terms.
- **Say what will happen.** An action names its real outcome: "Publish 3 pages live", "Unlink from Cloud".
- **No dot-separated chains** (`draft · modified · 2m ago · /blog`). Use columns, spacing or a comma, and drop details that do not help someone act.
- **Get plurals right.** "1 page", never "1 pages" or "1 page(s)".

## 2. Hierarchy and layout

- Every screen has one clear order: what it is, its main task or state, then the action.
- Secondary details live in a panel, a dialog or their own view, not on a card. Small create and edit flows use a dialog.
- Cards never expand in place. A row opens a panel or a view, or does nothing. "Show more" on one long block of text is fine.
- Cards do not grow without limit. Cap a preview list and link to the full view.
- No numbered lists inside cards. Numbered steps belong in real setup guides, such as DNS records or connecting an external AI app.
- Headers are consistent: title and optional short description on the left, actions on the far right, and the same hairline dividers in every settings and list view.
- **Same job, same component.** Use `src/ui/` and `src/pages/settings/kit.tsx`. Fix the shared component, not one page.

## 3. Buttons and links

- Show at most two buttons per card, row, header or dialog footer. Put the rest in a `…` menu.
- A secondary button looks like a button, never like bare text.
- No tiny text buttons. A button is as tall as the inputs, filters and segmented controls beside it. Tiny icon buttons are only for quiet actions inside a row or panel, such as copy, edit or delete.
- A live site or other external address is a real link that opens outside Studio, with the outside-arrow icon. Nobody should have to copy an address to visit it.
- A destructive action always confirms first, names its target, and says plainly what will be lost.

## 4. Toolbars, filters, lists and overlays

- Sites, Content, Media, Forms, the publish queue and Settings share one toolbar and filter pattern.
- Show filters inline while they fit. An active filter reads clearly ("Status: Draft"). "Clear filters" shows only while a filter is active.
- A dialog, popover, tooltip, toast or menu never sits behind the native Canvas, collides with it, or shifts the layout behind it.

## 5. Status, figures and color

- Red, amber and green carry meaning only: error or destructive, warning or draft, live or healthy. Never use them as decoration, and never tint a whole card with them.
- Never show a misleading zero or a stale state: no "Not published" on a published site, and no counts before the data has loaded.

## 6. Empty, loading and error states

- **Empty:** a short title, at most one line, and the button for the next step. Hide search and filters when there is nothing to filter.
- **No match:** a title and "Clear filters".
- **Loading:** a placeholder in the shape of the content, so nothing jumps.
- **Error:** plain English and a way forward. Never a stack trace, an internal address or a raw error code.

## 7. Inputs and forms

- Focus on an input is a light, crisp line, never a thick glowing ring. Keyboard focus on buttons and links is always clear.
- Typing goes from left to right everywhere.
- If there is only one choice, show it as text, not as a dropdown.

## 8. Narrow windows

- Check a standard desktop window and a narrow one, including the chat and the preview side by side. Nothing overflows, clips or wraps awkwardly.

## Engineering rules

**Styles**

- Every color, size and shadow is a token in `src/styles/tokens.css`. No raw hex colors in other stylesheets or components.
- Design for light and dark together, through the tokens.
- A class is defined in one stylesheet only. `node scripts/css-classes.mjs` must report nothing.
- Delete the styles, components and props you replace.

**Behavior that must not break**

- The page in the Canvas is untrusted. It never receives a key and never triggers a privileged action. Approvals need a real click (`isTrusted`).
- Undo never overwrites work it did not make.
- A page that was taken down stays offline unless someone chooses to publish it again.
- A Member sees and changes only the domains and settings their role allows.
- Being offline is a normal state: local work continues, and Studio says when Cloud cannot be reached.
- The contract between the interface and the Rust backend stays in step on both sides.

**Tests**

- Update a test when copy or a selector changed on purpose. Never weaken what it checks.
- Keep `data-*` hooks stable; the end-to-end tests use them.

## Checks before you finish

```bash
npm run typecheck
node scripts/css-classes.mjs
npm test
cargo test --manifest-path src-tauri/Cargo.toml --locked
npm run e2e
```

Then look at the screens you changed in light and dark, wide and narrow, with no console errors. `npm run e2e` needs Google Chrome and a local OvertCMS Core; see [CONTRIBUTING.md](./CONTRIBUTING.md).
