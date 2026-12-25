/** Settings never drops what a person typed without asking (src/lib/unsaved.ts, src/router.ts). */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rebaseDraft } from "../src/lib/unsaved";

function fakeBrowser(start: string) {
  const entries: { url: string; state: unknown }[] = [{ url: start, state: null }];
  let i = 0;
  const popstate: (() => void)[] = [];
  const url = () => new URL(entries[i]!.url, "http://studio.test");
  vi.stubGlobal("location", { get pathname() { return url().pathname; }, get search() { return url().search; } });
  vi.stubGlobal("history", {
    get state() { return entries[i]!.state; },
    pushState(state: unknown, _t: string, to: string) { entries.splice(++i); entries.push({ url: to, state }); },
    replaceState(state: unknown, _t: string, to: string) { entries[i] = { url: to, state }; },
    back() { if (i > 0) { i--; for (const fn of popstate) fn(); } },
  });
  vi.stubGlobal("window", { addEventListener: (type: string, fn: () => void) => type === "popstate" && popstate.push(fn) });
  return () => entries[i]!.url;
}

async function open() {
  vi.resetModules();
  const at = fakeBrowser("/chat/t1");
  const r = await import("../src/router");
  r.navigate("/settings/site");
  const asked: (() => void)[] = [];
  r.setLeaveGuard((proceed) => (asked.push(proceed), false));
  return { at, r, asked };
}

afterEach(() => vi.unstubAllGlobals());

describe("leaving a Settings tab with unsaved edits", () => {
  it("asks before another tab, closing or another page, and stays until they agree", async () => {
    const { at, r, asked } = await open();
    r.navigate("/settings/team");
    r.closeSettings();
    r.navigate("/media");
    expect(asked).toHaveLength(3);
    expect(at()).toBe("/settings/site");
  });

  it("goes on to where they were going once they agree", async () => {
    const { at, r, asked } = await open();
    r.navigate("/settings/team");
    asked[0]!();
    expect(at()).toBe("/settings/team");
  });

  it("closes to the page underneath, asking once", async () => {
    const { at, r, asked } = await open();
    r.closeSettings();
    asked[0]!();
    expect(asked).toHaveLength(1);
    expect(at()).toBe("/chat/t1");
  });

  it("Back asks too: Settings stays, and agreeing goes back", async () => {
    const { at, r, asked } = await open();
    history.back();
    expect(asked).toHaveLength(1);
    expect(at()).toBe("/settings/site");
    r.setLeaveGuard(null);
    asked[0]!();
    expect(at()).toBe("/chat/t1");
  });

  it("with nothing unsaved, nothing is asked", async () => {
    const { at, r } = await open();
    r.setLeaveGuard(() => true);
    r.closeSettings();
    expect(at()).toBe("/chat/t1");
  });
});

describe("a record saved elsewhere while its form is being edited", () => {
  it("keeps what was typed and updates the untouched fields", () => {
    const was = { name: "Old", url: "", locales: ["en"] };
    const now = { name: "Old", url: "https://example.com", locales: ["en", "fr"] };
    expect(rebaseDraft({ name: "Typed", url: "", locales: ["en"] }, was, now)).toEqual({ name: "Typed", url: "https://example.com", locales: ["en", "fr"] });
    expect(rebaseDraft({ name: "Typed", url: "x", locales: ["de"] }, was, now)).toEqual({ name: "Typed", url: "x", locales: ["de"] });
  });
});

describe("a secret shown once", () => {
  const src = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
  it("is closed only by its own buttons, never by Esc or a click outside", () => {
    expect(src("ui/controls.tsx")).toMatch(/useDismiss\(keep \? null : ref, keep \? \(\) => undefined : onClose\)/);
    for (const [file, dialog] of [
      ["pages/settings/ApiKeys.tsx", "title={created.name}"],
      ["pages/settings/Webhooks.tsx", 'title="Signing secret"'],
      ["pages/settings/Team.tsx", 'title="Invite someone"'],
    ] as const) {
      const code = src(file);
      const props = code.slice(code.indexOf(dialog), code.indexOf("footer=", code.indexOf(dialog)));
      expect(props, file).toMatch(/\bkeep\b/);
    }
  });
});

it("a typed environment variable is not dropped without asking", () => {
  const src = readFileSync(new URL("../src/pages/settings/EnvVars.tsx", import.meta.url), "utf8");
  expect(src).toMatch(/useUnsaved\(Boolean\(keyInput \|\| valInput \|\| bulkText\.trim\(\)\)\)/);
});

it("nor is a typed AI key, an organization's changes, or a crawler's name", () => {
  const src = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
  expect(src("ai/ui/KeySetupModal.tsx")).toMatch(/useUnsaved\(Boolean\(key\.trim\(\)\) \|\| baseUrl !== .+ \|\| model !== /);
  expect(src("pages/settings/Team.tsx")).toMatch(/useUnsaved\(can && dirty\)/);
  expect(src("pages/settings/Visibility.tsx")).toMatch(/useUnsaved\(Boolean\(bot\.trim\(\)\)\)/);
});
