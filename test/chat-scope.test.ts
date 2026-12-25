import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ connection: null as { id: string; kind: string; builtin?: boolean } | null, project: null as string | null }));
vi.mock("../src/desktop/desktop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/desktop/desktop")>()),
  desktopInfo: () => (app.connection ? { connection: app.connection } : null),
}));
vi.mock("../src/lib/cloud", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/cloud")>()),
  isCloudMode: () => app.project !== null,
  activeCloudProject: () => (app.project ? { id: app.project } : null),
}));

import { activeScopeId } from "../src/ai/threads";

beforeEach(() => {
  app.connection = null;
  app.project = null;
});

it("keeps the chats of sites with one name in two Cores apart", () => {
  expect(activeScopeId()).toBe("local");
  app.connection = { id: "local", kind: "core", builtin: true };
  // What permanently deleting a site of this computer clears (purge_local_site in desktop.rs).
  expect(activeScopeId()).toBe("local");
  app.connection = { id: "c2", kind: "core" };
  expect(activeScopeId()).toBe("core:c2");
  app.connection = { id: "c3", kind: "cloud" };
  app.project = "p1";
  expect(activeScopeId()).toBe("cloud:p1");
});
