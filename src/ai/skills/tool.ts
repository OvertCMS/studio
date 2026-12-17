/**
 * load_skill: the on-demand layer of the skills library (./index.ts). A Read-tier tool: it runs at
 * once, needs no approval and changes nothing. It returns one skill's full text, which the model
 * applies as its method for the task at hand.
 *
 * Studio's own skills are compiled in. The template's skill is whatever the site's canvas manifest
 * carries (the store keeps the manifest, src/lib/store.ts `setManifest`), read from the tool
 * environment's store at the moment of the call.
 *
 * tools.ts registers it: `...skillTools` in its TOOLS list and "load_skill" in TOOL_TABLE.read.
 * This module imports only types from tools.ts, so the two never load each other in a cycle.
 */
import { store } from "../../lib/store";
import { allows } from "../../lib/permissions";
import type { Data } from "../../lib/types";
import type { ToolDef } from "../tools";
import { findSkill, skillsFor, type SkillSource, type TemplateSkillSource } from "./index";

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

const idOf = (input: Data) => (typeof input.id === "string" ? input.id : "");

export const skillTools: ToolDef[] = [
  {
    name: "load_skill",
    tier: "read",
    description:
      "Returns the full text of one skill from the Skills index in your instructions: Studio's playbooks for page composition, visual hierarchy, motion, copy, images, structure, search, accessibility, conversion, publishing, languages and landing pages, plus the site template's own skill when it has one and any custom skills added in this browser. Call it before work the index matches.",
    input_schema: {
      type: "object",
      properties: { id: { type: "string", description: "The skill's id from the index, e.g. page-composition, template for the site template's skill, or custom-… for one added in this browser." } },
      required: ["id"],
      additionalProperties: false,
    },
    // Anyone signed in with a known role may read them: they are guidance, not data of the site.
    allowed: (user) => allows(user, "site.read"),
    describe: (env, input) => {
      const s = findSkill(idOf(input), env.store.manifest);
      return s ? `Read skill · ${s.title}` : "Read a skill";
    },
    run: async (env, input) => {
      const id = idOf(input);
      const s = findSkill(id, env.store.manifest);
      if (!s) {
        const ids = skillsFor(env.store.manifest).map((x) => x.id);
        const why = id.trim().toLowerCase() === "template" ? "This site's template has no skill of its own" : `There is no skill "${id}"`;
        throw new Error(`${why}. Valid ids: ${ids.join(", ")}.`);
      }
      return { output: s.body, summary: `Read skill · ${s.title}` };
    },
  },
];
