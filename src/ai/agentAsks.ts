/**
 * What a local AI account (Claude Code, Codex, Antigravity, OpenCode) asks before it acts. Studio's server holds
 * the call (src-tauri/src/server/agent_mcp.rs) and sends its real arguments here; the card is built
 * from those and from what the store knows, never from the agent's words, as for API-key models.
 */
import { canvasApproval, isAdminAddress, knownAdmins } from "../canvas/admin";
import type { Store } from "../lib/store";
import type { Approval } from "./types";

type Row = Approval["rows"][number];
type Input = Record<string, unknown>;

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const list = (v: unknown): Input[] => (Array.isArray(v) ? v.filter((x): x is Input => Boolean(x) && typeof x === "object") : []);

const stripTrailingSeps = (p: string): string => {
  if (!p) return "";
  if (/^\/+$/.test(p)) return "/";
  if (/^[A-Za-z]:[\\/]+$/.test(p)) return p.slice(0, 3);
  return p.replace(/[\\/]+$/, "");
};

const dirnameOf = (p: string): string => {
  const clean = stripTrailingSeps(p);
  if (!clean) return "";
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (idx < 0) return clean;
  if (idx === 0) return clean[0]!;
  if (idx === 2 && /^[A-Za-z]:$/.test(clean.slice(0, 2))) return clean.slice(0, 3);
  return clean.slice(0, idx);
};

/** Verb, button and tone of each lifecycle step Core's tools take. */
const STEPS: Record<string, { does: string; action: string; danger?: boolean }> = {
  publish: { does: "Publish", action: "Publish" },
  published: { does: "Publish", action: "Publish" },
  schedule: { does: "Schedule", action: "Schedule" },
  scheduled: { does: "Schedule", action: "Schedule" },
  unpublish: { does: "Unpublish", action: "Unpublish", danger: true },
  archive: { does: "Archive", action: "Archive", danger: true },
  trash: { does: "Move to trash", action: "Move to trash", danger: true },
  restore: { does: "Restore", action: "Restore" },
};

/** What an agent asks to do outside what it may do unasked. */
const PERMISSIONS: Record<string, string> = {
  command: "run a command",
  execute: "run a command",
  read: "read outside the site folder",
  search: "search outside the site folder",
  edit: "edit files",
  delete: "delete files",
  move: "move files",
  fetch: "open a web address",
  permissions: "have more access",
};

const clip = (s: string) => (s.length > 300 ? `${s.slice(0, 299)}…` : s);

/** A command as one line: some agents send it as its separate words. */
const commandText = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").join(" ").trim() : text(v));

function entryRow(store: Store, postType: string, i: Input): Row {
  const ref = text(i.idOrSlug) || text(i.id) || text(i.slug);
  const e = store.get(ref) ?? store.list(postType).find((x) => x.slug === ref);
  const title = i.data && typeof i.data === "object" ? text((i.data as Input).title) || text((i.data as Input).name) : "";
  return { label: e ? store.label(e) : title || ref || "A new entry", detail: store.postType(postType)?.singularName ?? postType, ...(e ? { mono: store.pathOf(e) ?? e.slug } : ref ? { mono: ref } : {}) };
}

const when = (i: Input): [string, string][] => [...(text(i.scheduledAt) ? ([["Goes live", text(i.scheduledAt)]] as [string, string][]) : []), ...(text(i.unpublishAt) ? ([["Comes down", text(i.unpublishAt)]] as [string, string][]) : [])];

/** The step an entry call takes, from its action, or from the status a new entry asks for. */
const stepOf = (i: Input) => (text(i.op) || text(i.action)).toLowerCase();

export function approvalForAsk(store: Store, who: string, tool: string, input: Input): Approval {
  const site: [string, string] = ["Site", store.site?.name ?? store.slug ?? ""];
  const action = stepOf(input);
  const slug = text(input.slug) || text(input.id);

  if (tool === "read_local_file" || tool === "list_local_dir") {
    const filePath = stripTrailingSeps(text(input.path));
    const dir =
      stripTrailingSeps(text(input.dir)) ||
      (tool === "list_local_dir" ? filePath : dirnameOf(filePath));
    return {
      title: tool === "list_local_dir" ? `Let ${who} list a local folder` : `Let ${who} read a local file`,
      rows: [
        { label: tool === "list_local_dir" ? "Folder" : "File", mono: filePath || dir },
        ...(tool === "read_local_file" && dir && dir !== filePath ? [{ label: "Folder", mono: dir }] : []),
      ],
      facts: [["Access", "Read-only"]],
      action: "Allow once",
      allowSession: true,
      sessionLabel: "Allow folder for this chat",
      sessionKey: `folder:${dir}`,
    };
  }

  // A Canvas tool on a page that is not the site itself (agent_mcp.rs, `canvas_allowed`).
  if (tool === "canvas_page") {
    const page = text(input.page);
    const args = (input.input && typeof input.input === "object" ? input.input : {}) as Input;
    const what = text(args.label) || text(args.ref) || text(args.selector) || "an element";
    const act = text(input.act);
    return canvasApproval({
      who,
      page,
      does: act === "click" ? `click “${clip(what)}”` : act === "type" ? `type in “${clip(what)}”` : "read the page",
      ...(act === "type" ? { detail: text(args.text) || text(args.value) } : {}),
      reads: input.reads === true,
      admin: isAdminAddress(page, knownAdmins()),
    });
  }

  if (tool === "agent_permission") {
    const kind = text(input.kind);
    const command = commandText(input.command);
    const files = Array.isArray(input.files) ? [...new Set(input.files.filter((f): f is string => typeof f === "string" && Boolean(f.trim())))] : [];
    const said = text(input.title).replace(/\?$/, "");
    const details = input.input && typeof input.input === "object" && Object.keys(input.input).length ? JSON.stringify(input.input) : "";
    const does = PERMISSIONS[command ? "command" : kind];
    // What is allowed for the chat is exactly what the card shows, not every command after it.
    const about = command || files.join("\n") || details || said;
    return {
      title: `Let ${who} ${does ?? "use a tool"}`,
      rows: [
        ...(command ? [{ label: "Command", mono: command }] : []),
        ...files.map((f) => ({ label: "File", mono: f })),
        ...(!command && said ? [{ label: said }] : []),
        ...(!command && !files.length && details ? [{ label: "Details", mono: clip(details) }] : []),
      ],
      facts: [
        ...(text(input.cwd) ? ([["Folder", text(input.cwd)]] as [string, string][]) : []),
        ...(text(input.reason) ? ([["Reason", text(input.reason)]] as [string, string][]) : []),
      ],
      action: "Allow once",
      danger: kind === "delete",
      ...(about ? { allowSession: true, sessionLabel: "Allow for this chat", sessionKey: `agent:${kind}:${text(input.cwd)}:${about}` } : {}),
    };
  }

  if (tool === "opencode_permission") {
    const patterns = Array.isArray(input.patterns) ? input.patterns.filter((p): p is string => typeof p === "string") : [];
    const outside = input.permission === "external_directory";
    return {
      title: outside ? `Let ${who} work outside the site folder` : `Let ${who} use ${text(input.permission).replace(/_/g, " ") || "this"}`,
      rows: patterns.map((p) => ({ label: outside ? "Folder" : "For", mono: p })),
      action: "Allow once",
      // For the chat, exactly what the card shows: another command or folder asks again.
      ...(patterns.length ? { allowSession: true, sessionLabel: "Allow for this chat", sessionKey: `opencode:${text(input.permission)}:${patterns.join("\n")}` } : {}),
      danger: outside,
    };
  }

  if (tool === "cms_transition_entry" || tool === "cms_create_entry" || tool === "cms_update_entry") {
    const status = text(input.status).toLowerCase();
    const step = STEPS[tool === "cms_transition_entry" ? action : status] ?? (text(input.scheduledAt) || text(input.unpublishAt) ? STEPS.schedule! : { does: "Change", action: "Allow" });
    return { title: `${step.does} 1 entry`, rows: [entryRow(store, text(input.postType), input)], facts: [site, ...when(input)], action: step.action, danger: step.danger };
  }

  if (tool === "cms_batch_entries") {
    const items = list(input.items);
    const tones: Record<string, Row["tone"]> = { create: "new", update: "changed", trash: "deleted" };
    const rows = items.map((i): Row => {
      const does = stepOf(i);
      const live = STEPS[text(i.status).toLowerCase()];
      const row = entryRow(store, text(input.postType), i);
      return { ...row, detail: [live?.does ?? STEPS[does]?.does ?? (does || "Change"), row.detail].filter(Boolean).join(" · "), tone: tones[does] };
    });
    return { title: `Run ${rows.length} ${rows.length === 1 ? "change" : "changes"} at once`, rows, facts: [site], action: "Run all", danger: items.some((i) => STEPS[stepOf(i)]?.danger) };
  }

  if (tool === "cms_manage_schema") {
    const component = action.endsWith("component");
    const deletes = action.startsWith("delete");
    const n = !component && deletes ? store.list(slug).length : 0;
    const name = (component ? store.component(slug)?.label : store.postType(slug)?.pluralName) ?? (text(input.label) || text(input.pluralName) || text(input.singularName) || slug);
    const noun = component ? "component" : "model";
    const fields = list(input.fields).map((f) => text(f.label) || text(f.key)).filter(Boolean);
    const breaking = input.confirmBreakingChange === true;
    return {
      title: `${deletes ? "Delete" : action.startsWith("create") ? "Create" : "Change"} the ${name} ${noun}`,
      rows: [
        { label: name, mono: slug, tone: deletes ? "danger" : action.startsWith("create") ? "new" : "changed", ...(fields.length ? { detail: fields.join(", ") } : {}) },
        ...(n ? [{ label: n === 1 ? "1 entry uses it" : `${n} entries use it`, tone: "danger" as const }] : []),
        ...(breaking && !deletes ? [{ label: "Fields may be removed or change type, with what they hold", tone: "danger" as const }] : []),
      ],
      facts: [site],
      action: deletes ? `Delete ${noun}` : "Apply",
      danger: deletes || breaking,
      ...(!deletes && !breaking ? { allowSession: true, sessionLabel: "Allow schema edits for this chat", sessionKey: "tool:cms_manage_schema" } : {}),
    };
  }

  if (tool === "cms_manage_forms" && action === "delete") {
    return { title: "Delete a form", rows: [{ label: slug, tone: "danger" }, { label: "Its submissions go with it", tone: "danger" }], facts: [site], action: "Delete form", danger: true };
  }
  if (tool === "cms_manage_redirects" && action === "delete") {
    return { title: "Delete a redirect", rows: [{ label: text(input.fromPath) || text(input.from) || text(input.id) || "Redirect", tone: "danger" }], facts: [site], action: "Delete", danger: true };
  }

  // A tool Core gained since: its name and its arguments, as they are.
  const args = JSON.stringify(input);
  return { title: `Let ${who} run ${tool.replace(/^cms_/, "").replace(/_/g, " ")}`, rows: [{ label: action || tool, mono: clip(args) }], facts: [site], action: "Allow", danger: true };
}
