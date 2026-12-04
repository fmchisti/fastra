import { describe, expect, it } from "vitest";
import { formatRoutes, listRoutes, type RouteRow } from "../../scripts/routes.ts";
import { HttpError } from "../../src/lib/errors.ts";
import { buildTestApp, testEnv } from "../helpers.ts";

const PROBE = "/api/probe";

const buildProbeApp = () =>
  buildTestApp({}, testEnv(), (app) => {
    const rejectAnonymous = async () => {
      throw new HttpError(401, "Authentication required");
    };
    // Needs a user, but its docs do not say so
    app.get(`${PROBE}/undocumented/:id`, { onRequest: rejectAnonymous }, async () => ({}));
    app.post(`${PROBE}/open`, async () => ({}));
  });

describe("pnpm routes", () => {
  it("reports what each route does without credentials, next to what its docs say", async () => {
    const app = await buildProbeApp();
    const rows = await listRoutes(app);
    await app.close();
    const row = (path: string) => rows.find((candidate) => candidate.path === path);

    expect(row(`${PROBE}/undocumented/{id}`)).toMatchObject({
      method: "GET",
      auth: "user",
      documented: "public",
    });
    expect(row(`${PROBE}/open`)).toMatchObject({ method: "POST", auth: "public", documented: "public" });
    expect(row("/api/health")).toMatchObject({ auth: "public", documented: "public" });
  });

  it("finds no route of this project whose docs disagree with it", async () => {
    const app = await buildTestApp();
    const rows = await listRoutes(app);
    await app.close();

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((row) => row.auth !== row.documented)).toEqual([]);
  });

  it("marks only the routes whose docs disagree with them", () => {
    const rows: RouteRow[] = [
      { method: "GET", path: "/api/a", auth: "user", documented: "user", summary: "Protected" },
      // The mistake that matters most: the docs promise a signed-in user, the route never checks for one
      { method: "DELETE", path: "/api/b/{id}", auth: "public", documented: "user", summary: "Unchecked" },
      { method: "GET", path: "/api/c", auth: "public", documented: "public", summary: "Open" },
    ];

    const output = formatRoutes(rows);

    expect(output).toMatch(/DELETE\s+\/api\/b\/\{id\}\s+public\s+Unchecked\s+\[docs say: user\]/);
    expect(output.match(/\[docs say: (user|public)\]/g)).toHaveLength(1);
    expect(output).toContain("1 marked [docs say: ...]");
    expect(formatRoutes(rows.filter((row) => row.auth === row.documented))).not.toContain("marked");
  });
});
