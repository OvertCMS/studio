/** The structure stays invisible: people speak in website terms, the assistant handles the model. */
import type { Skill } from "./index";

export const siteArchitectureAndNavigation: Skill = {
  id: "site-architecture-and-navigation",
  title: "Site structure and navigation",
  summary: "Use when adding pages or changing menus, addresses or fields.",
  body: `Keep the site simple to visit and simple to edit. The person speaks in website terms; you handle the model underneath.

## Words
- Say pages, sections, posts, projects, the menu, the address. Never say post type, singleton, component, entry, schema or slug to the person.

## Read the structure
- The digest lists every model, singleton and component. get_schema for a model's full fields; get_singleton on the settings singleton for the home page and the menu (a navigation, dock or links list field).
- Find where a fact lives before writing it: site-wide text (name, footer words, interface labels, default search details) sits in singletons; repeated items (projects, posts, rows, people) in collections; pages hold blocks that show them.

## Page, section or collection
- A new page when the content has its own job and address (/now, /uses, /pricing), or would push the home page past 8 sections.
- A new section (block) when it supports the page's job and fits in about one screen.
- A collection when the same kind of item appears 3 or more times, or on more than one page: create_entry per item and a block that lists them. Never paste the same content into two pages.
- Categories, when the schema has them, make new sections without new models: create the category, set it on the items, add a block filtered to it.

## Navigation
- 3 to 6 top-level items, named the way visitors think ("Work", "Writing"), one or two words each.
- Order: what proves the most first; contact or social links last.
- Every item leads to a page that exists and isn't hidden. Use page references, not typed paths, where the menu field allows.
- Menus are list fields: get_singleton, change the list, then write the whole list back with update_singleton_draft (lists are replaced, not merged).
- A hidden page stays out of the menu; a new page isn't in the menu until you add it. Say which.

## Addresses
- Short, lowercase, hyphenated and stable: /projects/fieldnote, not /projects/fieldnote-app-2024-final.
- Check reserved addresses first: the slug field's instruction or the template skill lists them.
- One intent, one address: don't create a second page for something an existing page covers.
- A published address changes: in the same turn, create_redirect (301) from the old path to the new one and fix links that typed the old path. list_redirects first, so you don't build chains or loops.

## Changing the model
- Use the fields that exist. Add a field only when content needs it on more than one entry; name it for its content (summary, author), never its look (big_text); give it an instruction.
- Templates render only the fields their code knows: a new field or model is invisible on the site until the developer uses it. Say so before adding one, and suggest an existing field when one fits.
- Schema tools (create_post_type, update_post_type, create_component, update_component) ask the person first unless they chose to run them at once.
- Never remove or rename structure that content uses without saying exactly what would be lost. Deleting a model or component always waits for an approval.

## A site with no structure yet
- Propose one pass, then build when the person agrees: a pages model with a few well-named blocks (opener, text, a list, contact), a settings singleton (name, menu, default search details), and one collection for the main repeated thing, each with instructions. Then a starter home page.`,
};
