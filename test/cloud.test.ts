import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEYS_KEY, configuredProviders, getKey, hasKey, hydrateCloudProviders, keyHintOf, resetCloudProviders, saveKey } from "../src/ai/keys";
import { listThreads, loadThread, newThread, resetCloudThreads, saveThread, syncCloudThreads } from "../src/ai/threads";
import { ApiError, configureApiTransport, content, mediaSrc, sites } from "../src/lib/api";
import { configureCloud, isCloudMode, setActiveCloudProject } from "../src/lib/cloud";
import { store } from "../src/lib/store";

class MemoryStorage implements Storage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  clear() {
    this.m.clear();
  }
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
}

beforeEach(() => {
  vi.stubGlobal("localStorage", new MemoryStorage());
  vi.stubGlobal("sessionStorage", new MemoryStorage());
});

afterEach(() => {
  configureApiTransport(null);
  configureCloud("", "https://app.overtcms.com");
  setActiveCloudProject(null);
  resetCloudProviders();
  resetCloudThreads();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("OvertCMS Cloud mode", () => {
  it("routes Core media URLs and collab sockets through Cloud transport when configured", () => {
    configureApiTransport({
      corePrefix: "https://api.overtcms.com/v1/studio/projects/proj_1/core",
      mediaOrigin: "https://demo.overtcms.app",
      getAuthHeader: () => "Bearer cloud-jwt",
      refreshSession: async () => false,
    });

    expect(mediaSrc("asset_42")).toBe("https://demo.overtcms.app/delivery/v1/media/asset_42");
    const wsUrl = content.collabSocketUrl("pages", "entry_1", false, "core-ticket", "en", "cloud-ws-ticket");
    expect(wsUrl).toBe(
      "wss://api.overtcms.com/v1/studio/projects/proj_1/core/admin-api/v1/sites/default/collections/pages/entries/entry_1/collab?ticket=core-ticket&locale=en&ws_ticket=cloud-ws-ticket",
    );
  });

  it("never stores plaintext BYOK API keys in browser storage in Cloud mode", async () => {
    configureCloud("https://api.overtcms.com", "https://app.overtcms.com");
    expect(isCloudMode()).toBe(true);

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ provider: { provider: "anthropic", configured: true, keyHint: "••••9876" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    // Seed a legacy key to confirm hydrateCloudProviders scrubs it.
    localStorage.setItem(KEYS_KEY, JSON.stringify({ anthropic: "sk-ant-legacy-secret" }));
    hydrateCloudProviders({
      activeProvider: "anthropic",
      schemaTier: "confirm",
      providers: [{ provider: "anthropic", configured: true, keyHint: "••••1234", model: "claude-sonnet-5-5" }],
      customSkills: [],
    });

    expect(localStorage.getItem(KEYS_KEY)).toBeNull();
    expect(getKey("anthropic")).toBeUndefined();
    expect(hasKey("anthropic")).toBe(true);
    expect(keyHintOf("anthropic")).toBe("••••1234");
    expect(configuredProviders()).toContain("anthropic");

    saveKey("anthropic", "sk-ant-new-secret-9876");
    expect(localStorage.getItem(KEYS_KEY)).toBeNull();
    expect(sessionStorage.getItem(KEYS_KEY)).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.overtcms.com/v1/studio/providers/anthropic",
      expect.objectContaining({ method: "PUT", credentials: "include" }),
    );
  });

  it("syncs and persists threads via Cloud API without touching localStorage", async () => {
    configureCloud("https://api.overtcms.com", "https://app.overtcms.com");
    setActiveCloudProject("proj_1");

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/threads")) {
        return new Response(
          JSON.stringify({
            threads: [
              {
                id: "t-remote",
                orgId: "org_1",
                projectId: "proj_1",
                userId: "u_1",
                site: "default",
                title: "Synced thread",
                pinned: true,
                createdAt: "2026-12-16T00:00:00Z",
                updatedAt: "2026-12-16T01:00:00Z",
                expiresAt: "2027-01-15T01:00:00Z",
              },
            ],
            retention: { planTier: "free", retentionDays: 30, maxThreads: 25 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ thread: { id: "t-new" } }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    await syncCloudThreads("proj_1");
    expect(listThreads("default")).toHaveLength(1);
    expect(listThreads("default")[0]?.title).toBe("Synced thread");

    const created = { ...newThread("default"), title: "New cloud chat" };
    saveThread(created);
    expect(loadThread(created.id)?.title).toBe("New cloud chat");
    expect(fetchMock).toHaveBeenCalledWith(
      `https://api.overtcms.com/v1/studio/projects/proj_1/threads/${encodeURIComponent(created.id)}`,
      expect.objectContaining({ method: "PUT" }),
    );
  });

  it("never calls relative /admin-api/v1 routes when Cloud mode has no active project", async () => {
    configureCloud("https://api.overtcms.com", "https://app.overtcms.com");
    setActiveCloudProject(null);
    configureApiTransport(null);

    const fetchMock = vi.spyOn(globalThis, "fetch");
    expect(await store.loadSites()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    await expect(sites.list()).rejects.toBeInstanceOf(ApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
