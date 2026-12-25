/**
 * What a static site's workspace may hold, the same everywhere a site's code lives: OvertCMS Cloud
 * (`studio_workspace.go`), the desktop app (`src-tauri/src/server/workspace.rs`) and the web build's
 * dev middleware (`scripts/workspace-middleware.ts`, which imports these). Studio's code checks a
 * file against them before it sends one to Cloud, so a sync says up front what Cloud would refuse.
 */

export const ALLOWED_SRC_EXT = new Set([".astro", ".css", ".scss", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".json", ".md", ".mdx", ".svg", ".txt", ".html"]);
export const ALLOWED_DOC_EXT = new Set([".md", ".markdown"]);
export const ALLOWED_PUBLIC_EXT = new Set([".svg", ".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif", ".ico", ".woff2", ".woff", ".ttf", ".otf", ".mp4", ".webm", ".mp3", ".ogg", ".wav", ".pdf", ".txt", ".xml", ".json", ".webmanifest", ".css", ".js"]);

export const MAX_FILE_BYTES = 256 * 1024;
/** One image, font or other binary file sent to Cloud's copy of the code. */
export const MAX_BINARY_UPLOAD_BYTES = 4 * 1024 * 1024;
/** One file of a published site. */
export const MAX_PUBLISHED_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_WORKSPACE_FILES = 300;
export const MAX_WORKSPACE_BYTES = 10 * 1024 * 1024;

export const extOf = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
};

/**
 * True for local planning/notes Markdown files (`docs/*.md`, `src/docs/*.md`, or root `*.md`)
 * that live locally in the site folder and preview in Canvas without counting as unpublished
 * site design/layout changes or syncing to OvertCMS Cloud.
 */
export function isLocalDocPath(path: string): boolean {
  const clean = path.trim().replace(/^\/+/, "");
  if (!clean) return false;
  if (!ALLOWED_DOC_EXT.has(extOf(clean))) return false;
  return clean.startsWith("docs/") || clean.startsWith("src/docs/") || !clean.includes("/");
}

/** True when a local workspace write path is allowed in `docs/` (Markdown notes only). */
export function isLocalWritableDoc(path: string): boolean {
  const clean = path.trim().replace(/^\/+/, "");
  return clean.startsWith("docs/") && ALLOWED_DOC_EXT.has(extOf(clean));
}

/** Why a file cannot be written to a Cloud-synced workspace, or null when it can. */
export function writableProblem(path: string): string | null {
  const ext = extOf(path);
  if (path.startsWith("src/")) return ALLOWED_SRC_EXT.has(ext) ? null : `${ext || "This kind of file"} is not allowed in src/.`;
  if (path.startsWith("public/")) return ALLOWED_PUBLIC_EXT.has(ext) ? null : `${ext || "This kind of file"} is not allowed in public/.`;
  return "Configuration stays as it is on each side; only src/ and public/ sync.";
}
