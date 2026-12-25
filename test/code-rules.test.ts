import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { validateSourceCode } from "../scripts/workspace-middleware";

/** The samples of the desktop app's own test: the dev middleware must answer the same to each. */
function samples(name: "blocked" | "fine"): string[] {
  const rust = readFileSync("src-tauri/src/server/workspace.rs", "utf8");
  const list = new RegExp(`let ${name} = \\[\\n([\\s\\S]*?)\\n {8}\\];`).exec(rust)![1]!;
  return list.split("\n").map((line) => {
    const code = line.trim().replace(/,$/, "");
    return code.startsWith('r#"') ? code.slice(3, -2) : (JSON.parse(code) as string);
  });
}

it("the dev middleware blocks and allows the same code as the desktop app", () => {
  const [blocked, fine] = [samples("blocked"), samples("fine")];
  expect(blocked.length).toBeGreaterThan(20);
  expect(fine.length).toBeGreaterThan(8);
  for (const code of blocked) expect(validateSourceCode("src/pages/index.astro", code), code).not.toBeNull();
  for (const code of fine) expect(validateSourceCode("src/pages/index.astro", code), code).toBeNull();
});
