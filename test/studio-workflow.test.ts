import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approvalForAsk } from "../src/ai/agentAsks";
import { clearDraft, loadDraft, saveDraft } from "../src/ai/drafts";
import { ChatRuntime, type LoopDeps } from "../src/ai/runtime";
import { detectPastedSecrets, replaceSecretWithPlaceholder } from "../src/ai/secretDetect";
import { newThread } from "../src/ai/threads";
import { ProviderError, type AssistantTurn, type ProviderConfig, type ProviderRequest, type StreamEvent } from "../src/ai/types";
import { Store } from "../src/lib/store";

const fakeStore = () => {
  const s = new Store();
  s.slug = "demo";
  s.site = { name: "Demo Site", slug: "demo" } as Store["site"];
  s.user = { id: "u1", email: "owner@example.com", role: "owner" };
  return s;
};

function makeRuntime(
  stream: LoopDeps["stream"],
  cfg: ProviderConfig = { provider: "openai", model: "gpt-5.4", key: "sk-test" },
) {
  const s = fakeStore();
  const thread = newThread("demo");
  const rt = new ChatRuntime(thread, {
    stream,
    config: () => cfg,
    env: (compensate) => ({ store: s, api: {} as never, listSites: async () => [], compensate }),
    system: () => "system",
    schemaTier: () => "auto",
    user: () => s.user,
    ready: async () => true,
    beginGroup: () => undefined,
    endGroup: () => undefined,
    hasStep: () => false,
    undoStep: () => false,
    save: () => undefined,
  });
  return rt;
}

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", makeMemoryStorage());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("secret detection", () => {
  it("detects common provider keys without duplicate substrings and replaces safely", () => {
    const rawAnthropic = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456";
    const rawResend = "re_1234567890abcdefghijklmnop";
    const rawStripePub = "pk_live_1234567890abcdefghijkl";
    const text = `Use ${rawAnthropic} and ${rawResend} and ${rawStripePub}`;
    const found = detectPastedSecrets(text);
    expect(found.map((f) => f.suggestedKey)).toEqual([
      "ANTHROPIC_API_KEY",
      "PUBLIC_STRIPE_PUBLISHABLE_KEY",
      "RESEND_API_KEY",
    ]);
    expect(found.find((f) => f.suggestedKey === "PUBLIC_STRIPE_PUBLISHABLE_KEY")?.isPublic).toBe(true);
    expect(replaceSecretWithPlaceholder(rawResend, rawResend, "RESEND_API_KEY")).toBe("");
    expect(replaceSecretWithPlaceholder(`Key is ${rawResend}`, rawResend, "RESEND_API_KEY")).toBe("Key is $RESEND_API_KEY");
  });
});

describe("composer draft persistence", () => {
  it("isolates drafts per site and thread and clears on send", () => {
    saveDraft("site-a", "t1", "Update the hero copy", [{ kind: "file", id: "f1", label: "brief.md", localPath: "/tmp/brief.md" }]);
    saveDraft("site-b", "t1", "Different site text", []);

    expect(loadDraft("site-a", "t1").text).toBe("Update the hero copy");
    expect(loadDraft("site-a", "t1").attachments).toHaveLength(1);
    expect(loadDraft("site-b", "t1").text).toBe("Different site text");

    clearDraft("site-a", "t1");
    expect(loadDraft("site-a", "t1").text).toBe("");
    expect(loadDraft("site-b", "t1").text).toBe("Different site text");
  });
});

describe("local file approval cards", () => {
  it("builds read-only session-approvable cards for local file and folder access", () => {
    const s = fakeStore();
    const fileCard = approvalForAsk(s, "Claude Code", "read_local_file", {
      path: "/Users/me/Documents/brand.pdf",
      dir: "/Users/me/Documents",
    });
    expect(fileCard.allowSession).toBe(true);
    expect(fileCard.sessionKey).toBe("folder:/Users/me/Documents");
    expect(fileCard.facts).toContainEqual(["Access", "Read-only"]);

    const dirCard = approvalForAsk(s, "Claude Code", "list_local_dir", {
      path: "/Users/me/Documents",
    });
    expect(dirCard.allowSession).toBe(true);
    expect(dirCard.sessionKey).toBe("folder:/Users/me/Documents");
  });
});

describe("ChatRuntime queue, steer, coalescing, resume, and ask_user", () => {
  it("drains queued follow-up prompts FIFO after the active turn settles", async () => {
    const seen: string[] = [];
    let releaseFirst: (() => void) | null = null;
    const rt = makeRuntime(async (_cfg, req, onEvent) => {
      const last = req.messages.at(-1);
      const txt = last?.role === "user" ? last.text : "";
      seen.push(txt);
      if (seen.length === 1) {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      }
      onEvent({ type: "text", text: `Reply to ${txt}` });
      return { text: `Reply to ${txt}`, toolCalls: [], stop: "end_turn" };
    });

    const p1 = rt.send("First");
    await vi.waitFor(() => expect(releaseFirst).not.toBeNull());
    rt.queuePrompt("Second");
    rt.queuePrompt("Third");
    expect(rt.queuedPrompts.map((q) => q.text)).toEqual(["Second", "Third"]);

    releaseFirst!();
    await p1;
    await vi.waitFor(() => expect(seen).toEqual(["First", "Second", "Third"]));
    await vi.waitFor(() => expect(rt.status).toBe("idle"));
    expect(rt.queuedPrompts).toEqual([]);
  });

  it("handles race-safe steerNow both while running and when idle", async () => {
    const seen: string[] = [];
    let slowStarted = false;
    const rt = makeRuntime(async (_cfg, req, onEvent, signal) => {
      const last = req.messages.at(-1);
      const txt = last?.role === "user" ? last.text : "";
      seen.push(txt);
      if (txt === "Slow turn") {
        slowStarted = true;
        await new Promise<void>((_res, rej) => {
          if (signal?.aborted) return rej(new ProviderError("Stopped.", 0, "aborted"));
          signal?.addEventListener("abort", () => rej(new ProviderError("Stopped.", 0, "aborted")));
        });
      }
      onEvent({ type: "text", text: `Done ${txt}` });
      return { text: `Done ${txt}`, toolCalls: [], stop: "end_turn" };
    });

    const p1 = rt.send("Slow turn");
    await vi.waitFor(() => expect(slowStarted).toBe(true));
    rt.steerNow("Urgent correction");
    await p1;
    await vi.waitFor(() => expect(seen).toEqual(["Slow turn", "Urgent correction"]));
    await vi.waitFor(() => expect(rt.status).toBe("idle"));

    // Calling steerNow while idle runs directly without losing the prompt.
    rt.steerNow("Immediate while idle");
    await vi.waitFor(() => expect(seen).toEqual(["Slow turn", "Urgent correction", "Immediate while idle"]));
  });

  it("coalesces rapid text deltas without dropping characters", async () => {
    const rt = makeRuntime(async (_cfg, _req, onEvent) => {
      for (const ch of ["H", "e", "l", "l", "o", " ", "w", "o", "r", "l", "d"]) {
        onEvent({ type: "text", text: ch });
      }
      return { text: "Hello world", toolCalls: [], stop: "end_turn" };
    });
    await rt.send("Hi");
    const assistant = rt.thread.items.find((i) => i.kind === "assistant");
    expect(assistant?.kind === "assistant" && assistant.text).toBe("Hello world");
  });

  it("resumes native CLI sessions and self-heals on stale sessionInvalid", async () => {
    const calls: Array<string | null | undefined> = [];
    const rt = makeRuntime(
      async (_cfg, req: ProviderRequest, onEvent): Promise<AssistantTurn> => {
        const resumeId = req.agentOptions?.resumeSessionId;
        calls.push(resumeId);
        if (calls.length === 1) {
          onEvent({ type: "text", text: "Turn 1" });
          return { text: "Turn 1", toolCalls: [], stop: "end_turn", agentMeta: { sessionId: "ses_1" } };
        }
        if (calls.length === 2 && resumeId === "ses_1") {
          const err = new ProviderError("No conversation found", 502, "bad") as ProviderError & { agentMeta?: { sessionInvalid: boolean } };
          err.agentMeta = { sessionInvalid: true };
          throw err;
        }
        onEvent({ type: "text", text: "Turn 2 recovered" });
        return { text: "Turn 2 recovered", toolCalls: [], stop: "end_turn", agentMeta: { sessionId: "ses_2" } };
      },
      { provider: "agent", agentId: "claude", model: "claude" },
    );

    await rt.send("First message");
    expect(rt.thread.providerSessions?.claude?.sessionId).toBe("ses_1");

    await rt.send("Second message");
    expect(calls).toEqual([null, "ses_1", null]);
    expect(rt.thread.providerSessions?.claude?.sessionId).toBe("ses_2");
  });

  it("pauses for structured ask_user questions and forwards answers cleanly", async () => {
    let receivedAnswer: string | undefined;
    const rt = makeRuntime(
      async (_cfg, _req, onEvent: (e: StreamEvent) => void): Promise<AssistantTurn> => {
        await new Promise<void>((resolve) => {
          onEvent({
            type: "ask",
            tool: "ask_user",
            input: {
              title: "Choose style",
              questions: [{ id: "style", question: "Which layout?", options: [{ label: "Editorial" }, { label: "Minimal" }] }],
            },
            answer: (_ok, res) => {
              receivedAnswer = res;
              resolve();
            },
          });
        });
        onEvent({ type: "text", text: "Applied Editorial style." });
        return { text: "Applied Editorial style.", toolCalls: [], stop: "end_turn" };
      },
      { provider: "agent", agentId: "claude", model: "claude" },
    );

    const p = rt.send("Redesign the hero");
    await vi.waitFor(() => expect(rt.pendingQuestions).toHaveLength(1));
    const qItem = rt.pendingQuestions[0]!;
    rt.answerQuestion(qItem.id, { style: "Editorial" });
    await p;
    expect(receivedAnswer).toBe(JSON.stringify({ answers: { style: "Editorial" } }));
    expect(rt.pendingQuestions).toHaveLength(0);
  });

  it("remembers session-scoped folder approvals for the rest of the chat", async () => {
    const answers: Array<{ ok: boolean; scope?: string }> = [];
    const rt = makeRuntime(
      async (_cfg, _req, onEvent: (e: StreamEvent) => void): Promise<AssistantTurn> => {
        // First ask pauses for user click ("session")
        await new Promise<void>((resolve) => {
          onEvent({
            type: "ask",
            tool: "read_local_file",
            input: { path: "/tmp/docs/a.pdf", dir: "/tmp/docs" },
            answer: (ok, _res, scope) => {
              answers.push({ ok, scope });
              resolve();
            },
          });
        });
        // Second ask for another file in the SAME folder auto-approves immediately without pausing!
        await new Promise<void>((resolve) => {
          onEvent({
            type: "ask",
            tool: "read_local_file",
            input: { path: "/tmp/docs/b.pdf", dir: "/tmp/docs" },
            answer: (ok, _res, scope) => {
              answers.push({ ok, scope });
              resolve();
            },
          });
        });
        return { text: "Read both.", toolCalls: [], stop: "end_turn" };
      },
      { provider: "agent", agentId: "claude", model: "claude" },
    );

    const p = rt.send("Read docs");
    await vi.waitFor(() => expect(rt.pendingApprovals).toHaveLength(1));
    rt.approve(rt.pendingApprovals[0]!.id, "session");
    await p;
    expect(answers).toEqual([
      { ok: true, scope: "session" },
      { ok: true, scope: "session" },
    ]);
  });
});
