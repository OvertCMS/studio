/** Headless forms without a screen: the editor's draft and patch, the address and code, the columns. */
import { describe, expect, it } from "vitest";
import { ApiError } from "../src/lib/api";
import { columnsOf, createInput, draftIssues, draftOf, fetchSnippet, formAddress, formSlug, formsUnsupported, htmlSnippet, updateInput } from "../src/lib/forms";
import type { Form } from "../src/lib/types";

const form = (extra: Partial<Form> = {}): Form => ({
  id: "f1",
  siteId: "s",
  slug: "contact",
  name: "Contact",
  status: "active",
  fields: [
    { key: "email", label: "Email", type: "email", required: true },
    { key: "topic", type: "select", options: ["sales", "support"] },
  ],
  settings: { honeypotField: "_gotcha", successMessage: "Thank you for your submission.", rateLimitPerMinute: 10, allowedOrigins: [], notifyEmails: [] },
  version: 3,
  createdAt: "",
  updatedAt: "",
  ...extra,
});

describe("the form editor's draft", () => {
  it("sends nothing when nothing changed", () => {
    const f = form();
    expect(updateInput(draftOf(f), f)).toBeNull();
  });

  it("sends only the settings that changed", () => {
    const f = form();
    expect(updateInput({ ...draftOf(f), redirectUrl: "/thanks", minSubmitSeconds: "2" }, f)).toEqual({ expectedVersion: 3, settings: { redirectUrl: "/thanks", minSubmitMs: 2000 } });
  });

  it("never shows a saved CAPTCHA secret and keeps it unless a new one is typed", () => {
    const f = form({ hasCaptchaSecret: true, settings: { ...form().settings, captchaProvider: "turnstile", captchaSiteKey: "k" } });
    const d = draftOf(f);
    expect(d.captchaSecret).toBe("");
    expect(updateInput({ ...d, name: "Hello" }, f)).toEqual({ expectedVersion: 3, name: "Hello" });
    expect(JSON.stringify(updateInput({ ...d, captchaSecret: "new-one" }, f))).toContain("new-one");
  });

  it("says what Core would refuse", () => {
    const d = { ...draftOf(null), name: "A", slug: "a", fields: [{ key: "_gotcha", type: "text" as const }] };
    expect(Object.keys(draftIssues(d, null))).toContain("fields.0");
    expect(draftIssues({ ...draftOf(null), name: "", slug: "" }, null)).toHaveProperty("name");
    expect(createInput({ ...draftOf(null), name: " Contact ", slug: "contact" })).toMatchObject({ name: "Contact", slug: "contact" });
    expect(formSlug("Demo Request!")).toBe("demo-request");
  });
});

describe("using a form on the site", () => {
  it("writes the public address, with the site only when there is one", () => {
    expect(formAddress("https://cms.example.com", "contact")).toBe("https://cms.example.com/delivery/v1/forms/contact/submissions");
    expect(formAddress("https://cms.example.com", "contact", "dock")).toBe("https://cms.example.com/delivery/v1/forms/contact/submissions?site=dock");
  });

  it("the code has the spam trap, the token when a least time is set, an Idempotency-Key, and no secret", () => {
    const f = form({ settings: { ...form().settings, minSubmitMs: 1500 } });
    const js = fetchSnippet(f, "https://cms.example.com");
    expect(js).toContain("Idempotency-Key");
    expect(js).toContain("submitToken");
    expect(fetchSnippet(form(), "https://cms.example.com")).not.toContain("submitToken");
    const html = htmlSnippet(form({ name: "x", fields: [{ key: "a", label: '"><script>alert(1)</script>', type: "text" }] }), "https://cms.example.com");
    expect(html).toContain("_gotcha");
    expect(html).not.toContain("<script>alert");
  });
});

describe("the submissions table", () => {
  it("shows declared fields first, then keys only the submissions have", () => {
    expect(columnsOf(form(), ["budget", "email"]).map((c) => c.key)).toEqual(["email", "topic", "budget"]);
  });

  it("tells a Core without forms from a form that is gone", () => {
    expect(formsUnsupported(new ApiError("x", 404, "form_not_found"))).toBe(false);
    expect(formsUnsupported(new ApiError("x", 404, "not_found"))).toBe(true);
    expect(formsUnsupported(new ApiError("x", 403, "forbidden"))).toBe(false);
  });
});
