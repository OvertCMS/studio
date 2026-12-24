import { describe, expect, it } from "vitest";
import { href, parse, type Route } from "../src/router";

describe("router", () => {
  const cases: [string, Route][] = [
    ["/", { name: "home" }],
    ["/sites", { name: "sites" }],
    ["/chat/t1", { name: "chat", threadId: "t1" }],
    ["/media", { name: "media" }],
    ["/forms", { name: "forms", slug: null }],
    ["/forms/contact", { name: "forms", slug: "contact" }],
    ["/settings", { name: "settings", tab: null }],
    ["/settings/ai", { name: "settings", tab: "ai" }],
  ];

  it("has six places, and writes each address back", () => {
    for (const [path, route] of cases) {
      expect(parse(path), path).toEqual(route);
      expect(href(route), path).toBe(path);
    }
  });

  it("ignores a trailing slash and decodes segments", () => {
    expect(parse("/chat/t%201/")).toEqual({ name: "chat", threadId: "t 1" });
    expect(href({ name: "chat", threadId: "t 1" })).toBe("/chat/t%201");
    expect(parse("/settings/api-keys/")).toEqual({ name: "settings", tab: "api-keys" });
  });

  it("sends earlier versions' addresses home, with the site they name", () => {
    expect(parse("/sites/")).toEqual({ name: "sites" });
    expect(parse("/sites/dock")).toEqual({ name: "redirect", to: "/", site: "dock" });
    expect(parse("/sites/dock/editor")).toEqual({ name: "redirect", to: "/", site: "dock" });
    expect(parse("/sites/my%20site/content/posts/e1")).toEqual({ name: "redirect", to: "/", site: "my site" });
    expect(parse("/sites/ledger/schema/components/card")).toEqual({ name: "redirect", to: "/", site: "ledger" });
    expect(parse("/sites/ledger/settings/portability")).toEqual({ name: "redirect", to: "/", site: "ledger" });
    expect(parse("/publish")).toEqual({ name: "redirect", to: "/" });
    expect(parse("/chat")).toEqual({ name: "redirect", to: "/" });
    expect(parse("/chat/")).toEqual({ name: "redirect", to: "/" });
  });

  it("refuses unknown places", () => {
    expect(parse("/elsewhere").name).toBe("notFound");
    expect(parse("/forms/contact/extra").name).toBe("notFound");
    expect(parse("/media/extra").name).toBe("notFound");
    expect(parse("/chat/t1/extra").name).toBe("notFound");
    expect(parse("/settings/ai/extra").name).toBe("notFound");
  });
});
