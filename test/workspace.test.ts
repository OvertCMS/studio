import { describe, expect, it } from "vitest";
import { turnsOf } from "../src/ai/ui/ChatPane";
import { wordDiff } from "../src/ai/ui/PreviewBrowser";
import { quickIntents } from "../src/ai/ui/WorkspaceView";
import type { TranscriptItem } from "../src/ai/types";

const user = (id: string): TranscriptItem => ({ kind: "user", id, text: id });
const said = (id: string): TranscriptItem => ({ kind: "assistant", id, text: id });
const tool = (id: string): TranscriptItem => ({ kind: "tool", id, name: "get_entry", tier: "read", status: "done", label: "Read Home", input: {} });

describe("the transcript as turns", () => {
  it("starts a turn at each message of the person and groups runs of tool calls", () => {
    const turns = turnsOf([user("u1"), said("a1"), tool("t1"), tool("t2"), tool("t3"), said("a2"), user("u2"), tool("t4"), said("a3")]);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.map((r) => (r.kind === "group" ? `group:${r.items.length}` : r.item.id))).toEqual(["u1", "a1", "group:3", "a2"]);
    // One call alone is a run of its own: it gets the same line.
    expect(turns[1]!.map((r) => (r.kind === "group" ? `group:${r.items.length}` : r.item.id))).toEqual(["u2", "group:1", "a3"]);
  });

  it("keeps whatever came before the first message in a turn of its own", () => {
    const turns = turnsOf([{ kind: "notice", id: "n1", text: "Welcome back", tone: "info" }, user("u1")]);
    expect(turns.map((t) => t.length)).toEqual([1, 1]);
  });
});

describe("Changes: the word diff", () => {
  const show = (a: string, b: string) =>
    wordDiff(a, b)
      .map((g) => (g.t === "same" ? g.s : g.t === "del" ? `[-${g.s}]` : `{+${g.s}}`))
      .join("");

  it("marks only the words that changed, as one struck run and one inserted run", () => {
    expect(show("hi, i'm theo", "calm sites, shipped")).toBe("[-hi, i'm theo]{+calm sites, shipped}");
    const segs = wordDiff("Build calm sites today", "Build calm sites, shipped today");
    expect(segs.map((g) => g.t)).toEqual(["same", "del", "add", "same"]);
    expect(segs[0]!.s).toBe("Build calm ");
    expect(segs[3]!.s.trim()).toBe("today");
    expect(show("one two three", "one two three")).toBe("one two three");
  });

  it("puts both texts back together exactly", () => {
    const a = "The quick brown fox jumps over the lazy dog.";
    const b = "The quick red fox leaps over the dog, again.";
    const segs = wordDiff(a, b);
    expect(segs.filter((g) => g.t !== "add").map((g) => g.s).join("")).toBe(a);
    expect(segs.filter((g) => g.t !== "del").map((g) => g.s).join("")).toBe(b);
  });

  it("gives up gracefully on very long texts", () => {
    const long = "word ".repeat(600);
    expect(wordDiff(long, `${long}more`)).toEqual([
      { t: "del", s: long },
      { t: "add", s: `${long}more` },
    ]);
  });
});

describe("the new chat's starts", () => {
  it("wait for the site's model instead of changing under the pointer", () => {
    expect(quickIntents(null)).toEqual([]);
  });
});
