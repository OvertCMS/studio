/** Settings is a dialog over the page it was opened on (src/router.ts): its history entry remembers that page. */
import { afterEach, describe, expect, it, vi } from "vitest";

/** A browser's address and session history, enough for the router: push, replace, Back, popstate. */
function fakeBrowser(start: string) {
  const entries: { url: string; state: unknown }[] = [{ url: start, state: null }];
  let i = 0;
  const popstate: (() => void)[] = [];
  const url = () => new URL(entries[i]!.url, "http://studio.test");
  vi.stubGlobal("location", {
    get pathname() {
      return url().pathname;
    },
    get search() {
      return url().search;
    },
  });
  vi.stubGlobal("history", {
    get state() {
      return entries[i]!.state;
    },
    pushState(state: unknown, _title: string, to: string) {
      entries.splice(i + 1);
      entries.push({ url: to, state });
      i++;
    },
    replaceState(state: unknown, _title: string, to: string) {
      entries[i] = { url: to, state };
    },
    back() {
      if (i === 0) return;
      i--;
      for (const fn of popstate) fn();
    },
  });
  vi.stubGlobal("window", { addEventListener: (type: string, fn: () => void) => type === "popstate" && popstate.push(fn) });
  return { urls: () => entries.map((e) => e.url), at: () => entries[i]!.url };
}

async function router() {
  vi.resetModules();
  return import("../src/router");
}

afterEach(() => vi.unstubAllGlobals());

describe("Settings over a page", () => {
  it("opens over the page, moves between tabs without new entries, and closes back to the page", async () => {
    const b = fakeBrowser("/chat/t1");
    const r = await router();
    r.navigate("/settings");
    expect(b.urls()).toEqual(["/chat/t1", "/settings"]);
    expect(r.settingsBackground()).toBe("/chat/t1");
    r.navigate("/settings/team");
    r.navigate("/settings/ai", { replace: true });
    expect(b.urls()).toEqual(["/chat/t1", "/settings/ai"]);
    expect(r.settingsBackground()).toBe("/chat/t1");
    r.closeSettings();
    expect(b.at()).toBe("/chat/t1");
  });

  it.each(["/forms", "/forms/contact"])("opens over %s and closes back to it", async (page) => {
    const b = fakeBrowser(page);
    const r = await router();
    r.navigate("/settings");
    r.navigate("/settings/webhooks");
    expect(r.settingsBackground()).toBe(page);
    r.closeSettings();
    expect(b.at()).toBe(page);
  });

  it("opened from its address, shows over a new chat and closes to it", async () => {
    const b = fakeBrowser("/settings/team");
    const r = await router();
    expect(r.settingsBackground()).toBe("/");
    r.closeSettings();
    expect(b.urls()).toEqual(["/"]);
  });

  it("leaving Settings for another page is a page like any other", async () => {
    const b = fakeBrowser("/media");
    const r = await router();
    r.navigate("/settings/site");
    r.navigate("/");
    expect(b.urls()).toEqual(["/media", "/settings/site", "/"]);
    // Closing does nothing outside Settings.
    r.closeSettings();
    expect(b.at()).toBe("/");
  });
});
