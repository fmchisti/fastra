/**
 * `pnpm routes`: every route with whether it needs a signed-in user, and its summary.
 *
 * Whether a route needs a user is found by asking it: each route gets one request without
 * credentials, and "user" means it answered 401. The OpenAPI document only says what the docs
 * claim, so a route whose docs and behaviour disagree is marked, and the command exits 1.
 *
 * The app is built with the test fakes: it needs no database, Redis, or provider credentials,
 * and the requests reach no real service.
 */
import path from "node:path";
import type { App } from "../src/app.ts";

type Access = "user" | "public";

export interface RouteRow {
  method: string;
  path: string;
  /** What the route does with a request that has no credentials */
  auth: Access;
  /** What `security` in its docs says */
  documented: Access;
  summary: string;
}

const METHODS = [
  ["GET", "get"],
  ["POST", "post"],
  ["PUT", "put"],
  ["PATCH", "patch"],
  ["DELETE", "delete"],
] as const;

/** Stands in for every path parameter. A valid UUID, so a route that validates before its auth hook still runs it. */
const PLACEHOLDER = "00000000-0000-0000-0000-000000000000";

export const listRoutes = async (app: App): Promise<RouteRow[]> => {
  const rows: RouteRow[] = [];
  for (const [routePath, item] of Object.entries(app.swagger().paths ?? {})) {
    for (const [method, key] of METHODS) {
      const operation = item?.[key];
      if (!operation) continue;

      const response = await app.inject({ method, url: routePath.replace(/\{[^}]*\}/g, PLACEHOLDER) });
      rows.push({
        method,
        path: routePath,
        auth: response.statusCode === 401 ? "user" : "public",
        documented: (operation.security ?? []).length > 0 ? "user" : "public",
        summary: operation.summary ?? "",
      });
    }
  }
  return rows;
};

export const formatRoutes = (rows: RouteRow[]): string => {
  const width = (key: "method" | "path" | "auth") => Math.max(...rows.map((row) => row[key].length));
  const lines = rows.map((row) =>
    [
      row.method.padEnd(width("method")),
      row.path.padEnd(width("path")),
      row.auth.padEnd(width("auth")),
      row.auth === row.documented ? row.summary : `${row.summary}  [docs say: ${row.documented}]`,
    ].join("  "),
  );
  const mismatches = rows.filter((row) => row.auth !== row.documented).length;
  return [
    ...lines,
    "",
    `${rows.length} routes. "user" = answers 401 without credentials. Full docs: /api/docs`,
    ...(mismatches > 0
      ? [
          `${mismatches} marked [docs say: ...]: the docs and the route disagree. Correct \`security\` in its docs.ts, or its auth hook.`,
        ]
      : []),
  ].join("\n");
};

const main = async (): Promise<void> => {
  process.env.LOG_LEVEL ??= "silent";
  const { buildTestApp } = await import("../test/helpers.ts");
  const app = await buildTestApp();
  try {
    const rows = await listRoutes(app);
    console.log(formatRoutes(rows));
    if (rows.some((row) => row.auth !== row.documented)) process.exitCode = 1;
  } finally {
    await app.close();
  }
};

const isEntryPoint = process.argv[1] !== undefined && path.resolve(process.argv[1]) === import.meta.filename;
if (isEntryPoint) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
