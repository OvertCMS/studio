/** Frontend Windows parity: speech button gating, cross-platform shortcut formatting, and terminal sign-in copy. */
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const desktopState = vi.hoisted(() => ({
  desktop: true,
  platform: "windows" as "macos" | "windows" | undefined,
}));

const agentsState = vi.hoisted(() => ({
  loading: false,
  chat: true,
  error: null as string | null,
  agents: [
    {
      id: "opencode",
      name: "OpenCode",
      maker: "SST",
      primary: true,
      docs: "https://opencode.ai",
      install: null,
      signIn: { kind: "terminal" as const, command: "opencode auth login" },
      canSignOut: true,
      installed: true,
      auth: "signed-out" as const,
    },
  ],
  flows: {} as Record<string, { kind: "browser" | "terminal" | "install"; from?: string }>,
}));

vi.mock("react", async (orig) => ({
  ...(await orig<object>()),
  useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
}));
vi.mock("react-dom", async (orig) => ({
  ...(await orig<object>()),
  createPortal: (node: unknown) => node,
}));
vi.mock("../src/desktop/desktop", async (orig) => {
  const real = await orig<typeof import("../src/desktop/desktop")>();
  return {
    ...real,
    isDesktop: () => desktopState.desktop,
    desktopInfo: () =>
      desktopState.desktop
        ? {
            version: "0.1.0",
            platform: desktopState.platform,
            connection: null,
            devServer: false,
            localCore: true,
            cloud: null,
          }
        : null,
  };
});
vi.mock("../src/ai/agents", async (orig) => {
  const real = await orig<typeof import("../src/ai/agents")>();
  return {
    ...real,
    agentsAvailable: () => desktopState.desktop,
    useAgents: () => agentsState,
  };
});

import { refreshSpeechStatus, resetSpeechStatus } from "../src/ai/speech";
import { AgentList } from "../src/ai/ui/Agents";
import { Composer } from "../src/ai/ui/Composer";
import { formatShortcut } from "../src/lib/shortcuts";

function renderComposer(over: Partial<Parameters<typeof Composer>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(Composer, {
      site: null,
      value: "Update homepage",
      onChange: () => undefined,
      onSend: () => undefined,
      attachments: [],
      onAttachments: () => undefined,
      onConnect: () => undefined,
      ...over,
    }),
  );
}

beforeEach(() => {
  desktopState.desktop = true;
  desktopState.platform = "windows";
  agentsState.flows = {};
  resetSpeechStatus();
});

afterEach(() => {
  resetSpeechStatus();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("speech dictation status gating", () => {
  it("hides data-voice-btn when /desktop-api/v1/speech/status returns available: false and shows when true", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ available: false, platform: "windows" }), { status: 200 })),
    );
    expect(await refreshSpeechStatus(true)).toBe(false);
    expect(renderComposer()).not.toContain("data-voice-btn");

    desktopState.platform = "macos";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ available: true, platform: "macos" }), { status: 200 })),
    );
    expect(await refreshSpeechStatus(true)).toBe(true);
    expect(renderComposer()).toContain("data-voice-btn");
  });

  it("hides data-voice-btn in browser mode and handles speech status fetch errors cleanly", async () => {
    desktopState.desktop = false;
    expect(await refreshSpeechStatus(true)).toBe(false);
    expect(renderComposer()).not.toContain("data-voice-btn");

    desktopState.desktop = true;
    desktopState.platform = undefined;
    expect(renderComposer()).not.toContain("data-voice-btn");

    desktopState.platform = "windows";
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("network down"))));
    await expect(refreshSpeechStatus(true)).resolves.toBe(false);
    expect(renderComposer()).not.toContain("data-voice-btn");
  });
});

describe("cross-platform shortcuts and key forwarding", () => {
  it("formats ⌥, ⇧, ⌘, ↵, −, and = for non-Mac platforms while keeping macOS glyphs on Mac", () => {
    vi.stubGlobal("navigator", { platform: "Win32", userAgent: "Windows NT 10.0" });
    expect(formatShortcut("⌥1")).toBe("Alt+1");
    expect(formatShortcut("⇧⌘V")).toBe("Ctrl+Shift+V");
    expect(formatShortcut("⌘↵")).toBe("Ctrl+Enter");
    expect(formatShortcut("⌘−")).toBe("Ctrl+−");
    expect(formatShortcut("⌘0")).toBe("Ctrl+0");
    expect(formatShortcut("⌘=")).toBe("Ctrl+=");
    expect(formatShortcut("⌥⇧⌘K")).toBe("Alt+Ctrl+Shift+K");

    vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Macintosh" });
    expect(formatShortcut("⌥1")).toBe("⌥1");
    expect(formatShortcut("⇧⌘V")).toBe("⇧⌘V");
    expect(formatShortcut("⌘↵")).toBe("⌘↵");
    expect(formatShortcut("⌘−")).toBe("⌘−");
    expect(formatShortcut("⌘=")).toBe("⌘=");
  });

  it("renders non-Mac shortcut labels in Composer and formats PreviewBrowser zoom labels + altKey forwarding", () => {
    vi.stubGlobal("navigator", { platform: "Win32", userAgent: "Windows NT 10.0" });
    const winHtml = renderComposer({ running: true, onQueue: () => undefined });
    expect(winHtml).toContain("Send after this reply (Ctrl+Enter sends now)");
    expect(winHtml).not.toContain("⌘↵ sends now");

    vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Macintosh" });
    const macHtml = renderComposer({ running: true, onQueue: () => undefined });
    expect(macHtml).toContain("Send after this reply (⌘↵ sends now)");

    const composerSrc = readFileSync("src/ai/ui/Composer.tsx", "utf8");
    expect(composerSrc).toContain('formatShortcut("⇧⌘V")');
    expect(composerSrc).toContain('formatShortcut("⌘↵")');
    expect(composerSrc).toContain('desktopInfo()?.platform !== "macos" ? "Add files or images…" : "Add files, images, or folders…"');

    const previewSrc = readFileSync("src/ai/ui/PreviewBrowser.tsx", "utf8");
    expect(previewSrc).toContain('formatShortcut("⌘−")');
    expect(previewSrc).toContain('formatShortcut("⌘0")');
    expect(previewSrc).toContain('formatShortcut("⌘=")');
    expect(previewSrc).toMatch(/new KeyboardEvent\("keydown",\s*\{[^}]*\baltKey:\s*e\.alt\b/);
  });
});

describe("platform-appropriate terminal sign-in prompt", () => {
  it("uses 'Terminal' on macOS and 'terminal window' on non-Mac platforms", () => {
    agentsState.flows = { opencode: { kind: "terminal", from: "signed-out" } };

    vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Macintosh" });
    expect(renderToStaticMarkup(createElement(AgentList))).toContain("Finish in Terminal, then come back");

    vi.stubGlobal("navigator", { platform: "Win32", userAgent: "Windows NT 10.0" });
    expect(renderToStaticMarkup(createElement(AgentList))).toContain("Finish in the terminal window, then come back");
  });
});
