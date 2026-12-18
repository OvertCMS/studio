/** The chat's steps in Claude Code's grammar: run summaries, running and failed labels, and word counts. */
import { describe, expect, it } from "vitest";
import { activeLabel, countDiff, editedTitle, entryWords, stepLabel, summarize, textWords, wordsOf, workedLabel, type StepItem } from "../src/ai/steps";

const step = (label: string, extra: Partial<StepItem> = {}): StepItem => ({ kind: "tool", id: label, name: "get_entry", tier: "read", status: "done", label, input: {}, ...extra });
const page = (name: string) => ({ name, noun: "page", nouns: "pages" });
const post = (name: string) => ({ name, noun: "post", nouns: "posts" });

describe("a run's line", () => {
  it("joins the receipts by verb, in the order the verbs came, only the first capitalised", () => {
    const run = [step("Listed 5 pages"), step("Read Home", { subject: page("Home") }), step("Updated Home · Hero", { subject: page("Home") })];
    expect(summarize(run)).toBe("Listed 5 pages, read Home, updated Home");
  });

  it("names one thing once, and counts several by their noun", () => {
    expect(summarize([step("Updated Home · Hero", { subject: page("Home") }), step("Updated Home · About", { subject: page("Home") })])).toBe("Updated Home");
    expect(summarize([step("Read Home", { subject: page("Home") }), step("Read Now", { subject: page("Now") }), step("Read Blog", { subject: page("Blog") })])).toBe("Read 3 pages");
    expect(summarize([step("Updated A week", { subject: post("A week") }), step("Updated Pricing", { subject: post("Pricing") })])).toBe("Updated 2 posts");
    expect(summarize([step("Read Home", { subject: page("Home") }), step("Read Hello", { subject: post("Hello") })])).toBe("Read 2 items");
    // Without a subject (an older chat), the receipt's object is the thing.
    expect(summarize([step("Read Home"), step("Read Home")])).toBe("Read Home");
  });

  it("says the site's code steps in plain words: its areas by name, a repeated build once", () => {
    const code = (label: string) => step(label, { name: "edit_file", input: { path: "src/layouts/Base.astro" } });
    expect(summarize([code("Updated site layout"), code("Built preview in 1.6s")])).toBe("Updated site layout, built preview in 1.6s");
    expect(summarize([code("Updated site layout"), code("Updated site styles"), code("Built preview in 1.6s"), code("Built preview in 2.1s")])).toBe("Updated site layout and site styles, built preview in 2.1s");
    expect(summarize([code("Read site layout"), code("Read site styles"), code("Read footer")])).toBe("Read site layout, site styles and footer");
    expect(summarize([code("Updated site layout"), code("Could not build preview")])).toBe("Updated site layout, could not build preview");
  });

  it("keeps one listing as it is, and counts several as collections", () => {
    expect(summarize([step("Listed 5 pages"), step("Read Home")])).toBe("Listed 5 pages, read Home");
    expect(summarize([step("Listed 5 pages"), step("Listed 3 posts")])).toBe("Listed 2 collections");
  });

  it("puts block steps on their page", () => {
    const block = (label: string, name: string) => step(label, { name: "add_block", subject: { name, noun: "section", nouns: "sections", page: "Home" } });
    expect(summarize([block("Added Text section to Home", "Text section to Home"), block("Added FAQ section to Home", "FAQ section to Home")])).toBe("Added 2 sections to Home");
  });

  it("is the receipt itself for one step", () => {
    expect(summarize([step("Updated Home · Hero")])).toBe("Updated Home · Hero");
    // On the line, a block's quoted heading is left to the detail; a created page keeps its name.
    expect(summarize([step("Updated Home · Hero “hi, i'm theo — building…”")])).toBe("Updated Home · Hero");
    expect(summarize([step("Created page “About”")])).toBe("Created page “About”");
    expect(summarize([step("Updated Home · Hero", { status: "error" })])).toBe("Could not update Home · Hero");
  });

  it("says what failed or was cancelled, apart from what was done", () => {
    const run = [step("Read Home", { subject: page("Home") }), step("Updated Home · Hero", { status: "error", subject: page("Home") })];
    expect(summarize(run)).toBe("Read Home, could not update Home");
    expect(summarize([step("Read Home"), step("Publish 1 change", { status: "cancelled" })])).toBe("Read Home, cancelled · Publish 1 change");
  });
});

describe("a step's own words", () => {
  it("runs in -ing, fails as Could not, waits for the person", () => {
    expect(stepLabel(step("Updated Home · Hero", { status: "running" }))).toBe("Updating Home · Hero…");
    expect(stepLabel(step("Updated Home · Hero", { status: "error" }))).toBe("Could not update Home · Hero");
    expect(stepLabel(step("Published 1 change", { status: "awaiting" }))).toBe("Waiting for your approval…");
    expect(stepLabel(step("Read Home"))).toBe("Read Home");
  });

  it("a working run shows the step at work, or the wait for an approval", () => {
    expect(activeLabel([step("Listed 5 pages"), step("Read Home", { status: "running" })])).toBe("Reading Home…");
    expect(activeLabel([step("Listed 5 pages"), step("Published 1 change", { status: "awaiting" })])).toBe("Waiting for your approval…");
    expect(activeLabel([step("Listed 5 pages")])).toBeNull();
  });

  it("summarizes a finished run concisely as Worked for Xs · N steps", () => {
    expect(workedLabel([step("Read Home", { startedAt: 1000, endedAt: 9200 })])).toBe("Worked for 8s · 1 step");
    expect(workedLabel([step("Read Home", { startedAt: 1000, endedAt: 5000 }), step("Built preview", { startedAt: 5000, endedAt: 66000 })])).toBe("Worked for 1m 5s · 2 steps");
    expect(workedLabel([step("Read Home", { startedAt: 1000, endedAt: 3000 }), step("Build", { status: "error", startedAt: 3000, endedAt: 5000 })])).toBe("Worked for 4s · 2 steps · 1 issue");
    expect(workedLabel([step("Read Home"), step("Updated Home")])).toBe("Worked · 2 steps");
  });
});

describe("words added and removed", () => {
  it("counts by the longest common run of words, not by position", () => {
    expect(countDiff(["hi", "i'm", "theo"], ["hi", "i'm", "theo", "building", "calm", "useful", "software"])).toEqual({ added: 4, removed: 0 });
    expect(countDiff(["building", "calm", "useful", "software"], ["making", "small", "things", "that", "last"])).toEqual({ added: 5, removed: 4 });
    expect(countDiff(["a", "b", "c", "d"], ["a", "x", "c", "d"])).toEqual({ added: 1, removed: 1 });
    expect(countDiff(["same"], ["same"])).toEqual({ added: 0, removed: 0 });
    expect(countDiff([], ["new", "words"])).toEqual({ added: 2, removed: 0 });
  });

  it("reads every text leaf, blocks included, and skips ids, addresses, types and symbols", () => {
    const data = { title: "Home", blocks: [{ id: "01HZX3", type: "hero", heading: "hi, i'm theo — building 👋", image: { url: "https://cdn.example.com/a.webp", alt: "A harbour" } }], pageId: "p-1", href: "/blog" };
    expect(textWords(data)).toEqual(["Home", "hi", "i'm", "theo", "building", "A", "harbour"]);
  });

  it("an entry's change: words of the text before and after; created and removed entries count whole", () => {
    const before = { data: { blocks: [{ heading: "hi, i'm theo 👋" }] } };
    const after = { data: { blocks: [{ heading: "hi, i'm theo — building calm, useful software 👋" }] } };
    expect(entryWords(before, after)).toEqual({ added: 4, removed: 0 });
    expect(entryWords(null, { data: { title: "A week of small fixes" } })).toEqual({ added: 5, removed: 0 });
    expect(entryWords({ data: { title: "Gone now" } }, { data: { title: "Gone now" }, removed: true })).toEqual({ added: 0, removed: 2 });
  });

  it("sums a run's words and names the Edited card by what changed", () => {
    expect(wordsOf([{ words: { added: 4, removed: 1 } }, {}, { words: { added: 2, removed: 0 } }])).toEqual({ added: 6, removed: 1 });
    expect(editedTitle([{ noun: "page", nouns: "pages" }])).toBe("Edited 1 page");
    expect(editedTitle([{ noun: "page", nouns: "pages" }, { noun: "page", nouns: "pages" }])).toBe("Edited 2 pages");
    expect(editedTitle([{ noun: "page", nouns: "pages" }, { noun: "post", nouns: "posts" }])).toBe("Edited 2 entries");
  });
});
