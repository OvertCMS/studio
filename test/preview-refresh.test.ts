import { afterEach, expect, it, vi } from "vitest";
import { store } from "../src/lib/store";
import { refreshPreview } from "../src/lib/workspace";

afterEach(() => {
  vi.unstubAllGlobals();
  store.config.workspaceEnabled = undefined;
});

it("a change to a site whose code is not here asks for no build", async () => {
  const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, mode: "preview", durationMs: 1 }), { status: 200, headers: { "Content-Type": "application/json" } }));
  vi.stubGlobal("fetch", fetch);
  store.config.workspaceEnabled = false;
  await refreshPreview({ content: true });
  expect(fetch).not.toHaveBeenCalled();
  store.config.workspaceEnabled = true;
  await refreshPreview({ content: true });
  expect(fetch).toHaveBeenCalledWith("/workspace-api/v1/build", expect.objectContaining({ method: "POST" }));
});
