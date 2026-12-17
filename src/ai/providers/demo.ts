/**
 * The demo assistant: scripted replies that need no key and call no provider. It answers a few
 * requests (rewrite the Home hero, add a section, draft a post, show a model, audit llms.txt,
 * publish) by calling Studio's real tools, so the chat, the canvas, approval cards and
 * "Undo changes" behave exactly as they do with a real model. What it drafts is a real draft.
 *
 * It reads the same request a provider gets: the site digest in the system prompt, the person's
 * last message, and the tool results since. Each reply is decided from what has run so far.
 *
 * Design and writing turns (add a section, draft a post, translate a page) start the way a real
 * model is asked to: by reading the matching skill (load_skill), so the step list shows the layered
 * skills at work.
 */
import type { AssistantTurn, ChatMessage, ProviderConfig, ProviderRequest, StreamEvent, ToolCall, ToolResult } from "../types";
import { ProviderError } from "../types";

export const DEMO_MODEL = "studio-demo";

type Call = { name: string; input: Record<string, unknown> };
type Reply = { text?: string; calls?: Call[] };

// The site, as the digest describes it ----------------------------------------------------------

interface Model {
  slug: string;
  name: string;
  singleton: boolean;
  /** Marked "translated" in the digest: it takes translations. */
  translated: boolean;
  /** Field key → type as the digest writes it ("" for string, "date", "[a|b]"…). */
  fields: Map<string, string>;
}

export interface SiteShape {
  models: Model[];
  components: Map<string, Map<string, string>>;
  pages?: { postType: string; blocksField: string; variants: { type: string; component?: string }[] };
  editing?: { id: string; label: string; postType: string };
  /** The site's languages when it has several, the default first ("fr", "French"). */
  languages: { code: string; name: string }[];
}

/** Reads the models, components, the pages' block types and the open entry from the digest. */
export function readShape(system: string): SiteShape {
  const site = system.includes("# The site") ? system.slice(system.indexOf("# The site")) : system;
  const shape: SiteShape = { models: [], components: new Map(), languages: [] };
  const langs = /languages: (.*\(.*, default\).*)\.$/m.exec(site)?.[1];
  if (langs) for (const m of langs.matchAll(/([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*) \(([^,)]+)/g)) shape.languages.push({ code: m[1]!, name: m[2]! });
  let section = "";
  let model: Model | null = null;
  let component: Map<string, string> | null = null;
  let lastList: string | null = null;
  for (const line of site.split("\n")) {
    if (line.startsWith("## ")) {
      section = line.slice(3).replace(/\s*\(.*$/, "").toLowerCase();
      model = null;
      component = null;
      continue;
    }
    if (section === "models" || section === "singletons") {
      const head = /^([A-Za-z0-9_-]+) "([^"]*)"/.exec(line);
      if (head) {
        model = { slug: head[1]!, name: head[2]!, singleton: section === "singletons", translated: /^[^"]*"[^"]*" \([^)]*\btranslated\b/.test(line), fields: new Map() };
        shape.models.push(model);
        lastList = null;
        continue;
      }
      if (!model) continue;
      const block = /^ block ([A-Za-z0-9_-]+)(?: = \{([A-Za-z0-9_-]+)\})?/.exec(line);
      if (block) {
        if (!shape.pages || shape.pages.postType === model.slug) {
          shape.pages ??= { postType: model.slug, blocksField: lastList ?? "blocks", variants: [] };
          shape.pages.variants.push({ type: block[1]!, component: block[2] });
        }
        continue;
      }
      const field = /^ ([A-Za-z0-9_]+)\*?(?::(\S+))?/.exec(line);
      if (field) {
        model.fields.set(field[1]!, field[2] ?? "");
        if (field[2]?.startsWith("[")) lastList = field[1]!;
      }
      continue;
    }
    if (section === "components") {
      const head = /^\{([A-Za-z0-9_-]+)\}/.exec(line);
      if (head) {
        component = new Map();
        shape.components.set(head[1]!, component);
        continue;
      }
      const field = /^ ([A-Za-z0-9_]+)\*?(?::(\S+))?/.exec(line);
      if (field && component) component.set(field[1]!, field[2] ?? "");
      continue;
    }
    if (section === "open in the editor") {
      const open = /^([A-Za-z0-9_-]+) "([^"]*)" \(id ([^,)]+)/.exec(line);
      if (open) shape.editing = { postType: open[1]!, label: open[2]!, id: open[3]! };
    }
  }
  return shape;
}

// The conversation so far ------------------------------------------------------------------------

interface Turn {
  /** The person's last message, lower case, without the runtime's note and attachments. */
  prompt: string;
  /** Every tool result since that message, oldest first. */
  results: ToolResult[];
  /** The results of the last round of tool calls. */
  last: ToolResult[];
  site: SiteShape;
}

function turnOf(req: ProviderRequest): Turn {
  const at = req.messages.map((m) => m.role).lastIndexOf("user");
  const user = req.messages[at] as Extract<ChatMessage, { role: "user" }> | undefined;
  const prompt = (user?.text ?? "")
    .replace(/^\([^)]*\)\n\n/, "")
    .replace(/\n\nAttached context:[\s\S]*$/, "")
    .toLowerCase();
  const rounds = req.messages.slice(at + 1).filter((m): m is Extract<ChatMessage, { role: "tool" }> => m.role === "tool");
  return { prompt, results: rounds.flatMap((r) => r.results), last: rounds.at(-1)?.results ?? [], site: readShape(req.system) };
}

/** The JSON inside a tool result's <data> delimiters. */
function dataOf(r: ToolResult | undefined): Record<string, unknown> | null {
  if (!r || r.isError) return null;
  const m = /<data[^>]*>\n?([\s\S]*?)\n?<\/data>/.exec(r.content);
  try {
    const v = JSON.parse(m ? m[1]! : r.content) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const got = (t: Turn, name: string) => [...t.results].reverse().find((r) => r.name === name);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as Record<string, unknown>[]) : []);
const call = (name: string, input: Record<string, unknown> = {}): Call => ({ name, input });

/** A tool that failed in the last round: the reply explains it and stops. */
function failure(t: Turn): Reply | null {
  const bad = t.last.find((r) => r.isError);
  if (!bad) return null;
  if (/declined/i.test(bad.content)) return { text: "Okay, I left it. Nothing was changed." };
  if (/nothing is waiting/i.test(bad.content)) return { text: "Nothing is waiting to be published yet. Ask me to **rewrite the Home hero** first, then say **publish**." };
  return { text: `That did not work: ${bad.content.replace(/\s+/g, " ").slice(0, 240)}` };
}

// Content the demo writes -------------------------------------------------------------------------

const CLAUSES = ["building calm, useful software", "making small things that last", "shipping careful, quiet work"];

/** A new headline in the old one's voice: its words, a clause after a dash, its emoji kept last. */
export function rewriteHeadline(old: string): string {
  const emoji = /\s*(?:\p{Extended_Pictographic}[\u{FE0F}\u{200D}\p{Extended_Pictographic}]*\s*)+$/u.exec(old)?.[0] ?? "";
  let core = old.slice(0, old.length - emoji.length).trim();
  const used = CLAUSES.findIndex((c) => core.toLowerCase().endsWith(c));
  if (used >= 0) core = core.slice(0, core.length - CLAUSES[used]!.length).replace(/[\s—,-]+$/, "");
  const clause = CLAUSES[(used + 1) % CLAUSES.length]!;
  return `${core ? `${core} — ${clause}` : clause[0]!.toUpperCase() + clause.slice(1)}${emoji ? ` ${emoji.trim()}` : ""}`;
}

const today = () => new Date().toISOString().slice(0, 10);

/** Whether the site writes its headings in lower case ("hi, i'm theo"), to keep its voice. */
function lowerVoice(blocks: Record<string, unknown>[]): boolean {
  const heads = blocks.map((b) => str(b.heading)).filter(Boolean);
  return heads.length > 0 && heads.filter((h) => h === h.toLowerCase()).length > heads.length / 2;
}

function homeOf(list: Record<string, unknown> | null): Record<string, unknown> | undefined {
  const entries = arr(list?.entries);
  return entries.find((e) => e.path === "/") ?? entries.find((e) => e.slug === "home" || e.slug === "index") ?? entries[0];
}

const postModel = (s: SiteShape) =>
  s.models.find((m) => !m.singleton && m.slug !== s.pages?.postType && /post|blog|article|news|note|story/i.test(m.slug)) ?? s.models.find((m) => !m.singleton && m.slug !== s.pages?.postType);

// The flows ------------------------------------------------------------------------------------------

/** Read the Home page: list the pages, then open Home (the canvas shows it). */
function readHome(t: Turn, intro?: string): Reply | Record<string, unknown> {
  const pages = t.site.pages;
  if (!pages) return { text: "This site has no pages model, so there is no Home page to open." };
  const list = got(t, "list_entries");
  if (!list) return { text: intro, calls: [call("list_entries", { postType: pages.postType })] };
  const entry = got(t, "get_entry");
  if (!entry) {
    const home = homeOf(dataOf(list));
    if (!home) return { text: "I could not find a Home page on this site." };
    return { calls: [call("get_entry", { id: home.id })] };
  }
  return dataOf(entry) ?? { text: "I could not read the Home page." };
}

const isReply = (v: unknown): v is Reply => Boolean(v && typeof v === "object" && ("text" in v || "calls" in v) && !("id" in v));

function headline(t: Turn): Reply {
  const home = readHome(t, "Let me find the Home page first.");
  if (isReply(home)) return home;
  const pages = t.site.pages!;
  const blocks = arr((home.data as Record<string, unknown> | undefined)?.[pages.blocksField]);
  const hero = blocks.findIndex((b) => /hero/i.test(str(b.type)) && str(b.heading));
  const profile = t.site.models.find((m) => m.singleton && m.fields.has("headline"));
  if (hero >= 0) {
    const old = str(blocks[hero]!.heading);
    const next = rewriteHeadline(old);
    if (!got(t, "update_block")) return { text: "Found it. Now the hero:", calls: [call("update_block", { pageId: home.id, index: hero, fields: { heading: next } })] };
    return done(`The hero now reads **${next}** (it was *${old}*).`);
  }
  if (profile) {
    const read = got(t, "get_singleton");
    if (!read) return { text: "The Home page opens with your profile, so its headline is the hero.", calls: [call("get_singleton", { postType: profile.slug })] };
    const old = str((dataOf(read)?.data as Record<string, unknown> | undefined)?.headline);
    const next = rewriteHeadline(old);
    if (!got(t, "update_singleton_draft")) return { text: "Found it. Now the headline:", calls: [call("update_singleton_draft", { postType: profile.slug, data: { headline: next } })] };
    return done(`Your headline now reads **${next}**${old ? ` (it was *${old}*)` : ""}.`);
  }
  const first = blocks.findIndex((b) => str(b.heading));
  if (first < 0) return { text: "The Home page has no block with a heading I could rewrite." };
  const old = str(blocks[first]!.heading);
  const next = rewriteHeadline(old);
  if (!got(t, "update_block")) return { text: "Found it. Now the first heading:", calls: [call("update_block", { pageId: home.id, index: first, fields: { heading: next } })] };
  return done(`The first heading now reads **${next}** (it was *${old}*).`);
}

const done = (what: string): Reply => ({
  text: `${what}\n\nIt is a draft: the canvas shows it, and nothing is live yet. Say **publish** to see the approval card, or use **Undo changes**.`,
});

function addBlock(t: Turn): Reply {
  const pages = t.site.pages;
  if (!pages?.variants.length) return { text: "This site's pages have no block types to add." };
  const words = t.prompt.replace(/[^a-z0-9 _-]/g, " ");
  const named = [...pages.variants].sort((a, b) => b.type.length - a.type.length).find((v) => new RegExp(`\\b${v.type.replace(/[_-]/g, "[ _-]?")}\\b`).test(words));
  const variant = named ?? pages.variants.find((v) => /text/i.test(v.type)) ?? pages.variants.find((v) => !/hero/i.test(v.type)) ?? pages.variants[0]!;
  if (!got(t, "load_skill")) return { text: "A new section has to fit the page around it. Let me read up on page composition first.", calls: [call("load_skill", { id: "page-composition" })] };
  const home = readHome(t, "Now the Home page.");
  if (isReply(home)) return home;
  const blocks = arr((home.data as Record<string, unknown> | undefined)?.[pages.blocksField]);
  const at = Math.min(1, blocks.length);
  if (!got(t, "add_block")) {
    const fields = variant.component ? t.site.components.get(variant.component) : undefined;
    const lower = lowerVoice(blocks);
    const input: Record<string, unknown> = {};
    if (!fields || fields.has("heading")) input.heading = lower ? "a new section" : "A new section";
    const body = ["body_markdown", "body", "text", "intro_markdown"].find((k) => fields?.has(k));
    if (body) input[body] = "A few lines about what is new. Edit this text in the editor, or ask me to write it.";
    return { text: `Found it. Adding the ${variant.type} section:`, calls: [call("add_block", { pageId: home.id, type: variant.type, index: at, fields: input })] };
  }
  return done(`Added a **${variant.type}** block as block ${at + 1} of the Home page.`);
}

function newPost(t: Turn): Reply {
  const model = postModel(t.site);
  if (!model) return { text: "This site has no collection to draft an entry in." };
  const title = "A week of small fixes";
  if (!got(t, "load_skill")) return { text: `Drafting a new ${model.name.replace(/s$/i, "").toLowerCase() || "entry"}. Let me read up on copy first.`, calls: [call("load_skill", { id: "typography-and-copy" })] };
  const found = got(t, "list_entries");
  if (!found) return { text: "Now let me check the slug is free.", calls: [call("list_entries", { postType: model.slug, query: "small fixes" })] };
  if (!got(t, "create_entry")) {
    const n = Number(dataOf(found)?.total ?? 0);
    const f = model.fields;
    const data: Record<string, unknown> = {};
    const titleKey = ["title", "name", "label"].find((k) => f.has(k));
    if (titleKey) data[titleKey] = n ? `${title} (${n + 1})` : title;
    if (f.has("summary")) data.summary = "Notes on shipping small, careful changes, one at a time.";
    const date = [...f].find(([k, type]) => type === "date" && /publish|date/.test(k));
    if (date) data[date[0]] = today();
    const body = ["body_markdown", "body", "content", "text"].find((k) => f.has(k));
    if (body) data[body] = "Most weeks are not launches. They are small fixes: a clearer label, a faster page, a link that finally works.\n\nThis is a demo draft. Edit it, or delete it from Content.";
    return { text: "The slug is free. Drafting it now:", calls: [call("create_entry", { postType: model.slug, slug: n ? `a-week-of-small-fixes-${n + 1}` : "a-week-of-small-fixes", data })] };
  }
  const made = dataOf(got(t, "create_entry"));
  return { text: `Drafted **${str(made?.title) || title}**${made?.path ? ` at \`${str(made.path)}\`` : ""}. The canvas shows it, and it stays a draft until you publish it.\n\nAsk me to change its tone, or say **publish** to see the approval card.` };
}

// Translating -----------------------------------------------------------------------------------------

/** Page titles the demo knows in a few languages; anything else keeps its words (a real model translates it all). */
const TITLES: Record<string, Record<string, string>> = {
  home: { fr: "Accueil", de: "Startseite", es: "Inicio", it: "Home", pt: "Início", nl: "Home" },
  about: { fr: "À propos", de: "Über mich", es: "Sobre mí", it: "Chi sono", pt: "Sobre", nl: "Over mij" },
  contact: { fr: "Contact", de: "Kontakt", es: "Contacto", it: "Contatti", pt: "Contato", nl: "Contact" },
  now: { fr: "En ce moment", de: "Jetzt", es: "Ahora", it: "Adesso", pt: "Agora", nl: "Nu" },
  projects: { fr: "Projets", de: "Projekte", es: "Proyectos", it: "Progetti", pt: "Projetos", nl: "Projecten" },
  work: { fr: "Travaux", de: "Arbeiten", es: "Trabajo", it: "Lavori", pt: "Trabalho", nl: "Werk" },
  writing: { fr: "Écrits", de: "Texte", es: "Escritos", it: "Scritti", pt: "Textos", nl: "Teksten" },
};

const slugOf = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** "Translate Home into French": read the skill, find the page, check, translate, check again. */
function translate(t: Turn): Reply {
  const s = t.site;
  if (s.languages.length < 2) return { text: "This site has one language, so there is nothing to translate into. Its languages are set in the site's **Settings**." };
  const others = s.languages.slice(1);
  const target = others.find((l) => new RegExp(`\\b(${l.name.toLowerCase()}|${l.code.toLowerCase()})\\b`).test(t.prompt)) ?? others[0]!;
  const pages = s.pages;
  const model = pages ? s.models.find((m) => m.slug === pages.postType) : undefined;
  if (!pages || !model) return { text: "This site has no pages model, so there is no Home page to translate." };
  if (!model.translated) return { text: `${model.name} are not translated on this site: the model does not have translations turned on. That is the developer's switch (capabilities.localize).` };
  if (!got(t, "load_skill")) return { text: `Translating into ${target.name}. Let me read up on localization first.`, calls: [call("load_skill", { id: "localization" })] };
  const list = got(t, "list_entries");
  if (!list) return { text: "Now the page.", calls: [call("list_entries", { postType: pages.postType })] };
  const entries = arr(dataOf(list)?.entries);
  const named = entries.find((e) => str(e.title) && new RegExp(`\\b${str(e.title).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(t.prompt) && !/^home$/i.test(str(e.title)));
  const page = named ?? homeOf(dataOf(list));
  if (!page) return { text: "I could not find that page." };
  const before = t.results.filter((r) => r.name === "list_translations");
  if (!before.length) return { text: `Found **${str(page.title) || "it"}**. Which languages does it have?`, calls: [call("list_translations", { id: page.id })] };
  const row = arr(dataOf(before[0])?.entries)[0];
  const has = arr(row?.translations).find((x) => x.locale === target.code);
  if (has && !got(t, "translate_entry")) return { text: `**${str(page.title)}** already has a ${target.name} version (\`${str(has.slug)}\`). Ask me to change it and I will update that version.` };
  const read = got(t, "get_entry");
  if (!read) return { text: `No ${target.name} version yet. Reading the original first:`, calls: [call("get_entry", { id: page.id })] };
  if (!got(t, "translate_entry")) {
    const title = str(dataOf(read)?.title) || str(page.title);
    const known = TITLES[title.toLowerCase()]?.[target.code.split("-")[0]!];
    const titleKey = ["title", "name", "label"].find((k) => model.fields.has(k));
    const data: Record<string, unknown> = titleKey ? { [titleKey]: known ?? title } : {};
    return { text: `Writing the ${target.name} version:`, calls: [call("translate_entry", { id: page.id, locale: target.code, data, slug: slugOf(known ?? title) || undefined })] };
  }
  if (before.length < 2) return { calls: [call("list_translations", { id: page.id })] };
  const made = dataOf(got(t, "translate_entry"));
  const after = arr(dataOf(before.at(-1))?.entries)[0];
  const missing = arr(after?.missing).length ? ` Still missing: ${arr(after?.missing).map(String).join(", ")}.` : "";
  return {
    text: `Made the **${target.name}** version of **${str(page.title)}**${made?.title ? `, titled *${str(made.title)}*` : ""}. It is linked to the original, keeps its images, and stays a draft until you publish it.${missing}\n\nI'm the demo assistant, so I translated the title only and copied the rest as it is: with a real model every field is translated. Edit it in the editor, or say **publish** to see the approval card.`,
  };
}

function schema(t: Turn): Reply {
  const s = t.site;
  const words = t.prompt;
  const comp = [...s.components.keys()].find((c) => words.includes(c.replace(/^block_/, "")) && /component|block/.test(words));
  const model = s.models.find((m) => words.includes(m.slug) || words.includes(m.name.toLowerCase())) ?? s.models.find((m) => m.slug === s.pages?.postType) ?? s.models[0];
  const input = comp ? { component: comp } : model ? { postType: model.slug } : {};
  const read = got(t, "get_schema");
  if (!read) return { calls: [call("get_schema", input)] };
  const out = dataOf(read) ?? {};
  const fields = arr(out.fields);
  const variants = fields.flatMap((f) => arr((((f.constraints as Record<string, unknown> | undefined)?.of as Record<string, unknown> | undefined)?.variants)).map((v) => str(v.type)));
  const name = str(out.pluralName) || str(out.label) || "It";
  const list = fields.slice(0, 8).map((f) => `\`${str(f.key)}\``);
  return {
    text: `**${name}** has ${fields.length} ${fields.length === 1 ? "field" : "fields"} (${list.join(", ")}${fields.length > list.length ? ", …" : ""}).${variants.length ? `\n\nPages are built from ${variants.length} block types: ${variants.join(", ")}.` : ""}\n\nEvery field's instruction is what I follow when I write to it.`,
  };
}

function visibility(t: Turn): Reply {
  const artifact = /robots/.test(t.prompt) ? "robots.txt" : /sitemap/.test(t.prompt) ? "sitemap.xml" : /\brss\b|feed/.test(t.prompt) ? "rss.xml" : "llms.txt";
  const read = got(t, "preview_visibility_artifact");
  if (!read) return { text: "Let me look at how the site presents itself to search engines and AI assistants.", calls: [call("get_visibility"), call("preview_visibility_artifact", { artifact })] };
  const out = dataOf(read) ?? {};
  const lines = str(out.content).replace(/\s+$/, "").split("\n").length;
  const on = out.enabled !== false;
  return {
    text: on
      ? `**${artifact}** is on: Core serves ${lines} ${lines === 1 ? "line" : "lines"} today; the canvas shows it under **Files**.${artifact === "llms.txt" ? " It is the first thing AI assistants read, so each page's summary is worth keeping sharp." : ""}\n\nSearch & AI settings live under the site's **Settings**.`
      : `**${artifact}** is turned off for this site. You can turn it on in the site's **Settings → Search & AI**.`,
  };
}

function publish(t: Turn): Reply {
  const res = got(t, "publish_entries");
  if (!res) return { text: "Here is everything waiting to go live. Nothing is published until you approve it.", calls: [call("publish_entries")] };
  const out = dataOf(res) ?? {};
  const n = arr(out.published).length + arr(out.deleted).length;
  const failed = arr(out.failed).length;
  return { text: failed ? `Published ${n}; ${failed} could not be published. The Publish queue has the details.` : `Published ${n} ${n === 1 ? "change" : "changes"}. The live site shows ${n === 1 ? "it" : "them"} after its next build.` };
}

function show(t: Turn): Reply {
  const editing = t.site.editing;
  if (editing && /this (page|entry|block)|here/.test(t.prompt)) {
    const read = got(t, "get_entry");
    if (!read) return { calls: [call("get_entry", { id: editing.id })] };
    return { text: `You are on **${editing.label}**. Ask me to change any of its fields or blocks.` };
  }
  const home = readHome(t);
  if (isReply(home)) return home;
  const blocks = arr((home.data as Record<string, unknown> | undefined)?.[t.site.pages!.blocksField]);
  const names = blocks.map((b) => str(b.heading) || str(b.type)).filter(Boolean);
  return { text: `Here is **${str(home.title) || "Home"}**, open on the canvas. It has ${blocks.length} blocks${names.length ? `: ${names.slice(0, 8).join(" · ")}${names.length > 8 ? " · …" : ""}` : ""}.\n\nAsk me to rewrite, add or move any of them.` };
}

const HELP = `I'm the **demo** assistant: scripted replies, no key, no AI provider. I run Studio's real tools, so what I draft is a real draft you can preview, undo or publish.

Try one of these:

- **Rewrite the Home hero**
- **Add a text section to Home**
- **Draft a new post**
- **Show me the Pages model**
- **Audit SEO & llms.txt**
- **Publish my drafts**

For a real model, connect a key in **Settings → AI & models**.`;

/** The help, with the translation turn on a site of several languages. */
const help = (s: SiteShape) => (s.languages.length > 1 ? HELP.replace("- **Publish my drafts**", `- **Translate Home into ${s.languages[1]!.name}**\n- **Publish my drafts**`) : HELP);

/** What the demo says or does next. */
export function demoReply(req: ProviderRequest): Reply {
  const t = turnOf(req);
  const failed = failure(t);
  if (failed) return failed;
  const p = t.prompt;
  if (/\bundo\b/.test(p)) return { text: "Use **Undo changes** at the top of the chat: it reverts every change of my last turn in one step." };
  if (/\btranslat/.test(p)) return translate(t);
  if (/\bpublish|go live|ship it\b/.test(p)) return publish(t);
  if (/\bseo\b|llms|robots|sitemap|\brss\b|search engine|crawler|visibility/.test(p)) return visibility(t);
  if (/\badd\b/.test(p) && /\b(block|section)\b/.test(p)) return addBlock(t);
  if (/\b(draft|write|new|create)\b/.test(p) && /\b(post|article|note|story|entry|blog)\b/.test(p)) return newPost(t);
  if (/hero|headline|heading|tagline|rewrite|tighten|improve|intro/.test(p)) return headline(t);
  if (/schema|model|component|field|structure/.test(p)) return schema(t);
  if (/\b(show|open|preview|look|see|home|page)\b/.test(p)) return show(t);
  return { text: help(t.site) };
}

// Streaming ---------------------------------------------------------------------------------------

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ProviderError("Stopped.", 0, "aborted"));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new ProviderError("Stopped.", 0, "aborted"));
      },
      { once: true },
    );
  });
}

/** How fast the demo "types": characters per millisecond (about 300 a second). */
const RATE = 0.3;

/**
 * Streams the scripted reply in pieces, as a provider would. The pieces follow the clock, not a
 * count of timer ticks, so a browser that slows timers (a background tab) still finishes on time.
 */
export async function streamDemo(_cfg: ProviderConfig, req: ProviderRequest, onEvent: (e: StreamEvent) => void, signal?: AbortSignal, pace = 1): Promise<AssistantTurn> {
  const reply = demoReply(req);
  await wait(320 * pace, signal);
  const text = reply.text ?? "";
  const start = Date.now();
  for (let sent = 0; sent < text.length; ) {
    await wait(16 * pace, signal);
    const due = pace ? Math.min(text.length, Math.max(sent + 1, Math.floor(((Date.now() - start) * RATE) / pace))) : text.length;
    onEvent({ type: "text", text: text.slice(sent, due) });
    sent = due;
  }
  const toolCalls: ToolCall[] = (reply.calls ?? []).map((c, i) => ({ id: `demo_${Date.now().toString(36)}_${i}`, name: c.name, input: c.input }));
  for (const c of toolCalls) {
    onEvent({ type: "tool", id: c.id, name: c.name });
    await wait(160 * pace, signal);
  }
  return { text, toolCalls, stop: toolCalls.length ? "tool_use" : "end_turn" };
}
