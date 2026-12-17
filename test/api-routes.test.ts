import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ENDPOINTS, endpoint, type EndpointName } from "../src/lib/endpoints";
import fixture from "./fixtures/core-admin-routes.json";

/**
 * The client's route table against the routes Core publishes (its openapi.json, see
 * scripts/core-routes.mjs), both ways: a route Core adds, renames or drops fails here.
 */
const key = (method: string, path: string) => `${method} ${path}`;
const core = new Set([...fixture.routes, ...(fixture.handAdded as { method: string; path: string }[])].map((r) => key(r.method, r.path)));
const client = new Map(Object.entries(ENDPOINTS).map(([name, [method, path]]) => [key(method, path), name]));

describe("Admin API route parity with Core", () => {
  it("covers every route Core serves", () => {
    const missing = [...core].filter((r) => !client.has(r));
    expect(missing, `routes Core serves that endpoints.ts lacks`).toEqual([]);
  });

  it("has no route Core does not serve", () => {
    const extra = [...client.keys()].filter((r) => !core.has(r));
    expect(extra, `routes in endpoints.ts that Core does not serve`).toEqual([]);
  });

  it("names each route once", () => {
    expect(client.size).toBe(Object.keys(ENDPOINTS).length);
  });

  it("calls every route from a typed function in api.ts", () => {
    const source = readFileSync(join(__dirname, "../src/lib/api.ts"), "utf8");
    const unused = (Object.keys(ENDPOINTS) as EndpointName[]).filter((name) => !source.includes(`"${name}"`));
    expect(unused, "endpoints api.ts never calls").toEqual([]);
  });
});

describe("endpoint()", () => {
  it("fills and encodes parameters", () => {
    expect(endpoint("entries.versionDiff", { siteSlug: "my site", postType: "posts", id: "a/b", from: 1, to: 2 })).toBe("/admin-api/v1/sites/my%20site/collections/posts/entries/a%2Fb/versions/1/diff/2");
  });

  it("adds a query without empty values", () => {
    expect(endpoint("sites.import", { siteSlug: "default" }, { dryRun: true, x: undefined, y: "" })).toBe("/admin-api/v1/sites/default/import?dryRun=true");
    expect(endpoint("audit.list", {}, { cursor: undefined })).toBe("/admin-api/v1/audit-logs");
  });

  it("refuses a missing parameter", () => {
    expect(() => endpoint("users.get", { id: "" })).toThrow(/missing id/);
  });
});
