import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAIN, canvasTabsOf, leftItsUrl, pathOnSite, tabHref, tabUrl, updateCanvasTabs, viewIdFor } from "../src/canvas/tabs";

const view = { kind: "route" as const, path: "/a" };

describe("the Canvas's tabs", () => {
  it("outlive the pane, and another site starts with its own", () => {
    updateCanvasTabs("local:one", (t) => ({ tabs: [...t.tabs, { id: "tab-1", view, reload: 0 }], active: "tab-1" }));
    expect(canvasTabsOf("local:one")).toMatchObject({ active: "tab-1", tabs: [{ id: "tab-1" }] });
    expect(canvasTabsOf("local:two")).toEqual({ tabs: [], active: MAIN, mainOpen: true });
    updateCanvasTabs("local:two", () => ({ mainOpen: true }));
    expect(canvasTabsOf("local:one").tabs).toEqual([]);
  });

  it("have views of their own per project, in the name canvas.rs keeps", () => {
    const tab = "tab-mbq3k9zx8f2a";
    const a = viewIdFor("project-a:default", tab);
    expect(a).not.toBe(viewIdFor("project-b:default", tab));
    expect(viewIdFor("p:a-very-long-site-slug-indeed", tab).length).toBeLessThanOrEqual(40);
    expect(viewIdFor("p:ünï/..", MAIN)).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe("a typed address", () => {
  const base = "http://127.0.0.1:4321";
  const moved = "http://127.0.0.1:4399";
  it("on the site is a page of the site, on whatever port the dev server has", () => {
    expect(tabUrl(`${base}/about`, base)).toBeUndefined();
    expect(tabHref({}, "/about", moved)).toBe(`${moved}/about`);
    const url = tabUrl("http://localhost:4321/shop?sort=new#top", base);
    expect(url).toBe("/shop?sort=new#top");
    expect(tabHref({ url }, "/shop", moved)).toBe(`${moved}/shop?sort=new#top`);
    expect(tabHref({ url }, "/shop", null)).toBeNull();
  });

  it("elsewhere is kept whole until the tab comes back to the site", () => {
    const url = tabUrl("https://example.com/x?y=1", base);
    expect(tabHref({ url }, "/", base)).toBe("https://example.com/x?y=1");
    expect(leftItsUrl({ url }, "https://example.com/other", base)).toBe(false);
    expect(leftItsUrl({ url }, `${base}/`, base)).toBe(true);
  });

  it("is over once a link leads to another page", () => {
    expect(leftItsUrl({ url: "/shop?sort=new" }, `${base}/shop?sort=new`, base)).toBe(false);
    expect(leftItsUrl({ url: "/shop?sort=new" }, `${base}/cart`, base)).toBe(true);
    expect(leftItsUrl({}, `${base}/cart`, base)).toBe(false);
  });

  it("keeps to the folder a site is served in", () => {
    expect(pathOnSite("https://x.test/s/one/about/", "https://x.test/s/one")).toBe("/about");
    expect(pathOnSite("https://x.test/s/onetwo", "https://x.test/s/one")).toBeNull();
  });
});

describe("the native views", () => {
  beforeEach(() => vi.resetModules());
  it("of tabs that went away are closed before the next one opens", async () => {
    const calls: string[] = [];
    let release = () => {};
    vi.doMock("../src/desktop/desktop", () => ({
      isDesktop: () => true,
      desktopInfo: () => null,
      call: (path: string, init?: { method?: string }) => {
        calls.push(`${init?.method ?? "GET"} ${path}`);
        return init?.method === "DELETE" ? new Promise<void>((r) => (release = r)) : Promise.resolve({ ok: true });
      },
    }));
    const { freshStart, keepViews } = await import("../src/desktop/browser");
    keepViews(["a", "b"]);
    keepViews(["a", "c"]);
    expect(calls).toEqual(["DELETE /canvas/b"]);
    let ready = false;
    const next = freshStart().then(() => (ready = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(ready).toBe(false);
    release();
    await next;
    vi.doUnmock("../src/desktop/desktop");
  });
});

describe("Studio's layers over the Canvas", () => {
  it("include the lightbox, the quote popovers and wide toasts", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/ai/ui/NativeCanvas.tsx", "utf8");
    const over = /const OVER = "([^"]*)"/.exec(src)![1]!.split(", ");
    for (const c of [".lightbox-backdrop", ".quote-popover", ".quote-comment-pop", ".modal-backdrop", ".popover"]) expect(over).toContain(c);
    expect(readFileSync("src/ai/ui/ImageLightbox.tsx", "utf8")).toContain('className="lightbox-backdrop"');
  });
});
