/**
 * Languages on the canvas (phase 2): what the canvas is sent, the bridge's language
 * helpers, addresses under /{locale} (no trailing slash) read back into views, the route switcher
 * per language, the language switch's targets, the previews tools open, and the language tag.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { singletonsOf, splitLocalePath, type Snapshot, type SnapshotEntry } from "../canvas/bridge";
import { previewTab, viewOf } from "../src/ai/tools/kit";
import { languageTarget } from "../src/ai/ui/PreviewBrowser";
import { allLanguages, buildSnapshot } from "../src/canvas/link";
import { buildSiteModel } from "../src/lib/model";
import { localeOfView, pageOf, publishedPathOf, siteRoutes, viewForPath } from "../src/lib/routes";
import { Store, type Entry } from "../src/lib/store";
import type { Data, Field, PostType, Schema, SiteInfo, User } from "../src/lib/types";

const f = (key: string, type: Field["type"]): Field => ({ key, label: key, type }) as Field;
const LOCALIZE = { capabilities: { localize: true } } as Partial<PostType>;
const SCHEMA = {
  components: [],
  postTypes: [
    { slug: "pages", singularName: "Page", pluralName: "Pages", kind: "collection", displayField: "title", ...LOCALIZE, fields: [f("title", "string"), f("slug", "string"), f("blocks", "list")] },
    { slug: "posts", singularName: "Post", pluralName: "Posts", kind: "collection", displayField: "title", ...LOCALIZE, fields: [f("title", "string")] },
    { slug: "settings", singularName: "Settings", pluralName: "Settings", kind: "singleton", ...LOCALIZE, fields: [f("site_title", "string"), f("home_page", "reference")] },
  ],
} as unknown as Schema;
const MANIFEST = {
  pages: { postType: "pages", blocksField: "blocks", slugField: "slug", titleField: "title", path: "/{slug}" },
  home: { singleton: "settings", field: "home_page" },
  routes: { builtIn: [{ path: "/404", label: "404 page", kind: "notFound" as const }], items: [{ postType: "posts", path: "/blog/{slug}", label: "Post" }] },
};
const owner: User = { id: "u", email: "o@example.com", role: "owner" };

function mk(id: string, postType: string, data: Data, extra: Partial<Entry> = {}): Entry {
  return { id, postType, singleton: postType === "settings", slug: id, status: "draft", version: 1, data, synced: data, syncedSlug: id, published: null, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z", rev: 0, removed: false, ...extra };
}

/** Two languages: Home and About in both, Contact in English only, a post in both, settings in both. */
function site(locales = ["en", "fr"]) {
  const s = new Store();
  s.user = owner;
  s.slug = "default";
  s.schema = SCHEMA;
  s.model = buildSiteModel(SCHEMA, MANIFEST);
  s.site = { slug: "default", name: "Dock", baseUrl: "https://example.com", locales, defaultLocale: "en" } as SiteInfo;
  for (const e of [
    mk("home", "pages", { title: "Home", slug: "home", blocks: [] }, { locale: "en" }),
    mk("about", "pages", { title: "About", slug: "about", blocks: [] }, { locale: "en" }),
    mk("contact", "pages", { title: "Contact", slug: "contact", blocks: [] }, { locale: "en" }),
    mk("home-fr", "pages", { title: "Accueil", slug: "accueil", blocks: [] }, { locale: "fr", translationGroupId: "home" }),
    mk("about-fr", "pages", { title: "À propos", slug: "a-propos", blocks: [] }, { locale: "fr", translationGroupId: "about", status: "published", published: { title: "À propos", slug: "a-propos", blocks: [] } }),
    mk("post", "posts", { title: "Hello" }, { slug: "hello", locale: "en" }),
    mk("post-fr", "posts", { title: "Bonjour" }, { slug: "bonjour", locale: "fr", translationGroupId: "post" }),
    mk("s-en", "settings", { site_title: "Theo", home_page: "home" }, { slug: "settings", locale: "en" }),
    mk("s-fr", "settings", { site_title: "Théo", home_page: "home" }, { slug: "settings", locale: "fr" }),
  ]) {
    s.entries.set(e.id, e);
    s.order.set(e.postType, [...(s.order.get(e.postType) ?? []), e.id]);
  }
  return s;
}

afterEach(() => vi.restoreAllMocks());

describe("what the canvas is sent", () => {
  it("a canvas that renders every language gets every entry with its locale and group, and each language's singleton", () => {
    const s = site();
    expect(allLanguages(s, { languages: true })).toBe(true);
    expect(allLanguages(s, {})).toBe(false);
    expect(allLanguages(site(["en"]), { languages: true })).toBe(false);
    const snap = buildSnapshot(s, true);
    expect(snap.entries.pages!.map((e) => [e.id, e.locale, e.translationGroupId ?? ""])).toEqual([
      ["home", "en", ""],
      ["about", "en", ""],
      ["contact", "en", ""],
      ["home-fr", "fr", "home"],
      ["about-fr", "fr", "about"],
    ]);
    // `singletons` keeps the default language's, for canvases that read only it.
    expect(snap.singletons.settings?.id).toBe("s-en");
    expect(Object.fromEntries(Object.entries(snap.singletonsByLocale!.settings!).map(([l, e]) => [l, e.id]))).toEqual({ en: "s-en", fr: "s-fr" });
    expect(snap.site?.locales).toEqual(["en", "fr"]);
  });

  it("singletonsOf reads every language's entry (or just the default from an older Studio); splitLocalePath reads /fr and /fr/…", () => {
    const snap = buildSnapshot(site(), true);
    expect(singletonsOf(snap, "settings").map((e) => e.id)).toEqual(["s-en", "s-fr"]);
    const old: Snapshot = { ...snap, singletonsByLocale: undefined };
    expect(singletonsOf(old, "settings").map((e) => e.id)).toEqual(["s-en"]);
    expect(singletonsOf({ ...old, singletons: { settings: null } }, "settings")).toEqual([]);
    const fr = { defaultLocale: "en", locales: ["en", "fr", "pt-BR"] };
    expect(splitLocalePath(fr, "/fr")).toEqual({ locale: "fr", path: "/" });
    expect(splitLocalePath(fr, "/fr/blog/bonjour")).toEqual({ locale: "fr", path: "/blog/bonjour" });
    expect(splitLocalePath(fr, "/pt-br/x")).toEqual({ locale: "pt-BR", path: "/x" });
    expect(splitLocalePath(fr, "/french")).toEqual({ locale: "en", path: "/french" });
    expect(splitLocalePath(fr, "/en/x")).toEqual({ locale: "en", path: "/en/x" });
    expect(splitLocalePath(null, "/fr")).toEqual({ locale: "", path: "/fr" });
    const e: SnapshotEntry | undefined = snap.entries.posts![1];
    expect(e?.translationGroupId).toBe("post");
  });
});

describe("addresses and views", () => {
  it("reads /fr, /fr/<page> and /fr/blog/<slug> back into the French entries, the model's paths both ways", () => {
    const s = site();
    for (const id of ["home", "about", "home-fr", "about-fr", "post", "post-fr"]) {
      const e = s.get(id)!;
      const back = viewForPath(s, s.pathOf(e)!);
      expect(back.kind === "route" ? back.path : back.id, id).toBe(id);
    }
    expect(s.pathOf(s.get("home-fr")!)).toBe("/fr");
    expect(viewForPath(s, "/fr/")).toEqual({ kind: "page", id: "home-fr" });
    expect(viewForPath(s, "https://example.com/fr/a-propos")).toEqual({ kind: "page", id: "about-fr" });
    // No French Contact: the address stays a route (the canvas shows the 404 page).
    expect(viewForPath(s, "/fr/contact")).toEqual({ kind: "route", path: "/fr/contact" });
    expect(viewForPath(s, "/fr/404")).toEqual({ kind: "route", path: "/fr/404" });
    expect(localeOfView(s, { kind: "route", path: "/fr/404" })).toBe("fr");
    expect(localeOfView(s, { kind: "page", id: "about-fr" })).toBe("fr");
    expect(localeOfView(s, { kind: "page", id: "about" })).toBe("en");
    expect(publishedPathOf(s, s.get("about-fr")!)).toBe("/fr/a-propos");
    expect(pageOf(s, { kind: "page", id: "home-fr" })).toEqual({ name: "Accueil", path: "/fr" });
  });

  it("the route switcher lists the language the canvas shows", () => {
    const s = site();
    expect(siteRoutes(s).map((r) => r.path)).toEqual(["/", "/about", "/contact", "/blog/hello", "/404"]);
    s.setViewLocale("fr");
    expect(siteRoutes(s).map((r) => r.path)).toEqual(["/fr", "/fr/a-propos", "/fr/blog/bonjour", "/fr/404"]);
    // One language: every entry is the default's, as before.
    expect(siteRoutes(site(["en"])).map((r) => r.path)).toEqual(["/", "/about", "/contact", "/accueil", "/a-propos", "/blog/hello", "/blog/bonjour", "/404"]);
  });

  it("the language switch goes to the page's translation, the same route in that language, or nowhere (the missing state)", () => {
    const s = site();
    expect(languageTarget(s, { kind: "page", id: "about" }, "fr")).toEqual({ kind: "page", id: "about-fr" });
    expect(languageTarget(s, { kind: "page", id: "about-fr" }, "en")).toEqual({ kind: "page", id: "about" });
    expect(languageTarget(s, { kind: "entry", postType: "posts", id: "post" }, "fr")).toEqual({ kind: "entry", postType: "posts", id: "post-fr" });
    expect(languageTarget(s, { kind: "page", id: "contact" }, "fr")).toBeNull();
    expect(languageTarget(s, { kind: "page", id: "contact" }, "en")).toEqual({ kind: "page", id: "contact" });
    expect(languageTarget(s, { kind: "route", path: "/404" }, "fr")).toEqual({ kind: "route", path: "/fr/404" });
    expect(languageTarget(s, { kind: "route", path: "/fr/404" }, "en")).toEqual({ kind: "route", path: "/404" });
  });

  it("a tool's preview shows another language's page, and its settings on that language's home page", () => {
    const s = site();
    const env = { store: s } as Parameters<typeof viewOf>[0];
    expect(viewOf(env, s.get("about-fr")!)).toEqual({ kind: "page", id: "about-fr" });
    expect(viewOf(env, s.get("s-fr")!)).toEqual({ kind: "page", id: "home-fr" });
    expect(viewOf(env, s.get("post-fr")!)).toEqual({ kind: "entry", postType: "posts", id: "post-fr" });
    expect(previewTab(env, { kind: "page", id: "home-fr" }).title).toBe("Preview: Home · French");
    expect(previewTab(env, { kind: "page", id: "home" }).title).toBe("Preview: Home");
    s.entries.delete("home-fr");
    s.order.set("pages", s.order.get("pages")!.filter((id) => id !== "home-fr"));
    expect(viewOf(env, s.get("s-fr")!)).toEqual({ kind: "route", path: "/fr" });
  });
});
