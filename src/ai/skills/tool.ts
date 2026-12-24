/**
 * load_skill: the on-demand layer of the skills library (./index.ts). A Read-tier tool: it runs at
 * once, needs no approval and changes nothing. Supports loading one skill (`id`) or several in a
 * single call (`ids`). Studio's own compiled playbooks are tagged so the runtime wraps them in
 * `<skill source="studio">` rather than untrusted `<data>`, while template and custom skills stay
 * delimited as `<data>`.
 */
import { store } from "../../lib/store";
import { allows } from "../../lib/permissions";
import type { Data } from "../../lib/types";
import type { ToolDef } from "../tools";
import { findSkill, skillsFor, type SkillSource, type SourcedSkill, type TemplateSkillSource } from "./index";

/** A skill as Settings › AI › Skills lists it. */
export interface SkillInfo {
  id: string;
  title: string;
  /** The index line: "Use when…". */
  summary: string;
  source: SkillSource;
  /** Length of its full text, in characters. */
  chars: number;
}

/** Every skill the assistant can load for the site open in Studio (or for `manifest`), in index order. */
export function listSkills(manifest: TemplateSkillSource | null = store.manifest): SkillInfo[] {
  return skillsFor(manifest).map((s) => ({ id: s.id, title: s.title, summary: s.summary, source: s.source, chars: s.body.length }));
}

function requestedIds(input: Data): string[] {
  const out: string[] = [];
  if (typeof input.id === "string" && input.id.trim()) out.push(input.id);
  if (Array.isArray(input.ids)) {
    for (const raw of input.ids) {
      if (typeof raw === "string" && raw.trim() && !out.includes(raw)) out.push(raw);
    }
  }
  return out;
}

export const skillTools: ToolDef[] = [
  {
    name: "load_skill",
    tier: "read",
    description:
      "Returns the full text of one or more skills from the Skills index in your instructions. Pass `id` for a single skill or `ids` (array, up to 6) to load several playbooks in one step. Call before design, layout, copy, media, SEO, performance, forms, motion, or schema work.",
    input_schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "One skill id from the index, e.g. design-direction, template, or custom-…." },
        ids: {
          type: "array",
          description: "Multiple skill ids to load in a single call (up to 6).",
          items: { type: "string" },
          minItems: 1,
          maxItems: 6,
        },
      },
      additionalProperties: false,
    },
    // Anyone signed in with a known role may read them: they are guidance, not data of the site.
    allowed: (user) => allows(user, "site.read"),
    describe: (env, input) => {
      const ids = requestedIds(input);
      if (ids.length === 0) return "Read a skill";
      if (ids.length === 1) {
        const s = findSkill(ids[0]!, env.store.manifest);
        return s ? `Read skill · ${s.title}` : "Read a skill";
      }
      const names = ids.map((id) => findSkill(id, env.store.manifest)?.title).filter(Boolean);
      return names.length ? `Read skills · ${names.join(", ")}` : `Read ${ids.length} skills`;
    },
    run: async (env, input) => {
      const ids = requestedIds(input);
      const validIds = skillsFor(env.store.manifest).map((x) => x.id);
      if (ids.length === 0) {
        throw new Error(`Provide id or ids. Valid ids: ${validIds.join(", ")}.`);
      }
      const found: SourcedSkill[] = [];
      for (const raw of ids) {
        const s = findSkill(raw, env.store.manifest);
        if (!s) {
          const why = raw.trim().toLowerCase() === "template" ? "This site's template has no skill of its own" : `There is no skill "${raw}"`;
          throw new Error(`${why}. Valid ids: ${validIds.join(", ")}.`);
        }
        if (!found.some((x) => x.id === s.id)) found.push(s);
      }
      if (found.length === 1) {
        const s = found[0]!;
        return {
          output: s.body,
          summary: `Read skill · ${s.title}`,
          ...(s.source === "studio" ? { skillSource: "studio" as const } : {}),
        };
      }
      const allStudio = found.every((s) => s.source === "studio");
      const combined = found.map((s) => `# ${s.title} (${s.id})\n\n${s.body}`).join("\n\n---\n\n");
      return {
        output: combined,
        summary: `Read skills · ${found.map((s) => s.title).join(", ")}`,
        ...(allStudio ? { skillSource: "studio" as const } : {}),
      };
    },
  },
];
