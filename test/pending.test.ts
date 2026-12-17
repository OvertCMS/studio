import { describe, expect, it } from "vitest";
import { queueAttachment, takeAttachments } from "../src/ai/pending";

describe("Media's Use in chat hand-off", () => {
  const a = { kind: "media" as const, id: "m1", label: "harbour-dusk.webp" };
  const b = { kind: "media" as const, id: "m2", label: "desk-window.webp" };

  it("attaches the file to the next composer of the same site, once", () => {
    queueAttachment("default", a);
    expect(takeAttachments("other")).toEqual([]);
    expect(takeAttachments("default")).toEqual([a]);
    expect(takeAttachments("default")).toEqual([]);
  });

  it("keeps each file once, in the order chosen, and starts over for another site", () => {
    queueAttachment("default", a);
    queueAttachment("default", b);
    queueAttachment("default", a);
    expect(takeAttachments("default")).toEqual([b, a]);
    queueAttachment("default", a);
    queueAttachment("blog", b);
    expect(takeAttachments("default")).toEqual([]);
    expect(takeAttachments("blog")).toEqual([b]);
    expect(takeAttachments(null)).toEqual([]);
  });
});
