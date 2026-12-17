/**
 * Languages (phase 1): the store holds every language and reads the default unless asked; every
 * per-entry request carries the entry's `?locale=` on a multilingual site and none elsewhere;
 * translate_entry and list_translations; `locale` on the read, update, block, publish and batch
 * tools; the digest; the demo's translation turn. A single-language site behaves as before.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDigest } from "../src/ai/context";
import { demoReply, readShape } from "../src/ai/providers/demo";
import { asData } from "../src/ai/runtime";
import { summarize, type StepItem } from "../src/ai/steps";
import { runTool, toolNamed, toolsFor, type ToolEnv } from "../src/ai/tools";
import { languageName, slugify } from "../src/ai/tools/kit";
import type { Approval, ChatMessage, JsonSchema, ProviderRequest, ToolResult } from "../src/ai/types";
import { buildSnapshot } from "../src/canvas/link";
import { ApiError, siteApi } from "../src/lib/api";
import { buildSiteModel } from "../src/lib/model";
import { Store, type Entry } from "../src/lib/store";
import type { AdminEntry, Data, Field, PostType, Schema, SiteInfo, User } from "../src/lib/types";

const f = (key: string, type: Field["type"], extra: Partial<Field> = {}): Field => ({ key, label: key[0]!.toUpperCase() + key.slice(1), type, ...extra }) as Field;
const LOCALIZE = { capabilities: { localize: true } } as Partial<PostType>;

const SCHEMA = {
  components: [],
  postTypes: [
    {
      slug: "pages",
      singularName: "Page",
      pluralName: "Pages",
      kind: "collection",
      displayField: "title",
      ...LOCALIZE,
      fields: [
        f("title", "string"),
        f("blocks", "list", {
          constraints: {
            of: {
              type: "object",
              variants: [
                { type: "hero", label: "Hero", fields: [f("heading", "string"), f("image", "image")] },
                { type: "text", label: "Text", fields: [f("body", "text")] },
              ],
            },
          },
        } as Partial<Field>),
      ],
    },
    { slug: "posts", singularName: "Post", pluralName: "Posts", kind: "collection", displayField: "title", ...LOCALIZE, fields: [f("title", "string"), f("cover", "image"), f("body", "text"), f("gallery", "list", { constraints: { of: { type: "image" } } } as Partial<Field>)] },
    { slug: "projects", singularName: "Project", pluralName: "Projects", kind: "collection", displayField: "title", fields: [f("title", "string")] },
    { slug: "settings", singularName: "Settings", pluralName: "Settings", kind: "singleton", ...LOCALIZE, fields: [f("site_title", "string"), f("logo", "image")] },
  ],
} as unknown as Schema;

const owner: User = { id: "u-owner", email: "owner@example.com", role: "owner" };

function mk(id: string, postType: string, data: Data, extra: Partial<Entry> = {}): Entry {
  return { id, postType, singleton: postType === "settings", slug: id, status: "draft", version: 1, data, synced: data, syncedSlug: id, published: null, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z", rev: 0, removed: false, ...extra };
}

const HOME_DATA = { title: "Home", blocks: [{ type: "hero", heading: "Hello", image: { assetId: "a-1", alt: "Me" } }, { type: "text", body: "Words" }] };

/** A two-language site (en, fr): Home (no translation), About and its stale French version, a post, a project, settings. */
function site(locales = ["en", "fr"], entries?: Entry[]) {
  const s = new Store();
  s.user = owner;
  s.slug = "default";
  s.schema = SCHEMA;
  s.model = buildSiteModel(SCHEMA);
  s.site = { slug: "default", name: "Dock", baseUrl: "https://example.com", locales, defaultLocale: "en" } as SiteInfo;
  const list = entries ?? [
    mk("p-home", "pages", HOME_DATA, { slug: "home", locale: "en" }),
    mk("p-about", "pages", { title: "About", blocks: [] }, { slug: "about", locale: "en", updatedAt: "2026-12-12T00:00:00Z" }),
    mk("p-about-fr", "pages", { title: "À propos", blocks: [] }, { slug: "a-propos", locale: "fr", translationGroupId: "p-about", updatedAt: "2026-12-11T00:00:00Z" }),
    mk("e-post", "posts", { title: "Why I left", cover: "a-2", gallery: ["a-3", "a-4"] }, { slug: "why-i-left", locale: "en" }),
    mk("e-proj", "projects", { title: "Lamp" }, { slug: "lamp", locale: "en" }),
    mk("s-en", "settings", { site_title: "Theo", logo: { assetId: "a-9", alt: "Logo" } }, { slug: "settings", locale: "en" }),
  ];
  for (const e of list) {
    s.entries.set(e.id, e);
    s.order.set(e.postType, [...(s.order.get(e.postType) ?? []), e.id]);
  }
  return s;
}

const setApi = (s: Store, api: unknown) => ((s as unknown as { api: unknown }).api = api);
const env = (s: Store, api: unknown = {}): ToolEnv => ({ store: s, api: api as ToolEnv["api"], listSites: async () => [], compensate: () => undefined });
const opts = (s: Store, approve: (a: Approval) => Promise<boolean> = async () => true) => ({ schemaTier: "confirm" as const, user: s.user, approve });

/** What Core answers a create: the new entry with the language and group it was given. */
function created(postType: string, data: Data, slug: string | undefined, o: { locale?: string; translationGroupId?: string } = {}): AdminEntry {
  return { id: `new-${o.locale ?? "en"}-${postType}`, postTypeSlug: postType, slug: slug ?? "made-by-core", status: "draft", version: 1, draftData: data, publishedData: null, createdAt: "2026-12-16T00:00:00Z", updatedAt: "2026-12-16T00:00:00Z", locale: o.locale ?? "en", translationGroupId: o.translationGroupId ?? "" } as AdminEntry;
}

const props = (schema: JsonSchema): string[] => Object.keys(schema.properties ?? {});

afterEach(() => vi.restoreAllMocks());

// The store ------------------------------------------------------------------------------------------

describe("the store, with several languages", () => {
  it("reads the default language unless asked for another", () => {
    const s = site();
    expect(s.multilingual).toBe(true);
    expect(s.locales).toEqual(["en", "fr"]);
    expect(s.list("pages").map((e) => e.id)).toEqual(["p-home", "p-about"]);
    expect(s.list("pages", "fr").map((e) => e.id)).toEqual(["p-about-fr"]);
    expect(s.singleton("settings")?.id).toBe("s-en");
    expect(s.singleton("settings", "fr")).toBeUndefined();
  });

  it("a single-language site reads everything as before, with no language in any request", () => {
    const s = site(["en"]);
    expect(s.multilingual).toBe(false);
    expect(s.list("pages").map((e) => e.id)).toEqual(["p-home", "p-about", "p-about-fr"]);
    expect(s.loc(s.get("p-about-fr"))).toBeUndefined();
    expect(s.pathOf(s.get("p-about")!)).toBe("/about");
    expect(s.inDefaultLocale(s.get("p-about-fr")!)).toBe(true);
  });

  it("puts other languages under /{locale}, and Home's translation at /fr (no trailing slash: the sites write none)", () => {
    const s = site();
    expect(s.pathOf(s.get("p-home")!)).toBe("/");
    expect(s.pathOf(s.get("p-about")!)).toBe("/about");
    expect(s.pathOf(s.get("p-about-fr")!)).toBe("/fr/a-propos");
    expect(s.homeId("fr")).toBeUndefined();
    const fr = mk("p-home-fr", "pages", { title: "Accueil", blocks: [] }, { slug: "accueil", locale: "fr", translationGroupId: "p-home" });
    s.entries.set(fr.id, fr);
    s.order.set("pages", [...s.order.get("pages")!, fr.id]);
    expect(s.homeId("fr")).toBe("p-home-fr");
    expect(s.homeId()).toBe("p-home");
    expect(s.pathOf(fr)).toBe("/fr");
    expect(s.localePath("fr", "/404")).toBe("/fr/404");
    expect(s.localePath("en", "/about")).toBe("/about");
    expect(s.splitPath("/fr")).toEqual({ locale: "fr", path: "/" });
    expect(s.splitPath("/fr/a-propos")).toEqual({ locale: "fr", path: "/a-propos" });
    expect(s.splitPath("/fresh")).toEqual({ locale: "en", path: "/fresh" });
    expect(site(["en"]).splitPath("/fr/x")).toEqual({ locale: "en", path: "/fr/x" });
  });

  it("groups translations by translationGroupId, a source by its own id", () => {
    const s = site();
    expect(s.groupOf(s.get("p-about")!)).toBe("p-about");
    expect(s.groupOf(s.get("p-about-fr")!)).toBe("p-about");
    expect(s.translations(s.get("p-about-fr")!).map((e) => e.id)).toEqual(["p-about", "p-about-fr"]);
    expect(s.translation(s.get("p-about")!, "fr")?.id).toBe("p-about-fr");
    expect(s.translation(s.get("p-home")!, "fr")).toBeUndefined();
    expect(s.localizable("pages")).toBe(true);
    expect(s.localizable("projects")).toBe(false);
  });

  it("loads a singleton's every language in one list (no 404 for a language without one), and a single-language site as before", async () => {
    const s = site(["en", "fr", "de"]);
    const singleton = vi.fn(async (slug: string, locale?: string) => created(slug, { site_title: "Theo" }, slug, { locale }));
    const list = vi.fn(async (slug: string) => [
      { ...created(slug, { site_title: "Theo (de)" }, slug, { locale: "de" }), id: "s-de" },
      { ...created(slug, { site_title: "Old" }, slug, { locale: "en" }), id: "s-en-old", status: "trashed" },
      { ...created(slug, { site_title: "Theo" }, slug, { locale: "en" }), id: "s-en" },
    ]);
    const load = (x: Store) => (x as unknown as { loadSingleton: (api: unknown, slug: string) => Promise<AdminEntry[]> }).loadSingleton({ content: { singleton, list } }, "settings");
    const found = await load(s);
    expect(list.mock.calls).toEqual([["settings"]]);
    expect(singleton).not.toHaveBeenCalled();
    // The site's language order, the trashed one left out, and French simply absent.
    expect(found.map((a) => [a.id, a.locale])).toEqual([["s-en", "en"], ["s-de", "de"]]);

    const one = site(["en"]);
    list.mockClear();
    await load(one);
    expect(singleton.mock.calls).toEqual([["settings"]]);
    expect(list).not.toHaveBeenCalled();
  });

  it("saves and publishes each entry with its own ?locale=", async () => {
    const s = site();
    const patch = vi.fn(async (_pt: string, id: string, _single: boolean, _body: unknown, _locale?: string) => ({ id, version: 2, status: "draft", slug: s.get(id)!.slug, publishedData: null, updatedAt: "2026-12-16T00:00:00Z" }));
    const publish = vi.fn(async (pt: string, id: string, _v?: number, _extra?: unknown, _locale?: string) => ({ ...created(pt, s.get(id)!.data, s.get(id)!.slug), id, status: "published", version: 3, publishedData: s.get(id)!.data }));
    setApi(s, { content: { patch, publish } });
    s.update("p-about-fr", (d) => ({ ...d, title: "À propos de moi" }), "edit");
    s.update("p-about", (d) => ({ ...d, title: "About me" }), "edit");
    await s.flush();
    expect(patch.mock.calls.map((c) => [c[1], c[4]])).toEqual(expect.arrayContaining([["p-about-fr", "fr"], ["p-about", "en"]]));
    await s.publish(new Set(["p-about-fr"]));
    expect(publish.mock.calls[0]![4]).toBe("fr");
  });

  it("a single-language site's saves send no language, exactly as before", async () => {
    const s = site(["en"]);
    const patch = vi.fn(async (_pt: string, id: string, _single?: boolean, _body?: unknown, _locale?: string) => ({ id, version: 2, status: "draft", slug: s.get(id)!.slug, publishedData: null, updatedAt: "" }));
    setApi(s, { content: { patch } });
    s.update("p-about", (d) => ({ ...d, title: "About me" }), "edit");
    await s.flush();
    expect(patch.mock.calls[0]![4]).toBeUndefined();
  });

  it("creates with a language and group only when asked (the old call otherwise)", async () => {
    const s = site();
    const create = vi.fn(async (pt: string, data: Data, slug?: string, o?: { locale?: string; translationGroupId?: string }) => created(pt, data, slug, o));
    setApi(s, { content: { create } });
    await s.create("pages", { title: "New" }, "new");
    expect(create.mock.calls[0]).toHaveLength(3);
    const t = await s.create("pages", { title: "Nouveau" }, "nouveau", { locale: "fr", translationGroupId: "p-x" });
    expect(create.mock.calls[1]).toEqual(["pages", { title: "Nouveau" }, "nouveau", { locale: "fr", translationGroupId: "p-x" }]);
    expect(t).toMatchObject({ locale: "fr", translationGroupId: "p-x" });
    expect(s.list("pages", "fr").map((e) => e.id)).toContain(t.id);
  });

  it("queues the default language first within a model: a translation goes live after its source", () => {
    const s = site(["en", "fr"], [
      mk("p-fr", "pages", { title: "Bonjour" }, { locale: "fr", translationGroupId: "p-en" }),
      mk("p-en", "pages", { title: "Hello" }, { locale: "en" }),
    ]);
    expect(s.pending.map((p) => p.entry.id)).toEqual(["p-en", "p-fr"]);
  });

  it("knows which language the canvas shows", () => {
    const s = site();
    expect(s.viewLocale).toBe("en");
    s.setViewLocale("fr");
    expect(s.viewLocale).toBe("fr");
    s.setViewLocale("de");
    expect(s.viewLocale).toBe("en");
  });

  it("sends a canvas that renders one language the default language only, as before", () => {
    const snap = buildSnapshot(site());
    expect(snap.entries.pages!.map((e) => e.id)).toEqual(["p-home", "p-about"]);
    expect(snap.singletons.settings?.id).toBe("s-en");
    expect(snap.singletonsByLocale).toBeUndefined();
  });
});

// The Admin API ----------------------------------------------------------------------------------

describe("the Admin API's language requests", () => {
  function capture(body: unknown = { entry: created("pages", {}, "x") }) {
    const calls: { url: string; method: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    return calls;
  }
  afterEach(() => vi.unstubAllGlobals());

  it("asks for a language only when given one", async () => {
    const calls = capture();
    const c = siteApi("default").content;
    await c.singleton("settings", "fr");
    await c.singleton("settings");
    await c.get("pages", "p-1", "fr");
    await c.get("pages", "p-1");
    expect(calls.map((x) => x.url)).toEqual([
      "/admin-api/v1/sites/default/singletons/settings?locale=fr",
      "/admin-api/v1/sites/default/singletons/settings",
      "/admin-api/v1/sites/default/collections/pages/entries/p-1?locale=fr",
      "/admin-api/v1/sites/default/collections/pages/entries/p-1",
    ]);
  });

  it("creates a translation with its language and group in the body", async () => {
    const calls = capture();
    const c = siteApi("default").content;
    await c.create("pages", { title: "Accueil" }, "accueil", { locale: "fr", translationGroupId: "p-home" });
    await c.create("pages", { title: "Home" }, "home");
    expect(calls[0]).toMatchObject({ method: "POST", url: "/admin-api/v1/sites/default/collections/pages/entries", body: { locale: "fr", translationGroupId: "p-home", slug: "accueil", data: { title: "Accueil" } } });
    expect(calls[1]!.body).not.toHaveProperty("locale");
    expect(calls[1]!.body).not.toHaveProperty("translationGroupId");
  });

  it("puts ?locale= on saves, publishing, versions and diffs", async () => {
    const calls = capture({ entry: created("pages", {}, "x"), items: [], versions: [], diff: {} });
    const c = siteApi("default").content;
    await c.patch("pages", "p-1", false, { expectedVersion: 1, data: { title: "x" } }, "fr").catch(() => undefined);
    await c.patch("settings", "s-1", true, { expectedVersion: 0, data: { site_title: "x" } }, "fr").catch(() => undefined);
    await c.publish("pages", "p-1", 2, {}, "fr").catch(() => undefined);
    await c.versions("pages", "p-1", "fr").catch(() => undefined);
    await c.diff("pages", "p-1", 1, 2, "fr").catch(() => undefined);
    for (const x of calls) expect(x.url, x.url).toMatch(/[?&]locale=fr(&|$)/);
    expect(calls[1]!.url).toContain("/singletons/settings?");
  });
});

// The tools ---------------------------------------------------------------------------------------

describe("the language tools", () => {
  it("are offered only on a site with several languages, and no other tool shows locale elsewhere", () => {
    const one = toolsFor(owner, site(["en"]));
    expect(one.map((t) => t.name)).not.toContain("translate_entry");
    expect(one.map((t) => t.name)).not.toContain("list_translations");
    for (const t of one) {
      expect(props(t.input_schema), t.name).not.toContain("locale");
      expect(props(t.input_schema.properties?.items?.items ?? {}), t.name).not.toContain("locale");
    }
    const two = toolsFor(owner, site());
    expect(two.map((t) => t.name)).toEqual(expect.arrayContaining(["translate_entry", "list_translations"]));
    for (const n of ["list_entries", "get_entry", "get_singleton", "update_entry_draft", "update_singleton_draft", "create_entry", "create_page", "add_block", "update_block", "move_block", "remove_block", "publish_entries", "schedule_entry", "unpublish_entry", "list_versions", "diff_versions", "batch_entries"]) {
      expect(props(two.find((t) => t.name === n)!.input_schema), n).toContain("locale");
    }
    expect(props(two.find((t) => t.name === "batch_entries")!.input_schema.properties!.items!.items!)).toContain("locale");
    expect(toolNamed("translate_entry")).toMatchObject({ tier: "draft" });
    expect(toolNamed("list_translations")).toMatchObject({ tier: "read" });
  });

  it("refuse on a single-language site even when named", async () => {
    const s = site(["en"]);
    const r = await runTool("translate_entry", { id: "p-home", locale: "fr", data: {} }, env(s), opts(s));
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("one language") });
    const l = await runTool("list_entries", { postType: "pages", locale: "fr" }, env(s), opts(s));
    expect(l).toMatchObject({ ok: false, error: expect.stringContaining("one language") });
  });
});

describe("translate_entry", () => {
  const go = (s: Store, input: Record<string, unknown>) => {
    const create = vi.fn(async (pt: string, data: Data, slug?: string, o?: { locale?: string; translationGroupId?: string }) => created(pt, data, slug, o));
    setApi(s, { content: { create } });
    return { create, run: () => runTool("translate_entry", input, env(s), opts(s)) };
  };

  it("refuses a model without translations, an unknown or the same language, and a language the entry has", async () => {
    const s = site();
    const cases: [Record<string, unknown>, string][] = [
      [{ id: "e-proj", locale: "fr", data: { title: "Lampe" } }, "Projects are not translated"],
      [{ id: "p-home", locale: "de", data: {} }, `"de" is not one of the site's languages: en (English, default), fr (French)`],
      [{ id: "p-home", locale: "en", data: {} }, "already in English"],
      [{ id: "p-about", locale: "fr", data: { title: "À propos" } }, `already has a French version (id p-about-fr). Change it with update_entry_draft and locale "fr"`],
      [{ id: "p-home", locale: "fr", data: { colour: "red" } }, `has no field "colour"`],
    ];
    for (const [input, error] of cases) {
      const { create, run } = go(s, input);
      expect(await run(), JSON.stringify(input)).toMatchObject({ ok: false, error: expect.stringContaining(error) });
      expect(create).not.toHaveBeenCalled();
    }
  });

  it("creates the sibling in the target language with the source's group, keeping its files and translating the slug", async () => {
    const s = site();
    const data = { title: "Accueil", blocks: [{ type: "hero", heading: "Bonjour", image: { assetId: "a-WRONG", alt: "Moi" } }, { type: "text", body: "Des mots" }] };
    const { create, run } = go(s, { id: "p-home", locale: "FR", data, slug: "Accueil!" });
    const r = await run();
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(create).toHaveBeenCalledWith("pages", { title: "Accueil", blocks: [{ type: "hero", heading: "Bonjour", image: { assetId: "a-1", alt: "Moi" } }, { type: "text", body: "Des mots" }] }, "accueil", { locale: "fr", translationGroupId: "p-home" });
    const out = (r as { outcome: { output: Record<string, unknown>; summary: string } }).outcome;
    expect(out.output).toMatchObject({ locale: "fr", translationOf: "p-home", group: "p-home", filesKept: 1, path: "/fr" });
    expect(out.summary).toBe("Translated Home into French");
    // The new version is one of Home's translations now, and undo takes it back.
    expect(s.translation(s.get("p-home")!, "fr")?.data.title).toBe("Accueil");
    expect(s.canUndo).toBe(true);
  });

  it("uses the source's group when translating from a translation, copies fields left out, and makes the slug from the title", async () => {
    const s = site(["en", "fr", "de"]);
    const { create, run } = go(s, { id: "p-about-fr", locale: "de", data: { title: "Über mich" } });
    expect((await run()).ok).toBe(true);
    expect(create).toHaveBeenCalledWith("pages", { title: "Über mich", blocks: [] }, "uber-mich", { locale: "de", translationGroupId: "p-about" });
  });

  it("keeps a post's cover and gallery files, whatever the model sent", async () => {
    const s = site();
    const { create, run } = go(s, { id: "e-post", locale: "fr", data: { title: "Pourquoi je suis parti", cover: "a-other", gallery: ["x", "y"] } });
    const r = await run();
    expect(r.ok).toBe(true);
    expect(create.mock.calls[0]![1]).toEqual({ title: "Pourquoi je suis parti", cover: "a-2", gallery: ["a-3", "a-4"] });
    expect(create.mock.calls[0]![2]).toBe("pourquoi-je-suis-parti");
    expect((r as { outcome: { output: { filesKept: number } } }).outcome.output.filesKept).toBe(3);
  });

  it("refuses an address another entry in that language already has", async () => {
    const s = site();
    const { create, run } = go(s, { id: "p-home", locale: "fr", data: { title: "Accueil" }, slug: "a-propos" });
    expect(await run()).toMatchObject({ ok: false, error: expect.stringContaining(`"a-propos" is taken by À propos`) });
    expect(create).not.toHaveBeenCalled();
  });

  it("translates a singleton without a slug, keeping its logo", async () => {
    const s = site();
    const { create, run } = go(s, { id: "s-en", locale: "fr", data: { site_title: "Théo", logo: { assetId: "nope", alt: "Le logo" } } });
    const r = await run();
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(create).toHaveBeenCalledWith("settings", { site_title: "Théo", logo: { assetId: "a-9", alt: "Le logo" } }, undefined, { locale: "fr", translationGroupId: "s-en" });
    expect(s.singleton("settings", "fr")?.data.site_title).toBe("Théo");
    expect(s.singleton("settings")?.id).toBe("s-en");
  });
});

describe("list_translations", () => {
  const run = (s: Store, input: Record<string, unknown>) => runTool("list_translations", input, env(s), opts(s));
  const out = (r: Awaited<ReturnType<typeof run>>) => (r as { outcome: { output: Record<string, unknown>; summary: string } }).outcome;

  it("shows per entry which languages exist, are missing and are out of date", async () => {
    const r = await run(site(), { postType: "pages" });
    expect(r.ok).toBe(true);
    expect(out(r).output).toMatchObject({
      models: ["pages"],
      total: 2,
      missing: 1,
      stale: 1,
      entries: [
        { id: "p-home", title: "Home", locale: "en", translations: [], missing: ["fr"], stale: [] },
        { id: "p-about", title: "About", locale: "en", translations: [{ locale: "fr", id: "p-about-fr", slug: "a-propos", status: "draft", stale: true }], missing: [], stale: ["fr"] },
      ],
    });
    expect(out(r).summary).toBe("Listed translations · 1 missing, 1 out of date");
  });

  it("for one entry (from any of its languages), every translated model, or one language", async () => {
    const s = site(["en", "fr", "de"]);
    expect(out(await run(s, { id: "p-about-fr" })).output).toMatchObject({ total: 1, entries: [{ id: "p-about", missing: ["de"] }] });
    const all = out(await run(s, {})).output as { models: string[]; entries: { id: string }[] };
    expect(all.models).toEqual(["pages", "posts", "settings"]);
    expect(all.entries.map((e) => e.id)).toEqual(["p-home", "p-about", "e-post", "s-en"]);
    expect(out(await run(s, { postType: "pages", locale: "de" })).output).toMatchObject({ entries: [{ id: "p-home", missing: ["de"] }, { id: "p-about", translations: [], missing: ["de"] }] });
  });

  it("refuses a model that is not translated", async () => {
    expect(await run(site(), { postType: "projects" })).toMatchObject({ ok: false, error: expect.stringContaining("Projects are not translated") });
    expect(await run(site(), { id: "e-proj" })).toMatchObject({ ok: false, error: expect.stringContaining("not translated") });
  });

  it("reads 'Listed translations' once in a turn's summary when checked before and after", () => {
    const step = (label: string): StepItem => ({ id: label, status: "done", label }) as StepItem;
    expect(summarize([step("Listed translations · 1 missing"), step("Translated Home into French"), step("Listed translations · all up to date")])).toBe("Listed translations, translated Home into French");
  });
});

describe("locale on the other tools", () => {
  const out = (r: Awaited<ReturnType<typeof runTool>>) => (r as { outcome: { output: Record<string, unknown>; summary: string } }).outcome;

  it("list_entries and get_entry read another language; get_entry names an entry's translations", async () => {
    const s = site();
    const list = out(await runTool("list_entries", { postType: "pages", locale: "fr" }, env(s), opts(s))).output as { entries: { id: string; locale: string; path: string }[] };
    expect(list.entries).toEqual([expect.objectContaining({ id: "p-about-fr", locale: "fr", path: "/fr/a-propos" })]);
    const def = out(await runTool("list_entries", { postType: "pages" }, env(s), opts(s))).output as { entries: { id: string }[] };
    expect(def.entries.map((e) => e.id)).toEqual(["p-home", "p-about"]);
    expect(out(await runTool("get_entry", { id: "p-about", locale: "fr" }, env(s), opts(s))).output).toMatchObject({ id: "p-about-fr", locale: "fr" });
    expect(out(await runTool("get_entry", { postType: "pages", slug: "a-propos", locale: "fr" }, env(s), opts(s))).output).toMatchObject({ id: "p-about-fr" });
    expect(out(await runTool("get_entry", { id: "p-about" }, env(s), opts(s))).output).toMatchObject({ translations: [{ locale: "fr", id: "p-about-fr", slug: "a-propos", status: "draft" }] });
    expect(await runTool("get_entry", { id: "p-home", locale: "fr" }, env(s), opts(s))).toMatchObject({ ok: false, error: expect.stringContaining("Home has no French version yet. Make one with translate_entry.") });
  });

  it("list_entries asks Core for the language it searches", async () => {
    const s = site();
    const page = vi.fn(async () => ({ items: [], hasMore: false }));
    await runTool("list_entries", { postType: "pages", q: "propos", locale: "fr" }, env(s, { content: { page } }), opts(s));
    await runTool("list_entries", { postType: "pages", q: "about" }, env(s, { content: { page } }), opts(s));
    expect(page.mock.calls.map((c) => (c as unknown[])[1])).toEqual([expect.objectContaining({ locale: "fr" }), expect.objectContaining({ locale: "en" })]);
    const one = site(["en"]);
    await runTool("list_entries", { postType: "pages", q: "about" }, env(one, { content: { page } }), opts(one));
    expect((page.mock.calls[2] as unknown[])[1]).not.toHaveProperty("locale");
  });

  it("update_entry_draft and the block tools change the translation", async () => {
    const s = site();
    expect((await runTool("update_entry_draft", { id: "p-about", locale: "fr", data: { title: "À propos de moi" } }, env(s), opts(s))).ok).toBe(true);
    expect(s.get("p-about-fr")!.data.title).toBe("À propos de moi");
    expect(s.get("p-about")!.data.title).toBe("About");
    expect((await runTool("add_block", { pageId: "p-about", locale: "fr", type: "text", fields: { body: "Bonjour" } }, env(s), opts(s))).ok).toBe(true);
    expect(s.get("p-about-fr")!.data.blocks).toEqual([expect.objectContaining({ type: "text", body: "Bonjour" })]);
    expect(s.get("p-about")!.data.blocks).toEqual([]);
    expect((await runTool("update_block", { pageId: "p-about-fr", index: 0, fields: { body: "Salut" } }, env(s), opts(s))).ok).toBe(true);
    expect(await runTool("remove_block", { pageId: "p-home", locale: "fr", index: 0 }, env(s), opts(s))).toMatchObject({ ok: false, error: expect.stringContaining("no French version yet") });
  });

  it("get_singleton and update_singleton_draft work per language, and point to translate_entry when there is none", async () => {
    const s = site();
    expect(await runTool("get_singleton", { postType: "settings", locale: "fr" }, env(s), opts(s))).toMatchObject({ ok: false, error: expect.stringContaining(`Settings has no French version yet: the site shows the English one there. Make one with translate_entry (id s-en, locale "fr").`) });
    const fr = mk("s-fr", "settings", { site_title: "Théo" }, { locale: "fr" });
    s.entries.set(fr.id, fr);
    s.order.set("settings", ["s-en", "s-fr"]);
    expect((await runTool("update_singleton_draft", { postType: "settings", locale: "fr", data: { site_title: "Théo D." } }, env(s), opts(s))).ok).toBe(true);
    expect(s.get("s-fr")!.data.site_title).toBe("Théo D.");
    expect(s.get("s-en")!.data.site_title).toBe("Theo");
  });

  it("create_entry writes in another language only for translated models", async () => {
    const s = site();
    const create = vi.fn(async (pt: string, data: Data, slug?: string, o?: { locale?: string }) => created(pt, data, slug, o));
    setApi(s, { content: { create } });
    expect((await runTool("create_entry", { postType: "posts", locale: "fr", data: { title: "Nouveau" } }, env(s), opts(s))).ok).toBe(true);
    expect(create.mock.calls[0]).toEqual(["posts", { title: "Nouveau" }, undefined, { locale: "fr" }]);
    expect((await runTool("create_entry", { postType: "posts", locale: "en", data: { title: "New" } }, env(s), opts(s))).ok).toBe(true);
    expect(create.mock.calls[1]).toHaveLength(3);
    expect(await runTool("create_entry", { postType: "projects", locale: "fr", data: { title: "Lampe" } }, env(s), opts(s))).toMatchObject({ ok: false, error: expect.stringContaining("written in English") });
  });

  it("publish_entries with locale lists that language's changes, each named with its language", async () => {
    const s = site();
    let card: Approval | undefined;
    const publish = vi.spyOn(s, "publish").mockResolvedValue({ published: [], deleted: [], failed: [] });
    await runTool("publish_entries", { locale: "fr" }, env(s), opts(s, async (a) => ((card = a), true)));
    expect(card!.rows.map((r) => [r.label, r.mono, r.detail])).toEqual([["À propos", "/fr/a-propos", "Page · French"]]);
    expect([...publish.mock.calls[0]![0]!]).toEqual(["p-about-fr"]);
    await runTool("publish_entries", { ids: ["p-about"], locale: "fr" }, env(s), opts(s, async (a) => ((card = a), true)));
    expect([...publish.mock.calls[1]![0]!]).toEqual(["p-about-fr"]);
  });

  it("batch_entries resolves each item's language and sends it to Core", async () => {
    const s = site();
    const batch = vi.fn(async () => [{ index: 0, op: "update", id: "p-about-fr", status: "draft" }, { index: 1, op: "create", id: "new", status: "draft" }]);
    vi.spyOn(s, "flush").mockResolvedValue(true);
    vi.spyOn(s, "reloadEntries").mockResolvedValue(undefined);
    let card: Approval | undefined;
    const r = await runTool("batch_entries", { postType: "pages", items: [{ op: "update", id: "p-about", locale: "fr", data: { title: "À propos!" } }, { op: "create", locale: "fr", data: { title: "Contact" } }] }, env(s, { content: { batch } }), opts(s, async (a) => ((card = a), true)));
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(card!.rows.map((x) => x.detail)).toEqual(["Update draft · French", "Create (draft) · French"]);
    expect(batch).toHaveBeenCalledWith("pages", [expect.objectContaining({ op: "update", id: "p-about-fr", locale: "fr" }), expect.objectContaining({ op: "create", locale: "fr", data: { title: "Contact" } })]);
    expect(await runTool("batch_entries", { postType: "projects", items: [{ op: "create", locale: "fr", data: { title: "Lampe" } }] }, env(s, { content: { batch } }), opts(s))).toMatchObject({ ok: false, error: expect.stringContaining("items[0]: Projects are not translated") });
  });

  it("on a single-language site, the batch body has no language", async () => {
    const s = site(["en"]);
    const batch = vi.fn(async () => [{ index: 0, op: "update", id: "p-about", status: "draft" }]);
    vi.spyOn(s, "flush").mockResolvedValue(true);
    vi.spyOn(s, "reloadEntries").mockResolvedValue(undefined);
    await runTool("batch_entries", { postType: "pages", items: [{ op: "update", id: "p-about", data: { title: "X" } }] }, env(s, { content: { batch } }), opts(s));
    expect((batch.mock.calls[0] as unknown[])[1]).toEqual([expect.not.objectContaining({ locale: expect.anything() })]);
  });

  it("slugify folds accents; languageName names a code", () => {
    expect(slugify("Pourquoi j'ai quitté — Über")).toBe("pourquoi-j-ai-quitte-uber");
    expect(languageName("fr")).toBe("French");
    expect(languageName("pt-BR")).toBe("Brazilian Portuguese");
  });
});

// The prompt -------------------------------------------------------------------------------------

describe("the digest", () => {
  const digest = (locales: string[], showing?: string) => buildDigest({ site: { slug: "default", name: "Dock", baseUrl: "https://example.com", locales, defaultLocale: "en" }, schema: SCHEMA, ...(showing ? { showing } : {}) });

  it("names each language, the default, the one the canvas shows and the translated models", () => {
    const d = digest(["en", "fr"], "fr");
    expect(d).toContain("languages: en (English, default), fr (French).");
    expect(d).toContain("The canvas shows the French site (fr).");
    expect(d).toMatch(/^pages "Pages" \(translated\)/m);
    expect(d).toMatch(/^projects "Projects"$/m);
    expect(d).toMatch(/^settings "Settings" \(translated\)/m);
  });

  it("stays as it was on a single-language site", () => {
    const d = digest(["en"]);
    expect(d).toContain("languages: en.");
    expect(d).not.toContain("translated");
    expect(d).not.toContain("canvas shows");
  });
});

describe("the demo's translation turn", () => {
  const system = (locales = ["en", "fr"]) => `RULES\n\n# The site\n\n${buildDigest({ site: { slug: "default", name: "Dock", baseUrl: "https://example.com", locales, defaultLocale: "en" }, schema: SCHEMA })}`;
  function req(prompt: string, rounds: { name: string; output?: unknown; error?: string }[][] = [], sys = system()): ProviderRequest {
    const messages: ChatMessage[] = [{ role: "user", text: prompt }];
    rounds.forEach((round, r) => {
      messages.push({ role: "assistant", text: "", toolCalls: round.map((c, i) => ({ id: `c${r}${i}`, name: c.name, input: {} })) });
      messages.push({ role: "tool", results: round.map((c, i): ToolResult => ({ id: `c${r}${i}`, name: c.name, content: c.error ?? asData(`tool:${c.name}`, c.output ?? null), isError: Boolean(c.error) })) });
    });
    return { system: sys, messages, tools: [] };
  }
  const skill = { name: "load_skill", output: "## Localization" };
  const pages = { name: "list_entries", output: { entries: [{ id: "p-home", title: "Home", path: "/" }, { id: "p-about", title: "About", path: "/about" }] } };
  const before = { name: "list_translations", output: { entries: [{ id: "p-home", translations: [], missing: ["fr"] }] } };
  const home = { name: "get_entry", output: { id: "p-home", title: "Home", data: { title: "Home" } } };
  const made = { name: "translate_entry", output: { id: "p-home-fr", title: "Accueil", locale: "fr", path: "/fr/" } };
  const after = { name: "list_translations", output: { entries: [{ id: "p-home", translations: [{ locale: "fr" }], missing: [] }] } };

  it("reads the languages and translated models from the digest", () => {
    const shape = readShape(system());
    expect(shape.languages).toEqual([{ code: "en", name: "English" }, { code: "fr", name: "French" }]);
    expect(shape.models.find((m) => m.slug === "pages")?.translated).toBe(true);
    expect(shape.models.find((m) => m.slug === "projects")?.translated).toBe(false);
    expect(readShape(system(["en"])).languages).toEqual([]);
  });

  it("reads the skill first, checks, translates, and checks again", () => {
    const steps = [
      demoReply(req("Translate Home into French")),
      demoReply(req("Translate Home into French", [[skill]])),
      demoReply(req("Translate Home into French", [[skill], [pages]])),
      demoReply(req("Translate Home into French", [[skill], [pages], [before]])),
      demoReply(req("Translate Home into French", [[skill], [pages], [before], [home]])),
      demoReply(req("Translate Home into French", [[skill], [pages], [before], [home], [made]])),
    ];
    expect(steps.map((r) => r.calls?.map((c) => c.name)[0])).toEqual(["load_skill", "list_entries", "list_translations", "get_entry", "translate_entry", "list_translations"]);
    expect(steps[0]!.calls![0]!.input).toEqual({ id: "localization" });
    expect(steps[0]!.text).toMatch(/localization first/);
    expect(steps[4]!.calls![0]!.input).toEqual({ id: "p-home", locale: "fr", data: { title: "Accueil" }, slug: "accueil" });
    const end = demoReply(req("Translate Home into French", [[skill], [pages], [before], [home], [made], [after]]));
    expect(end.calls).toBeUndefined();
    expect(end.text).toMatch(/Made the \*\*French\*\* version of \*\*Home\*\*/);
    expect(end.text).toMatch(/translated the title only/);
  });

  it("uses the second language when none is named, says so when the page has one, and explains a one-language site", () => {
    const de = system(["en", "de"]);
    const first = demoReply(req("Translate the home page", [[skill], [pages], [before], [home]], de));
    expect(first.calls![0]!.input).toMatchObject({ locale: "de", data: { title: "Startseite" }, slug: "startseite" });
    const has = { name: "list_translations", output: { entries: [{ id: "p-home", translations: [{ locale: "fr", slug: "accueil" }], missing: [] }] } };
    expect(demoReply(req("Translate Home into French", [[skill], [pages], [has]])).text).toMatch(/already has a French version/);
    expect(demoReply(req("Translate Home into French", [], system(["en"]))).text).toMatch(/one language/);
    expect(demoReply(req("hello", [], system())).text).toContain("**Translate Home into French**");
    expect(demoReply(req("hello", [], system(["en"]))).text).not.toContain("Translate");
  });
});
