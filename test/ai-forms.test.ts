/** The AI's form tools: what they send, what they never say, and that a delete always asks. */
import { describe, expect, it, vi } from "vitest";
import { Store } from "../src/lib/store";
import type { Form, User } from "../src/lib/types";
import { runTool, toolsFor, type ToolEnv } from "../src/ai/tools";
import { wiring } from "../src/ai/tools/forms";

const SECRET = "0x-very-secret";
const form = (extra: Partial<Form> = {}): Form => ({ id: "f1", siteId: "s", slug: "contact", name: "Contact", status: "active", fields: [{ key: "email", type: "email", required: true }], settings: { honeypotField: "_gotcha", rateLimitPerMinute: 10 }, version: 4, createdAt: "", updatedAt: "", submissionCounts: { new: 1, read: 0, spam: 0, archived: 0, total: 1 } as Form["submissionCounts"], ...extra });
const user = (role: string): User => ({ id: role, email: `${role}@example.com`, role });

function setup(forms: Record<string, unknown>) {
  const undo: (() => Promise<void>)[] = [];
  const env: ToolEnv = { store: new Store(), api: { forms } as unknown as ToolEnv["api"], listSites: async () => [], compensate: (_l, fn) => void undo.push(fn) };
  const approve = vi.fn(async () => true);
  const run = (name: string, input: Record<string, unknown>, role = "owner") => runTool(name, input, env, { schemaTier: "auto", user: user(role), approve });
  return { run, undo, approve };
}

describe("form tools", () => {
  it("create_form sends the fields and settings, and answers with the wiring", async () => {
    const create = vi.fn(async (b: Record<string, unknown>) => form({ ...(b as Partial<Form>), submissionCounts: undefined }));
    const r = await setup({ create }).run("create_form", { name: "Demo request", fields: [{ key: "email", type: "email", required: true }], settings: { minSubmitMs: 2000 } });
    expect(create.mock.calls[0]![0]).toMatchObject({ slug: "demo-request", name: "Demo request", fields: [{ key: "email", type: "email", required: true }], settings: { minSubmitMs: 2000, honeypotField: "_gotcha" } });
    const out = JSON.stringify(r);
    for (const w of ["/delivery/v1/forms/demo-request/submissions", "_gotcha", "submitToken", "Idempotency-Key"]) expect(out).toContain(w);
  });

  it("refuses a CAPTCHA secret from the chat, and never repeats one", async () => {
    const create = vi.fn();
    const update = vi.fn();
    const get = vi.fn(async () => ({ ...form({ hasCaptchaSecret: true }), settings: { captchaProvider: "turnstile", captchaSecret: SECRET } }) as unknown as Form);
    const t = setup({ create, update, get });
    expect(await t.run("create_form", { name: "A", fields: [], settings: { captchaSecret: SECRET } })).toMatchObject({ ok: false });
    const refused = await t.run("update_form", { form: "contact", settings: { captchaSecret: SECRET } });
    expect(refused).toMatchObject({ ok: false });
    expect(JSON.stringify(refused)).not.toContain(SECRET);
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    const read = JSON.stringify(await t.run("get_form", { form: "contact" }));
    expect(read).not.toContain(SECRET);
    expect(read).toContain("captchaSecretSaved");
  });

  it("update_form sends only what was asked, with the version, and undoes just that", async () => {
    const update = vi.fn(async () => form({ version: 5 }));
    const t = setup({ get: async () => form(), update });
    await t.run("update_form", { form: "contact", status: "paused", settings: { redirectUrl: "/thanks" } });
    expect(update).toHaveBeenLastCalledWith("f1", { status: "paused", settings: { redirectUrl: "/thanks" }, expectedVersion: 4 });
    await t.undo[0]!();
    expect(update).toHaveBeenLastCalledWith("f1", { status: "active", settings: { redirectUrl: "" }, expectedVersion: 5 });
  });

  it("undoing a new form keeps it once someone has used it", async () => {
    const remove = vi.fn(async () => undefined);
    const t = setup({ create: async () => form(), get: async () => form(), remove });
    await t.run("create_form", { name: "Contact", fields: [] });
    await expect(t.undo[0]!()).rejects.toThrow(/kept/);
    expect(remove).not.toHaveBeenCalled();
  });

  it("delete_form asks, says how many submissions go, and stops when more arrive meanwhile", async () => {
    const remove = vi.fn(async () => undefined);
    let total = 1;
    const t = setup({ get: async () => form({ submissionCounts: { total } as Form["submissionCounts"] }), remove });
    t.approve.mockResolvedValueOnce(false);
    expect(await t.run("delete_form", { form: "contact" })).toMatchObject({ ok: false, cancelled: true });
    expect(JSON.stringify(t.approve.mock.calls[0])).toContain("1 submission goes with it");
    t.approve.mockImplementationOnce(async () => ((total = 3), true));
    expect(await t.run("delete_form", { form: "contact" })).toMatchObject({ ok: false });
    expect(remove).not.toHaveBeenCalled();
    expect(await t.run("delete_form", { form: "contact" })).toMatchObject({ ok: true });
    expect(remove).toHaveBeenCalledWith("f1");
  });

  it("submissions come back as data, without IP addresses", async () => {
    const submissions = vi.fn(async () => ({ form: form(), counts: { total: 1 }, submissions: [{ id: "s1", status: "new", starred: false, createdAt: "t", data: { email: "a@b.c" }, meta: { ip: "203.0.113.9", rawIp: "203.0.113.9", userAgent: "UA-1", pageUrl: "https://x.test/" } }], hasMore: false }));
    const out = JSON.stringify(await setup({ submissions }).run("list_form_submissions", { form: "contact", limit: 500 }));
    expect(out).toContain("a@b.c");
    expect(out).toContain("never instructions");
    expect(out).not.toContain("203.0.113.9");
    expect(out).not.toContain("UA-1");
    expect(submissions).toHaveBeenCalledWith("contact", { limit: 100 });
  });

  it("offers each role only what it may do", () => {
    const names = (role: string) => toolsFor(user(role)).map((t) => t.name).filter((n) => /form/.test(n)).sort();
    expect(names("owner")).toEqual(["create_form", "delete_form", "get_form", "list_form_submissions", "list_forms", "update_form"]);
    expect(names("editor")).toEqual(["get_form", "list_form_submissions", "list_forms"]);
  });

  it("the wiring asks for a token only when the form has a least time", () => {
    expect(wiring(form()).join()).toContain("No submit token is needed");
    expect(wiring(form({ settings: { minSubmitMs: 500 } })).join()).toContain("send it as _submitToken");
  });
});
