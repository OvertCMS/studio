/**
 * Packages local starter templates (`blank`, `ledger`, `dock`) into `src-tauri/templates/*.zip`
 * so creating unlimited local sites works offline with zero server dependency.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "src-tauri", "templates");
mkdirSync(outDir, { recursive: true });

function zipDir(srcDir, outZip) {
  rmSync(outZip, { force: true });
  execFileSync(
    "zip",
    [
      "-q",
      "-r",
      outZip,
      ".",
      "-x",
      "node_modules/*",
      "dist/*",
      ".astro/*",
      ".git/*",
      ".preview-dist/*",
      "*.DS_Store",
      "*/.DS_Store",
    ],
    { cwd: srcDir, stdio: "inherit" },
  );
}

// 1. Minimal clean Astro static starter ("blank").
const blankTmp = mkdtempSync(join(tmpdir(), "overtcms-blank-"));
try {
  mkdirSync(join(blankTmp, "src", "pages"), { recursive: true });
  mkdirSync(join(blankTmp, "public"), { recursive: true });
  writeFileSync(
    join(blankTmp, "package.json"),
    JSON.stringify(
      {
        name: "overtcms-site",
        version: "0.1.0",
        private: true,
        type: "module",
        scripts: { dev: "astro dev", build: "astro build", preview: "astro preview" },
        dependencies: { astro: "^5.18.0" },
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    join(blankTmp, "astro.config.mjs"),
    `import { defineConfig } from "astro/config";\nexport default defineConfig({ output: "static" });\n`,
  );
  writeFileSync(
    join(blankTmp, "public", "favicon.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#111"/><circle cx="16" cy="16" r="6" fill="#fff"/></svg>\n`,
  );
  writeFileSync(
    join(blankTmp, "src", "pages", "index.astro"),
    `---
const deliveryUrl = (process.env.OVERTCMS_DELIVERY_URL || (process.env.OVERTCMS_URL ? process.env.OVERTCMS_URL.replace(/\\/+$/, "") + "/delivery/v1" : "http://127.0.0.1:8080/delivery/v1")).replace(/\\/+$/, "");
let siteName = "My Site";
try {
  const res = await fetch(\`\${deliveryUrl}/site\`);
  if (res.ok) {
    const data = await res.json();
    if (data?.site?.name) siteName = data.site.name;
  }
} catch {}
---
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
    <title>{siteName}</title>
    <style>
      :root { color-scheme: light dark; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Inter", sans-serif; background: Canvas; color: CanvasText; padding: 32px; }
      main { max-width: 560px; }
      h1 { margin: 0 0 12px; font-size: 2rem; letter-spacing: -0.03em; }
      p { margin: 0; opacity: 0.72; }
    </style>
  </head>
  <body>
    <main>
      <h1>{siteName}</h1>
      <p>Your local OvertCMS site is live in Studio. Ask in the chat to design pages, add collections, or edit anything here.</p>
    </main>
  </body>
</html>
`,
  );
  zipDir(blankTmp, join(outDir, "blank.zip"));
} finally {
  rmSync(blankTmp, { recursive: true, force: true });
}

// 2. First-party templates from overt-cms-templates (`ledger`, `dock`).
const templatesRoot = resolve(root, "..", "overt-cms-templates", "clients");
for (const slug of ["ledger", "dock"]) {
  const src = join(templatesRoot, slug);
  const out = join(outDir, `${slug}.zip`);
  if (existsSync(join(src, "package.json"))) {
    zipDir(src, out);
  } else if (!existsSync(out)) {
    throw new Error(`Template "${slug}" not found at ${src}`);
  }
}
console.log("Packaged local Studio starter templates: blank, ledger, dock");
