import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEYS_KEY, configuredProviders, getKey, hasKey, hydrateCloudProviders, keyHintOf, removeKey, resetCloudProviders, saveKey, wipeKeys } from "../src/ai/keys";
import { listThreads, loadThread, newThread, notifyThreadsChanged, saveThread } from "../src/ai/threads";
import { ApiError, configureApiTransport, content, mediaSrc, sites } from "../src/lib/api";
import {
  cloudAccessToken,
  cloudRequest,
  cloudState,
  configureCloud,
  isCloudMode,
  loginCloud,
  logoutCloud,
  onCloudSignedOut,
  refreshCloudSession,
  setActiveCloudProject,
} from "../src/lib/cloud";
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
  notifyThreadsChanged();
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

  it("a key Cloud does not take is not shown as saved, nor one it does not remove as removed", async () => {
    configureCloud("https://api.overtcms.com", "https://app.overtcms.com");
    setActiveCloudProject("proj_1");
    hydrateCloudProviders({ activeProvider: "anthropic", schemaTier: "confirm", providers: [{ provider: "anthropic", configured: true, keyHint: "••••1234", model: "claude-sonnet-5-5" }], customSkills: [] });
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await saveKey("openai", "not-a-real-key-0001")).toBeTruthy();
    expect(hasKey("openai")).toBe(false);
    expect(await removeKey("anthropic")).toBeTruthy();
    expect(keyHintOf("anthropic")).toBe("••••1234");
    expect(await wipeKeys()).toBeTruthy();
    expect(hasKey("anthropic")).toBe(true);
  });

  it("keeps chat threads 100% local without syncing them to Cloud API", () => {
    configureCloud("https://api.overtcms.com", "https://app.overtcms.com");
    setActiveCloudProject("proj_1");

    const fetchMock = vi.spyOn(globalThis, "fetch");

    const created = { ...newThread("default"), title: "Local-only chat" };
    saveThread(created);
    expect(listThreads("default")).toHaveLength(1);
    expect(listThreads("default")[0]?.title).toBe("Local-only chat");
    expect(loadThread(created.id)?.title).toBe("Local-only chat");
    expect(fetchMock).not.toHaveBeenCalled();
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

  describe("Cloud session refresh resilience", () => {
    const signIn = async () => {
      configureCloud("https://api.overtcms.com", "https://app.overtcms.com");
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "tok_initial", user: { id: "u1", email: "a@example.com", name: "Ada" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loginCloud("a@example.com", "secret");
      expect(cloudAccessToken()).toBe("tok_initial");
      expect(cloudState().user?.id).toBe("u1");
    };

    afterEach(async () => {
      vi.useRealTimers();
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
      await logoutCloud();
    });

    it.each([502, 503, 504])("preserves accessToken and user and skips signedOutListeners on transient %i", async (status) => {
      await signIn();
      const signedOut = vi.fn();
      const off = onCloudSignedOut(signedOut);

      vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
        if (String(url).endsWith("/v1/auth/refresh")) {
          return new Response("upstream unavailable", { status });
        }
        return new Response("unauthorized", { status: 401 });
      });

      const res = await cloudRequest("/v1/studio/projects");
      expect(res.status).toBe(401);
      expect(cloudAccessToken()).toBe("tok_initial");
      expect(cloudState().user?.id).toBe("u1");
      expect(signedOut).not.toHaveBeenCalled();
      off();
    });

    it("preserves session and skips signedOutListeners on timeout/abort and network failures, including cold boot", async () => {
      vi.useFakeTimers();
      configureCloud("https://api.overtcms.com", "https://app.overtcms.com");
      expect(cloudAccessToken()).toBeNull();
      const signedOut = vi.fn();
      const off = onCloudSignedOut(signedOut);

      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        if (String(url).endsWith("/v1/auth/refresh")) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")));
          });
        }
        return new Response("unauthorized", { status: 401 });
      });

      const pending = cloudRequest("/v1/studio/projects");
      await vi.advanceTimersByTimeAsync(10_000);
      const res = await pending;
      expect(res.status).toBe(401);
      expect(signedOut).not.toHaveBeenCalled();

      // Network failure also leaves existing session intact.
      vi.useRealTimers();
      await signIn();
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
        if (String(url).endsWith("/v1/auth/refresh")) throw new TypeError("Failed to fetch");
        return new Response("unauthorized", { status: 401 });
      });
      expect(await refreshCloudSession()).toBe(false);
      expect(cloudAccessToken()).toBe("tok_initial");
      expect(cloudState().user?.id).toBe("u1");
      await cloudRequest("/v1/studio/projects");
      expect(signedOut).not.toHaveBeenCalled();
      off();
    });

    it.each([401, 403])("clears session and notifies signedOutListeners on genuine %i refresh rejection", async (status) => {
      await signIn();
      const signedOut = vi.fn();
      const off = onCloudSignedOut(signedOut);

      vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
        if (String(url).endsWith("/v1/auth/refresh")) {
          return new Response(JSON.stringify({ error: { code: "unauthorized", message: "expired" } }), { status });
        }
        return new Response("unauthorized", { status: 401 });
      });

      await cloudRequest("/v1/studio/projects");
      expect(cloudAccessToken()).toBeNull();
      expect(cloudState().user).toBeNull();
      expect(signedOut).toHaveBeenCalledTimes(1);
      off();
    });
  });
});
