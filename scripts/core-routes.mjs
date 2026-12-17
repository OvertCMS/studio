#!/usr/bin/env node
/**
 * Refreshes test/fixtures/core-admin-routes.json from a running OvertCMS Core: every method and
 * path its `/admin-api/v1/openapi.json` lists. Routes added to the fixture by hand (`handAdded`,
 * for routes Core serves but its openapi.json leaves out) are kept.
 *
 *   node scripts/core-routes.mjs http://127.0.0.1:8080
 *
 * No dependencies. Then run `npm test`: test/api-routes.test.ts fails until src/lib/endpoints.ts
 * has exactly these routes.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const base = (process.argv[2] ?? "").replace(/\/+$/, "");
if (!/^https?:\/\//.test(base)) {
  console.error("Usage: node scripts/core-routes.mjs <core-url>");
  process.exit(2);
}
const file = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures", "core-admin-routes.json");
const res = await fetch(`${base}/admin-api/v1/openapi.json`, { headers: { Accept: "application/json" } });
if (!res.ok) {
  console.error(`openapi.json: HTTP ${res.status}`);
  process.exit(1);
}
const doc = await res.json();
const routes = [];
for (const [path, ops] of Object.entries(doc.paths ?? {}))
  for (const [method, op] of Object.entries(ops))
    if (["get", "post", "put", "patch", "delete"].includes(method)) routes.push({ method: method.toUpperCase(), path, operationId: op.operationId });
routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
let previous = {};
try {
  previous = JSON.parse(readFileSync(file, "utf8"));
} catch {
  // A new fixture.
}
const out = {
  source: "GET /admin-api/v1/openapi.json from OvertCMS Core built from current source",
  coreVersion: doc.info?.version ?? "",
  checked: previous.checked ?? "",
  note: previous.note ?? "",
  routes,
  handAdded: previous.handAdded ?? [],
};
writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
console.log(`${routes.length} routes from ${base} (Core ${out.coreVersion}); ${out.handAdded.length} added by hand.`);
