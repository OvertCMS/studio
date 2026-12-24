/**
 * Agentic Code Workspace, Build Verification & Web Fetch tools.
 *
 * Gives the Studio AI agent full control over the managed Astro client codebase (list, read,
 * search, write, edit, delete, build & verify preview, plus Git-backed undo on every file edit)
 * alongside SSRF-safe `web_fetch` so the agent can design, edit, and debug entire static websites
 * seamlessly with OvertCMS Core.
 */
import { allows } from "../../lib/permissions";
import { isWorkspaceAvailable, workspaceApi, type WorkspaceFileEdit, refreshPreview } from "../../lib/workspace";
import type { Data } from "../../lib/types";
import { int, obj, str, text, ToolError, type ToolDef, type ToolEnv } from "./kit";

const noWorkspace = () => (isWorkspaceAvailable() ? null : "No managed site codebase is attached to this Studio session.");

const canEditCode = (u: Parameters<ToolDef["allowed"]>[0]) => allows(u, "entries.create") || allows(u, "entries.publish");

const requirePath = (input: Data) => {
  const p = text(input.path).trim();
  if (!p) throw new ToolError("Provide a relative file path (for example `src/pages/index.astro`).");
  return p;
};

/** Maps a workspace path to a plain human site area for chat step pills (full path stays in expandable tool details). */
function humanArea(path: string): string {
  const p = path.toLowerCase();
  if (/\.(md|markdown)$/i.test(p)) return path.split("/").pop() || "markdown document";
  if (p.includes("style") || p.endsWith(".css") || p.endsWith(".scss")) return "site styles";
  if (p.includes("layout") || p.includes("base.astro") || p.includes("render.")) return "site layout";
  if (p.includes("footer")) return "footer";
  if (p.includes("header") || p.includes("nav")) return "navigation";
  if (p.includes("pages/index")) return "homepage";
  if (p.includes("pages/")) return "page template";
  if (p.includes("component")) return "site component";
  if (p.includes("config")) return "site configuration";
  if (p.startsWith("public/")) return "site asset";
  return "site design";
}

async function runWorkspace<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new ToolError(err instanceof Error ? err.message : String(err));
  }
}

export const listFilesTool: ToolDef = {
  name: "list_files",
  tier: "read",
  description: "List files in the site's Astro client codebase (excluding node_modules, .git, and build output). Optional `dir` narrows to a subfolder like `src`, and `pattern` filters by glob (e.g. `*.astro`, `src/**/*.css`).",
  input_schema: obj({
    dir: str("Optional subfolder inside the workspace, e.g. `src` or `src/components`."),
    pattern: str("Optional glob filter, e.g. `*.astro`, `*.css`, or `src/**/*.ts`."),
  }),
  allowed: (u) => Boolean(u),
  unfit: noWorkspace,
  describe: () => "Inspecting site structure",
  async run(_env, input) {
    const dir = text(input.dir).trim() || undefined;
    const pattern = text(input.pattern).trim() || undefined;
    const files = await runWorkspace(() => workspaceApi.listFiles(dir, pattern));
    return {
      output: { count: files.length, files: files.map((f) => f.path) },
      summary: "Inspected site structure",
    };
  },
};

export const readFileTool: ToolDef = {
  name: "read_file",
  tier: "read",
  description: "Read a file from the site's Astro codebase with line numbers. Always read a file before editing it.",
  input_schema: obj(
    {
      path: str("Relative path inside the workspace, e.g. `src/components/Footer.astro`."),
      startLine: int("Optional 1-based start line."),
      endLine: int("Optional 1-based end line (inclusive)."),
    },
    ["path"],
  ),
  allowed: (u) => Boolean(u),
  unfit: noWorkspace,
  describe: (_env, input) => `Reading ${humanArea(text(input.path))}`,
  async run(_env, input) {
    const path = requirePath(input);
    const startLine = typeof input.startLine === "number" ? input.startLine : undefined;
    const endLine = typeof input.endLine === "number" ? input.endLine : undefined;
    const res = await runWorkspace(() => workspaceApi.readFile(path, startLine, endLine));
    return {
      output: res,
      summary: `Read ${humanArea(res.path)}`,
    };
  },
};

export const searchFilesTool: ToolDef = {
  name: "search_files",
  tier: "read",
  description: "Search across the site's Astro codebase for text or a case-insensitive regex. Supports optional `dir`, `glob` (e.g. `*.astro`, `*.{ts,css}`), and `contextLines` (0–3 surrounding lines) so you can pinpoint and inspect code in one call.",
  input_schema: obj(
    {
      query: str("Text or case-insensitive regex to search for."),
      dir: str("Optional subfolder to narrow search, e.g. `src`."),
      glob: str("Optional file glob filter, e.g. `*.astro` or `*.{ts,css}`."),
      contextLines: int("Optional surrounding context lines (0–3) returned with each match."),
    },
    ["query"],
  ),
  allowed: (u) => Boolean(u),
  unfit: noWorkspace,
  describe: (_env, input) => `Searching site for “${text(input.query).slice(0, 32)}”`,
  async run(_env, input) {
    const query = text(input.query).trim();
    if (!query) throw new ToolError("Provide a search query.");
    const dir = text(input.dir).trim() || undefined;
    const glob = text(input.glob).trim() || undefined;
    const contextLines = typeof input.contextLines === "number" ? input.contextLines : undefined;
    const hits = await runWorkspace(() => workspaceApi.search(query, dir, { glob, contextLines }));
    return {
      output: { count: hits.length, hits },
      summary: "Searched site",
    };
  },
};

export const getBuildStatusTool: ToolDef = {
  name: "get_build_status",
  tier: "read",
  description: "Check whether the site's Astro codebase is initialized, its current preview URL, head Git commit, and file count.",
  input_schema: obj({}),
  allowed: (u) => Boolean(u),
  unfit: noWorkspace,
  describe: () => "Checking site build status",
  async run() {
    const status = await runWorkspace(() => workspaceApi.status());
    return {
      output: status,
      summary: status.hasPreview ? "Preview is built" : "Preview not built yet",
    };
  },
};

export const writeFileTool: ToolDef = {
  name: "write_file",
  tier: "draft",
  description: "Create or overwrite a file in the site's Astro codebase (`src/` or `public/`), or a local Markdown document in `docs/`. Creates parent directories automatically and records a Git commit for undo. For standalone planning documents like a content calendar, site ideas, brief, or plan, write `.md` files under `docs/` (e.g. `docs/site-ideas.md`) — Studio renders them directly in the Canvas and keeps them strictly local without flagging unpublished site changes or pushing to the CMS. Run `build_preview` once when the code work is done, not after each edit.",
  input_schema: obj(
    {
      path: str("Relative file path inside the workspace, e.g. `src/components/Hero.astro`."),
      content: str("Full file contents."),
    },
    ["path", "content"],
  ),
  allowed: canEditCode,
  unfit: noWorkspace,
  describe: (_env, input) => `Updating ${humanArea(text(input.path))}`,
  async run(env: ToolEnv, input) {
    const path = requirePath(input);
    // A cut-off or malformed call must not empty the file.
    if (typeof input.content !== "string") throw new ToolError("`content` is missing: send the file's full text (an empty string empties it on purpose). Nothing was written.");
    const content = input.content;
    const res = await runWorkspace(() => workspaceApi.writeFile(path, content));
    if (res.prevCommit) {
      const sha = res.prevCommit;
      const after = res.commit;
      env.compensate(`Revert ${humanArea(res.path)}`, async () => {
        await workspaceApi.revert(sha, after);
        await refreshPreview();
      });
    }
    const mdTab = /\.(md|markdown)$/i.test(res.path)
      ? ({ id: `doc:${res.path}`, kind: "document", title: res.path.split("/").pop() || res.path, path: res.path } as const)
      : undefined;
    return {
      output: res,
      summary: `Updated ${humanArea(res.path)}`,
      ...(mdTab ? { tab: mdTab } : {}),
    };
  },
};

export const editFileTool: ToolDef = {
  name: "edit_file",
  tier: "draft",
  description: "Replace exact text inside an existing file in `src/`, `public/`, or `docs/`. Pass either `target` + `replacement` for one edit, or `edits: [{ target, replacement, replaceAll? }]` to apply multiple atomic edits to the same file in a single call. Always read the file first so `target` matches verbatim including whitespace.",
  input_schema: obj(
    {
      path: str("Relative file path inside `src/`, `public/`, or `docs/`."),
      target: str("Exact existing text to replace (for a single edit)."),
      replacement: str("Replacement text (use empty string to delete `target`)."),
      replaceAll: { type: "boolean", description: "Set true to replace every occurrence of `target` in the file." },
      edits: {
        type: "array",
        description: "Optional list of multiple atomic `{ target, replacement, replaceAll? }` edits to apply sequentially in one call.",
        items: obj(
          {
            target: str("Exact existing text to replace."),
            replacement: str("Replacement text."),
            replaceAll: { type: "boolean", description: "Replace all occurrences." },
          },
          ["target", "replacement"],
        ),
      },
    },
    ["path"],
  ),
  allowed: canEditCode,
  unfit: noWorkspace,
  describe: (_env, input) => `Updating ${humanArea(text(input.path))}`,
  async run(env: ToolEnv, input) {
    const path = requirePath(input);
    const rawEdits = Array.isArray(input.edits) ? input.edits : null;
    let res;
    if (rawEdits && rawEdits.length > 0) {
      const edits: WorkspaceFileEdit[] = rawEdits.map((e, i) => {
        const rec = (e && typeof e === "object" ? e : {}) as Record<string, unknown>;
        const target = typeof rec.target === "string" ? rec.target : "";
        if (!target) throw new ToolError(`Edit ${i + 1} is missing exact \`target\` text.`);
        return {
          target,
          replacement: typeof rec.replacement === "string" ? rec.replacement : "",
          replaceAll: rec.replaceAll === true,
        };
      });
      res = await runWorkspace(() => workspaceApi.editFileBatch(path, edits));
    } else {
      const target = typeof input.target === "string" ? input.target : "";
      if (!target) throw new ToolError("Provide exact `target` text (or an `edits` array) to replace.");
      const replacement = typeof input.replacement === "string" ? input.replacement : "";
      const replaceAll = input.replaceAll === true;
      res = await runWorkspace(() => workspaceApi.editFile(path, target, replacement, replaceAll));
    }
    if (res.prevCommit) {
      const sha = res.prevCommit;
      const after = res.commit;
      env.compensate(`Revert ${humanArea(res.path)}`, async () => {
        await workspaceApi.revert(sha, after);
        await refreshPreview();
      });
    }
    const mdTab = /\.(md|markdown)$/i.test(res.path)
      ? ({ id: `doc:${res.path}`, kind: "document", title: res.path.split("/").pop() || res.path, path: res.path } as const)
      : undefined;
    return {
      output: res,
      summary: `Updated ${humanArea(res.path)}`,
      ...(mdTab ? { tab: mdTab } : {}),
    };
  },
};

export const deleteFileTool: ToolDef = {
  name: "delete_file",
  tier: "draft",
  description: "Delete a file from the site's Astro codebase. Records a Git commit for undo.",
  input_schema: obj({ path: str("Relative file path to delete.") }, ["path"]),
  allowed: canEditCode,
  unfit: noWorkspace,
  describe: (_env, input) => `Removing ${humanArea(text(input.path))}`,
  async run(env: ToolEnv, input) {
    const path = requirePath(input);
    const res = await runWorkspace(() => workspaceApi.deleteFile(path));
    if (res.prevCommit) {
      const sha = res.prevCommit;
      const after = res.commit;
      env.compensate(`Restore ${humanArea(res.path)}`, async () => {
        await workspaceApi.revert(sha, after);
        await refreshPreview();
      });
    }
    return {
      output: res,
      summary: `Removed ${humanArea(res.path)}`,
    };
  },
};

export const buildPreviewTool: ToolDef = {
  name: "build_preview",
  tier: "draft",
  description: "Build the Astro static site and refresh the live interactive preview browser beside the chat. Always call this after editing code files (or when you want to verify your changes compile cleanly). If `ok` is false, read `output` and fix the error before replying. `problems` lists what is wrong across the whole built site (broken links, missing or repeated titles, pages the sitemap leaves out, forms that post nowhere, sample addresses): fix those your work caused.",
  input_schema: obj({}),
  allowed: canEditCode,
  unfit: noWorkspace,
  describe: () => "Building site preview",
  async run() {
    const res = await runWorkspace(() => workspaceApi.build("preview"));
    if (!res.ok) {
      return {
        output: res,
        summary: "Could not build preview",
      };
    }
    return {
      output: {
        ok: true,
        previewUrl: res.previewUrl,
        durationMs: res.durationMs,
        ...(typeof res.pageCount === "number" ? { pageCount: res.pageCount } : {}),
        ...(typeof res.jsBytes === "number" ? { jsBytes: res.jsBytes } : {}),
        ...(res.problems?.length ? { problems: res.problems } : {}),
      },
      summary: `Built preview in ${(res.durationMs / 1000).toFixed(1)}s${typeof res.pageCount === "number" ? ` (${res.pageCount} page${res.pageCount === 1 ? "" : "s"})` : ""}${res.problems?.length ? ` · ${res.problems.length} to look at` : ""}`,
    };
  },
};

export const webFetchTool: ToolDef = {
  name: "web_fetch",
  tier: "read",
  description: "Fetch a public webpage or reference URL and extract its title, meta description, readable text, and structured design signals (theme color, fonts, color palette hints, heading outline, navigation links, and image URLs). Use whenever the person shares a link for design inspiration, brand context, or reference.",
  input_schema: obj({ url: str("Public http(s) URL to fetch.") }, ["url"]),
  allowed: (u) => Boolean(u),
  unfit: noWorkspace,
  describe: (_env, input) => {
    try {
      return `Fetching ${new URL(text(input.url)).host}`;
    } catch {
      return "Fetching webpage";
    }
  },
  async run(_env, input) {
    const raw = text(input.url).trim();
    if (!/^https?:\/\//i.test(raw)) throw new ToolError("Provide a valid public http(s) URL.");
    const res = await runWorkspace(() => workspaceApi.webFetch(raw));
    return {
      output: res,
      summary: `Fetched ${res.title || new URL(res.url).host}`,
    };
  },
};

export const WORKSPACE_TOOLS: ToolDef[] = [
  listFilesTool,
  readFileTool,
  searchFilesTool,
  getBuildStatusTool,
  webFetchTool,
  writeFileTool,
  editFileTool,
  deleteFileTool,
  buildPreviewTool,
];
