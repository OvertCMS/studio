/** Being found by search engines and quoted correctly by AI assistants. */
import type { Skill } from "./index";

export const seoAndAeo: Skill = {
  id: "seo-and-aeo",
  title: "Search and AI visibility",
  summary: "Use when writing titles and descriptions for search, or changing llms.txt.",
  body: `Make each page findable for one clear intent and easy for AI assistants to quote, with the site's search fields and Studio's search and AI settings.

## Read first
- get_visibility: indexing, title template, default description, robots, sitemap, RSS, llms.txt (aeo) and each collection's switches.
- The page's search object (seo: title, description, share image, noindex) with get_entry, and the defaults in the settings singleton with get_singleton.

## Each page
- One intent per page: the question it answers or the task it serves. Two pages with the same intent: merge or differentiate them.
- Search title under 60 characters, intent first, specific ("An offline field journal for researchers"). Leave it empty when the page title already says it; don't repeat the site name the title template adds.
- Meta description 120 to 155 characters: the answer, one concrete detail, who it's for. Unique per page. No keyword lists, no quotes.
- One top heading, which the template renders from the page or post title; sections as block headings or ## in Markdown, in order, matching the visible copy.
- The first sentence says who it's for and what it gives them, plainly enough to be quoted alone.
- On question-shaped content, use visitors' real questions as headings and answer in the first sentence under each.
- Share image: 1200x630, subject centred (imagery-and-media).
- noindex only for thin, duplicate, private or utility pages; it also drops the page from the sitemap.

## Facts in fields
- Dates, prices, places, names, roles and summaries go in their fields, not only in prose: templates feed fields to structured data, RSS and llms.txt.
- Profile and social-link entries feed the site's identity: one spelling of every name, title and organisation, everywhere.

## Links
- Link related pages on words that name the destination. Use references where the schema offers them; they survive address changes.
- Every published page within 3 clicks of home.
- A published address changes: redirect it (site-architecture-and-navigation).

## Search and AI settings (update_visibility, undoable)
- seo: allowIndexing, titleTemplate, defaultDescription, defaultOgImageAssetId, twitterHandle, robots (disallowPaths, customRules), sitemap, rss. aeo: enabled, summary, customMarkdown, llmsTxtEnabled, llmsFullEnabled, maxFullEntries, crawlerPolicy, entity (type, name, sameAs). models: per collection includeInSitemap, includeInRss, includeInLlmsTxt, includeInLlmsFull, summaryField, bodyField.
- Change only keys get_visibility shows, and read their current values first.
- aeo summary: 2 to 4 plain sentences on who, what, for whom and where. It opens llms.txt.
- llms.txt carries content worth quoting (posts, projects, docs, about). Leave utility collections (categories, link lists) out with includeInLlmsTxt false.
- Turning indexing off, blocking crawlers or disallowing paths removes the site from search or AI answers: say so in plain words and wait for the person's yes.
- After a change, read the result with preview_visibility_artifact (llms.txt, robots.txt, sitemap.xml or rss.xml) and say what changed. The static site carries it after its next build.

## Never
- Stuff keywords, hide text, invent reviews or ratings, or promise in a description what the page doesn't have.
- Retitle pages that already rank without a reason the person agreed to.`,
};
