import { afterEach, describe, expect, it, vi } from "vitest";
const desktopState = vi.hoisted(() => ({ desktop: false }));
vi.mock("../src/desktop/desktop", async (orig) => {
  const real = await orig<typeof import("../src/desktop/desktop")>();
  return { ...real, isDesktop: () => desktopState.desktop };
});
import { runTool, toolsFor, type ToolEnv } from "../src/ai/tools";
import { desktop, DesktopError } from "../src/desktop/desktop";
import { extractWebFetchPayload, isPrivateIp, safeWebFetch } from "../scripts/workspace-middleware";
import { Store, store } from "../src/lib/store";
import { workspacePreviewState } from "../src/lib/workspace";
import type { User } from "../src/lib/types";

const owner: User = { id: "u-owner", email: "owner@example.com", role: "owner" };

afterEach(() => {
  desktopState.desktop = false;
  store.config = {};
  vi.restoreAllMocks();
});

describe("workspace code, build & web_fetch tools", () => {
  it("exposes all 9 workspace/web tools when workspaceEnabled is true", () => {
    store.config = { workspaceEnabled: true };
    const names = toolsFor(owner, store).map((t) => t.name);
    for (const n of ["list_files", "read_file", "search_files", "get_build_status", "web_fetch", "write_file", "edit_file", "delete_file", "build_preview"]) {
      expect(names).toContain(n);
    }
  });

  it("edits a file with Undo compensation and refreshes preview revision on build_preview", async () => {
    store.config = { workspaceEnabled: true };
    const undoFns: Array<() => Promise<void>> = [];
    const env: ToolEnv = {
      store: new Store(),
      api: {} as ToolEnv["api"],
      listSites: async () => [],
      compensate: (_label, fn) => undoFns.push(fn),
    };

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/workspace-api/v1/file" && init?.method === "PATCH") {
        return new Response(JSON.stringify({ path: "src/site.config.ts", bytes: 420, replacements: 1, commit: "abcdef2", prevCommit: "abcdef1" }), { status: 200 });
      }
      if (url === "/workspace-api/v1/build" && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, mode: "preview", previewUrl: "http://localhost:4321", durationMs: 1200 }), { status: 200 });
      }
      if (url === "/workspace-api/v1/revert" && init?.method === "POST") {
        return new Response(JSON.stringify({ initialized: true, hasPreview: true }), { status: 200 });
      }
      if (url === "/workspace-api/v1/web-fetch" && init?.method === "POST") {
        return new Response(JSON.stringify({ url: "https://example.com", status: 200, contentType: "text/html", title: "Example", description: "", text: "Hello world", truncated: false }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });

    const editRes = await runTool("edit_file", { path: "src/site.config.ts", target: "Benji Taylor", replacement: "" }, env, {
      schemaTier: "confirm",
      user: owner,
      approve: async () => true,
    });
    expect(editRes.ok).toBe(true);
    expect(undoFns).toHaveLength(1);

    const beforeRev = workspacePreviewState().revision;
    const buildRes = await runTool("build_preview", {}, env, {
      schemaTier: "confirm",
      user: owner,
      approve: async () => true,
    });
    expect(buildRes.ok).toBe(true);
    expect(workspacePreviewState().revision).toBe(beforeRev + 1);
    expect(workspacePreviewState().previewUrl).toBe("http://localhost:4321");

    const webRes = await runTool("web_fetch", { url: "https://example.com" }, env, {
      schemaTier: "confirm",
      user: owner,
      approve: async () => true,
    });
    expect(webRes.ok).toBe(true);

    // Running compensation sends both prevCommit and afterCommit so later user edits are preserved
    await undoFns[0]!();
    expect(fetchMock).toHaveBeenCalledWith(
      "/workspace-api/v1/revert",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ commit: "abcdef1", afterCommit: "abcdef2" }) }),
    );
  });

  it("notes the chat on every file change and its undo, on this computer", async () => {
    store.config = { workspaceEnabled: true };
    const undoFns: Array<() => Promise<void>> = [];
    const env: ToolEnv = { store: new Store(), api: {} as ToolEnv["api"], listSites: async () => [], compensate: (_label, fn) => undoFns.push(fn), chatId: "chat-1" };
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (/\/(file|revert)\b/.test(String(input))) sent.push(`${init?.method} ${(init?.headers as Record<string, string>)["X-OvertCMS-Chat"]}`);
      return new Response(JSON.stringify({ path: "src/a.astro", bytes: 1, commit: "abcdef2", prevCommit: "abcdef1" }), { status: 200 });
    });
    const how = { schemaTier: "confirm" as const, user: owner, approve: async () => true };
    await runTool("write_file", { path: "src/a.astro", content: "a" }, env, how);
    await runTool("edit_file", { path: "src/a.astro", target: "a", replacement: "b" }, env, how);
    await runTool("edit_file", { path: "src/a.astro", edits: [{ target: "a", replacement: "b" }] }, env, how);
    await runTool("delete_file", { path: "src/a.astro" }, env, how);
    for (const undo of undoFns) await undo();
    expect(sent).toEqual(["PUT", "PATCH", "PATCH", "DELETE", "POST", "POST", "POST", "POST"].map((m) => `${m} chat-1`));
  });

  it("handles Windows paths and trailing separators in read_local_file and list_local_dir", async () => {
    desktopState.desktop = true;
    const approveAction = vi.fn(async () => true);
    const env: ToolEnv = {
      store: new Store(),
      api: {} as ToolEnv["api"],
      listSites: async () => [],
      compensate: () => undefined,
      approveAction,
    };

    const readSpy = vi
      .spyOn(desktop, "readLocalFile")
      .mockRejectedValueOnce(new DesktopError("Approval needed", "approval_required", "C:\\Users\\dev\\brief.md"))
      .mockResolvedValueOnce({
        path: "C:\\Users\\dev\\brief.md",
        kind: "text",
        bytes: 12,
        startLine: 1,
        endLine: 1,
        totalLines: 1,
        truncated: false,
        content: "# Brand brief",
      })
      .mockRejectedValueOnce(new DesktopError("Approval needed", "approval_required", "C:\\brief.md"))
      .mockResolvedValueOnce({
        path: "C:\\brief.md",
        kind: "text",
        bytes: 12,
        startLine: 1,
        endLine: 1,
        totalLines: 1,
        truncated: false,
        content: "# Root brief",
      });

    const listSpy = vi
      .spyOn(desktop, "listLocalDir")
      .mockRejectedValueOnce(new DesktopError("Approval needed", "approval_required", "C:\\Users\\dev"))
      .mockResolvedValueOnce({
        path: "C:\\Users\\dev",
        entries: [{ name: "brief.md", path: "C:\\Users\\dev\\brief.md", kind: "file", bytes: 12 }],
        truncated: false,
      });

    const how = { schemaTier: "confirm" as const, user: owner, approve: async () => true };

    const fileTool = toolsFor(owner, store).find((t) => t.name === "read_local_file")!;
    expect(fileTool.describe(env, { path: "C:\\Users\\dev\\brief.md" })).toBe("Reading brief.md");

    const fileRes = await runTool("read_local_file", { path: "C:\\Users\\dev\\brief.md" }, env, how);
    expect(fileRes.ok).toBe(true);
    if (fileRes.ok) expect(fileRes.outcome.summary).toBe("Read brief.md");
    expect(approveAction).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        rows: [
          { label: "File", mono: "C:\\Users\\dev\\brief.md" },
          { label: "Folder", mono: "C:\\Users\\dev" },
        ],
        sessionKey: "folder:C:\\Users\\dev",
      }),
    );

    const rootRes = await runTool("read_local_file", { path: "C:\\brief.md" }, env, how);
    expect(rootRes.ok).toBe(true);
    expect(approveAction).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        rows: [
          { label: "File", mono: "C:\\brief.md" },
          { label: "Folder", mono: "C:\\" },
        ],
        sessionKey: "folder:C:\\",
      }),
    );

    const dirTool = toolsFor(owner, store).find((t) => t.name === "list_local_dir")!;
    expect(dirTool.describe(env, { path: "C:\\Users\\dev\\" })).toBe("Listing dev");

    const dirRes = await runTool("list_local_dir", { path: "C:\\Users\\dev\\" }, env, how);
    expect(dirRes.ok).toBe(true);
    if (dirRes.ok) expect(dirRes.outcome.summary).toBe("Listed dev");
    expect(approveAction).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        rows: [{ label: "Folder", mono: "C:\\Users\\dev" }],
        sessionKey: "folder:C:\\Users\\dev",
      }),
    );

    expect(readSpy).toHaveBeenCalledTimes(4);
    expect(listSpy).toHaveBeenCalledTimes(2);
  });

  it("extracts full web_fetch design signals (og, jsonLd, oklch, fonts, headings, navLinks, images) and blocks SSRF targets", async () => {
    for (const blocked of ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.10", "169.254.169.254", "100.64.0.5", "::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1", "::ffff:7f00:1"]) {
      expect(isPrivateIp(blocked), blocked).toBe(true);
    }
    for (const pub of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"]) {
      expect(isPrivateIp(pub), pub).toBe(false);
    }

    for (const target of ["http://127.0.0.1:47821/", "http://localhost:4321/", "http://169.254.169.254/latest/meta-data/", "http://[::ffff:127.0.0.1]/", "file:///etc/passwd"]) {
      const blocked = await safeWebFetch(target);
      expect(blocked.status, target).toBeGreaterThanOrEqual(400);
      expect("error" in blocked).toBe(true);
    }

    // Redirect handling: follows up to 3 redirects, returns final resolved URL, rejects >3 or SSRF hops
    const pinnedLogs: Array<{ host: string; ip: string }> = [];
    const redirectRes = await safeWebFetch("https://public.example/start", {
      resolveHop: async (u) => {
        if (u.hostname !== "public.example") return { status: 403, error: "Blocked non-public target address." };
        return { addrs: [{ address: "93.184.216.34", family: 4 }] };
      },
      sendHop: async (u, addrs) => {
        pinnedLogs.push({ host: u.hostname, ip: addrs[0]!.address });
        if (u.pathname === "/start") return { status: 301, headers: { location: "/step2" }, body: "" };
        if (u.pathname === "/step2") return { status: 302, headers: { location: "/step3" }, body: "" };
        if (u.pathname === "/step3") return { status: 308, headers: { location: "/done" }, body: "" };
        if (u.pathname === "/done") {
          return {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
            body: "<html><head><title>Final Hop</title></head><body>Redirected</body></html>",
          };
        }
        return { status: 404, headers: {}, body: "" };
      },
    });
    expect(redirectRes.status).toBe(200);
    expect("data" in redirectRes && redirectRes.data.url).toBe("https://public.example/done");
    expect(pinnedLogs).toHaveLength(4);

    const tooMany = await safeWebFetch("https://public.example/loop", {
      resolveHop: async () => ({ addrs: [{ address: "93.184.216.34", family: 4 }] }),
      sendHop: async () => ({ status: 307, headers: { location: "/loop" }, body: "" }),
    });
    expect(tooMany.status).toBe(403);

    const ssrfRedirect = await safeWebFetch("https://public.example/evil", {
      resolveHop: async (u) => {
        if (u.hostname === "public.example") return { addrs: [{ address: "93.184.216.34", family: 4 }] };
        return { status: 403, error: "Blocked non-public target address." };
      },
      sendHop: async () => ({ status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" }, body: "" }),
    });
    expect(ssrfRedirect.status).toBe(403);

    const html = `<!doctype html>
<html>
<head>
  <title>Northwind Studio</title>
  <meta name="description" content="Architectural web design">
  <meta name="theme-color" content="#141413">
  <meta property="og:title" content="Northwind Studio">
  <meta property="og:type" content="website">
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Newsreader:opsz@6..72&family=Plus+Jakarta+Sans:wght@400;600&display=swap">
  <style>:root { --accent: oklch(0.62 0.19 28); } body { font-family: "Plus Jakarta Sans", sans-serif; color: #141413; }</style>
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Northwind"}</script>
  <script>window.__secret = "skip";</script>
</head>
<body>
  <header><nav><a href="/work">Work</a><a href="/contact">Contact</a></nav></header>
  <main><h1>Timeless digital craft</h1><h2>Selected case studies</h2><p>Fast static websites.</p><img src="/cover.jpg" alt="Studio cover"></main>
</body>
</html>`;
    const payload = extractWebFetchPayload(html, "https://northwind.example/work", 200, "text/html; charset=utf-8");
    expect(payload.url).toBe("https://northwind.example/work");
    expect(payload.text).toContain("Timeless digital craft");
    expect(payload.text).not.toContain("__secret");
    expect(payload.text).not.toContain("oklch(");
    expect(payload.design).toMatchObject({
      themeColor: "#141413",
      og: { "og:title": "Northwind Studio", "og:type": "website" },
      jsonLd: [{ "@context": "https://schema.org", "@type": "Organization", name: "Northwind" }],
      headings: ["H1: Timeless digital craft", "H2: Selected case studies"],
      navLinks: ["Work (/work)", "Contact (/contact)"],
      images: [{ url: "https://northwind.example/cover.jpg", alt: "Studio cover" }],
    });
    expect(payload.design?.fonts).toContain("Newsreader");
    expect(payload.design?.fonts).toContain("Plus Jakarta Sans");
    expect(payload.design?.colors).toContain("--accent: oklch(0.62 0.19 28)");

    store.config = { workspaceEnabled: true };
    const env: ToolEnv = { store: new Store(), api: {} as ToolEnv["api"], listSites: async () => [], compensate: () => undefined };
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify(payload), { status: 200 }));
    const res = await runTool("web_fetch", { url: "https://northwind.example/" }, env, { schemaTier: "confirm", user: owner, approve: async () => true });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect((res.outcome.output as { url: string; design?: { og?: Record<string, string> } }).url).toBe("https://northwind.example/work");
      expect((res.outcome.output as { design?: { og?: Record<string, string> } }).design?.og?.["og:title"]).toBe("Northwind Studio");
    }
  });

  it("calls POST /desktop-api/v1/inspect-reference via desktop.inspectReference", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          url: "https://example.com",
          finalUrl: "https://example.com/",
          title: "Example",
          tokens: { fonts: { families: ["Inter"] } },
          screenshots: [{ viewport: "desktop", position: "top", mimeType: "image/jpeg", dataBase64: "abc", width: 1280, height: 800 }],
        }),
        { status: 200 },
      ),
    );
    const result = await desktop.inspectReference({ url: "https://example.com", viewports: ["desktop"] });
    expect(result.ok).toBe(true);
    expect(result.screenshots?.[0]?.mimeType).toBe("image/jpeg");
    expect(fetchMock).toHaveBeenCalledWith(
      "/desktop-api/v1/inspect-reference",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ url: "https://example.com", viewports: ["desktop"] }),
      }),
    );
  });
});
