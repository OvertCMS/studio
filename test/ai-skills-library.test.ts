/**
 * The layered skills library: a short index always in the prompt (within its budget), and each
 * skill's full text loaded on demand with load_skill, a Read tool that needs no approval. Every
 * skill stays within 5 KB, has a unique id, and names only tools Studio really has.
 */
import { describe, expect, it } from "vitest";
import { buildDigest, RULES, systemPrompt } from "../src/ai/context";
import { findSkill, INDEX_BUDGET, SKILL_LIMIT, SKILLS, skillIndex, skillsFor } from "../src/ai/skills";
import { listSkills, skillTools } from "../src/ai/skills/tool";
import { TOOL_TABLE, validateInput, type ToolEnv } from "../src/ai/tools";
import { Store } from "../src/lib/store";
import type { Schema, User } from "../src/lib/types";

/** The built-in library, in index order. */
const LIBRARY = [
  "page-composition",
  "design-direction",
  "motion-and-interaction",
  "typography-and-copy",
  "imagery-and-media",
  "site-architecture-and-navigation",
  "seo-and-aeo",
  "web-performance",
  "accessibility",
  "conversion-and-trust",
  "headless-forms",
  "publishing-and-safety",
  "localization",
  "landing-patterns",
  "astro-static-site",
  "overtcms-core-architecture",
];

const loadSkill = skillTools[0]!;
const env = (store = new Store()): ToolEnv => ({ store, api: {} as ToolEnv["api"], listSites: async () => [], compensate: () => undefined });
const user = (role: string): User => ({ id: `u-${role}`, email: `${role}@example.com`, role });

/** Words that look like a tool name: a verb Studio's tools start with, an underscore, more words. */
const TOOLISH = /\b(?:list|get|create|update|add|move|remove|upload|publish|schedule|unpublish|trash|delete|preview|diff|pause|resume|import|test|load|restore|archive|purge|cancel|batch|search|replay|recent|translate|inspect|web|suggest|review|build|write|edit)_[a-z_]+\b/g;
const KNOWN_TOOLS = new Set([...Object.values(TOOL_TABLE).flat(), "load_skill"]);

describe("the index (always in the prompt)", () => {
  const index = skillIndex(skillsFor(null));

  it("lists every skill by id and title with one Use when line, then says to load them", () => {
    for (const s of SKILLS) {
      expect(s.summary, s.id).toMatch(/^Use when [^\n]+\.$/);
      expect(index).toContain(`- ${s.id}: ${s.title}. ${s.summary}`);
    }
    const lines = index.split("\n");
    expect(lines[0]).toBe("# Skills");
    // A two-line preface, the index, then the line that says when to load.
    expect(lines.slice(2, 4).every((l) => l.length > 40 && !l.startsWith("- "))).toBe(true);
    expect(lines[4]).toBe("");
    expect(lines.filter((l) => l.startsWith("- "))).toHaveLength(SKILLS.length);
    const load = lines.at(-1)!;
    expect(load).toMatch(/^Call load_skill\(\{ id \}\) or load_skill\(\{ ids: \[\.\.\.\] \}\) before any design, layout, copy, media, SEO/);
    expect(load).toMatch(/load several in one call when a task spans them/);
  });

  it("stays within its budget, with or without a template skill, whatever the template is called", () => {
    expect(index.length).toBeLessThanOrEqual(INDEX_BUDGET);
    const longest = skillIndex(skillsFor({ name: "W".repeat(500), skill: "Blocks and images." }));
    expect(longest.length).toBeGreaterThan(index.length);
    expect(longest.length).toBeLessThanOrEqual(INDEX_BUDGET);
  });
});

describe("the library (loaded on demand)", () => {
  it("is the twelve built-in skills, in a stable order, with unique ids and titles", () => {
    expect(SKILLS.map((s) => s.id)).toEqual(LIBRARY);
    expect(new Set(SKILLS.map((s) => s.title)).size).toBe(SKILLS.length);
    for (const s of SKILLS) expect(s.id).toMatch(/^[a-z]+(-[a-z]+)*$/);
    expect(skillsFor(null).map((s) => s.source)).toEqual(LIBRARY.map(() => "studio"));
  });

  it("keeps each skill within about 5 KB, and substantial", () => {
    expect(SKILL_LIMIT).toBe(5000);
    for (const s of SKILLS) {
      expect(s.body.length, s.id).toBeLessThanOrEqual(SKILL_LIMIT);
      expect(new TextEncoder().encode(s.body).length, s.id).toBeLessThanOrEqual(5 * 1024);
      expect(s.body.length, s.id).toBeGreaterThan(2000);
    }
  });

  it("names only tools Studio has, and every skill works through them", () => {
    for (const s of SKILLS) {
      const named = s.body.match(TOOLISH) ?? [];
      for (const n of named) expect(KNOWN_TOOLS.has(n), `${s.id} names ${n}`).toBe(true);
      expect(new Set(named).size, s.id).toBeGreaterThanOrEqual(2);
    }
  });

  it("refers to other skills only by ids that exist", () => {
    for (const s of SKILLS) {
      // Strip fenced code blocks before checking parenthesized cross-skill references like (seo-and-aeo).
      const prose = s.body.replace(/```[\s\S]*?```/g, "");
      for (const [, ref] of prose.matchAll(/\(([a-z]+(?:-[a-z]+)+)\)/g)) {
        // Skip CSS keywords like (prefers-reduced-motion) or HTML attributes
        if (ref === "prefers-reduced-motion" || ref === "animation-timeline") continue;
        expect(LIBRARY, `${s.id} → ${ref}`).toContain(ref);
      }
    }
  });

  it("teaches motion honestly: principles with numbers, reduced-motion safety, and no unverified animation claims", () => {
    const motion = findSkill("motion-and-interaction")!.body;
    for (const must of ["Purpose first", "150 to 300ms", "ease-out to enter", "ease-in to exit", "40 to 60ms", "One focal motion per view", "prefers-reduced-motion", "IntersectionObserver", "build_preview"]) expect(motion).toContain(must);
    expect(motion).toMatch(/Never\n- Claim you added, changed, slowed or sped up an animation/);
  });
});

describe("load_skill", () => {
  it("is a Read tool that never asks, with a closed input schema, offered to every known role", () => {
    expect(skillTools).toHaveLength(1);
    expect(loadSkill.name).toBe("load_skill");
    expect(loadSkill.tier).toBe("read");
    expect(loadSkill.prepare).toBeUndefined();
    expect(loadSkill.input_schema).toMatchObject({ type: "object", additionalProperties: false });
    expect(loadSkill.description.length).toBeGreaterThan(20);
    expect(validateInput(loadSkill.input_schema, { id: "page-composition" })).toBeNull();
    expect(validateInput(loadSkill.input_schema, { ids: ["design-direction", "seo-and-aeo"] })).toBeNull();
    expect(validateInput(loadSkill.input_schema, { id: "page-composition", extra: 1 })).toMatch(/not a known argument/);
    for (const role of ["owner", "admin", "editor", "writer", "viewer"]) expect(loadSkill.allowed(user(role)), role).toBe(true);
    expect(loadSkill.allowed(null)).toBe(false);
    expect(loadSkill.allowed(user("superuser"))).toBe(false);
  });

  it("returns the skill's full text, with a receipt naming it", async () => {
    for (const s of SKILLS) {
      const out = await loadSkill.run(env(), { id: s.id });
      expect(out.output, s.id).toBe(s.body);
      expect(out.summary).toBe(`Read skill · ${s.title}`);
      expect(loadSkill.describe(env(), { id: s.id })).toBe(`Read skill · ${s.title}`);
      expect(out.tab).toBeUndefined();
    }
    expect((await loadSkill.run(env(), { id: "page-composition" })).summary).toBe("Read skill · Page composition");
  });

  it("forgives the spelling of an id, or a title", async () => {
    for (const id of [" Page-Composition ", "page_composition", "Page composition"]) expect((await loadSkill.run(env(), { id })).output, id).toBe(findSkill("page-composition")!.body);
  });

  it("refuses an unknown id with a clear error that lists the valid ones", async () => {
    await expect(loadSkill.run(env(), { id: "parallax-wizardry" })).rejects.toThrow(`There is no skill "parallax-wizardry". Valid ids: ${LIBRARY.join(", ")}.`);
    await expect(loadSkill.run(env(), { id: "" })).rejects.toThrow(/Valid ids: page-composition/);
    expect(loadSkill.describe(env(), { id: "nope" })).toBe("Read a skill");
    expect(loadSkill.describe(env(), {})).toBe("Read a skill");
  });
});

describe("listSkills (for Settings › AI › Skills)", () => {
  it("lists id, title, summary, source and size, in index order", () => {
    const list = listSkills(null);
    expect(list.map((s) => s.id)).toEqual(LIBRARY);
    for (const [i, s] of list.entries()) {
      expect(Object.keys(s).sort()).toEqual(["chars", "id", "source", "summary", "title"]);
      expect(s).toEqual({ id: SKILLS[i]!.id, title: SKILLS[i]!.title, summary: SKILLS[i]!.summary, source: "studio", chars: SKILLS[i]!.body.length });
    }
    // With no argument it reads the manifest Studio keeps for the open site (none here).
    expect(listSkills()).toEqual(list);
  });
});

describe("the system prompt", () => {
  it("is RULES, then the skills index, then the site digest", () => {
    const schema = { postTypes: [], components: [] } as unknown as Schema;
    const digest = buildDigest({ site: { slug: "default", name: "Dock", baseUrl: "https://example.com", locales: ["en"], defaultLocale: "en" }, schema });
    const index = skillIndex(skillsFor(null));
    expect(systemPrompt(digest, null)).toBe(`${RULES}\n\n${index}\n\n# The site\n\n${digest}`);
    const p = systemPrompt(digest, null);
    expect(p.indexOf(RULES)).toBe(0);
    expect(p.indexOf(index)).toBeGreaterThan(RULES.length - 1);
    expect(p.indexOf("# The site")).toBeGreaterThan(p.indexOf(index) + index.length - 1);
  });
});
