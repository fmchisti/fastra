# AGENTS.md

The rulebook for this codebase, for developers and AI coding agents (Claude Code, Cursor, Codex, Copilot, Gemini, …).
`CLAUDE.md` and `.cursor/rules` point here. When this file and the code disagree, the existing modules in `src/modules/` are the reference; fix this file.

## Stack

Fastify 5 · TypeScript (strict, ESM, NodeNext) · Zod 4 (validation, types, OpenAPI) · Vitest · Biome · Pino.
<!-- @setup-if orm!=none -->
PostgreSQL through the selected ORM.
<!-- @setup-endif -->
Auth, database (ORM), storage, and Redis sit behind interfaces, and each can be absent. `README.md` lists which ones this project uses.

## Workflow for every task

1. **Read before writing.** Open the files you will change and the closest existing example (a module in `src/modules/`, an existing provider for adapters). Match its structure, naming, and comment style.
2. **Plan the smallest change** that solves the task. Do not refactor, rename, or reformat unrelated code.
<!-- @setup-if orm!=none -->
3. **New CRUD resource?** Start with `pnpm gen:module` (see [Adding a module](#adding-a-module)) instead of writing it by hand.
<!-- @setup-endif -->
<!-- @setup-if orm=none -->
3. **New feature?** Follow [Adding a module](#adding-a-module): service plus a typed client for any external API.
<!-- @setup-endif -->
4. **Write or update tests with the change.** A bug fix starts with a failing test.
5. **Verify:**
   ```bash
   pnpm verify   # pnpm check:fix && pnpm type-check && pnpm test
   ```
   All three must pass. Tests need no database, network, Docker, or credentials.
6. **Update docs** when behaviour, env vars, scripts, or conventions change: this file, `README.md`, `docs/providers.md`, and `.env.example`.
7. **Report honestly:** what changed, what was verified, and anything not verified.

### Definition of done

- [ ] `pnpm check`, `pnpm type-check`, `pnpm test` pass
<!-- @setup-if auth!=none -->
- [ ] Every new route has a Zod schema (params/query/body/response), docs, auth, and tests (happy path, 401, 404, 400)
- [ ] User-owned data is scoped by `userId` in the repository
<!-- @setup-endif -->
<!-- @setup-if auth=none -->
- [ ] Every new route has a Zod schema (params/query/body/response), docs, and tests (happy path, 404, 400)
<!-- @setup-endif -->
<!-- @setup-if orm!=none -->
- [ ] Schema change has a committed migration
<!-- @setup-endif -->
- [ ] New env vars are validated (`loadEnv`) and listed in `.env.example`
- [ ] No `any`, `!`, silencing `as` casts, `console.log`, or commented-out code
- [ ] Docs updated if behaviour or conventions changed
<!-- @setup-template-only -->
- [ ] In the template: an entry under "Unreleased" in `CHANGELOG.md` when the change reaches generated projects, saying what to do by hand in one that already exists (see [docs/template.md](./docs/template.md))
<!-- @setup-endif -->

## Layout

```
src/
  app.ts               buildApp(overrides, { env }): plugins, hooks, error handling, routes. No listen, no business logic.
  index.ts             Starts the server, wires graceful shutdown.
  container.ts         AppDependencies (clients, repositories, providers). createDependencies builds them; tests pass fakes.
  modules/<feature>/   Feature modules (see Module pattern)
  lib/                 Framework helpers: errors, pagination, request-id, real-ip, shutdown, basic-auth
  config/              Core env (env.ts), logger, swagger, app-info
  types/fastify.ts     ZodRouteHandler and Fastify type augmentation
test/
  helpers.ts           useTestApp, buildTestApp, testEnv, createTestDependencies
  fakes/               In-memory implementations of dependencies
scripts/init-env.ts    pnpm env:init: .env from .env.example with generated secrets
docs/providers.md      Provider details and how to add one
```

<!-- @setup-if auth!=none -->
- `src/auth/`: AuthProvider interface (`types.ts`), `middleware.ts`, `providers/<name>/`. Adds `request.user` and `app.auth` types.
<!-- @setup-endif -->
<!-- @setup-if orm!=none -->
- `src/db/`: Database interface (`types.ts`), `env.ts`, `pool.ts` (the node-postgres pool both ORMs use: size, connection wait, statement limit), `index.ts` re-exporting the selected ORM, `<orm>/` client and schema. Migrations in `drizzle/` or `prisma/` (commit them; never edit an applied one). `src/lib/crud.ts`: repository types.
- `scripts/gen-module.ts`, `scripts/gen-field.ts`, `scripts/gen-remove.ts`: `pnpm gen:module`, `pnpm gen:field`, `pnpm gen:remove`. `test/repositories/`: contract tests on in-process Postgres (PGlite) and ORM harnesses.
<!-- @setup-endif -->
<!-- @setup-if orm=prisma -->
- `src/generated/`: Prisma client (generated, gitignored). Never edit.
<!-- @setup-endif -->
<!-- @setup-if storage!=none -->
- `src/storage/`: StorageProvider interface and `providers/<name>/`. `test/storage/`: adapter tests.
<!-- @setup-endif -->
<!-- @setup-if redis!=none -->
- `src/redis/`: shared Redis client.
<!-- @setup-endif -->
<!-- @setup-if auth!=none|storage!=none -->
- `test/providers/`, `test/storage/`: adapter tests with injected clients (no network).
<!-- @setup-endif -->

## Module pattern

Each feature lives in `src/modules/<feature>/`. Copy the closest existing module.

| File | Contains | Must not |
|---|---|---|
| `schema.ts` | Zod schemas for params/query/body/response, route schema objects (`CreateXSchema`), domain types via `z.infer` | Import ORM or Fastify |
| `docs.ts` | OpenAPI `tags`, `summary`, `description`, `security` | |
| `service.ts` | Business rules, throws `HttpError` | Touch `request`/`reply` or import ORM clients or SDKs directly |
| `handler.ts` | Thin handlers typed `ZodRouteHandler<typeof Schema>`: call service, return result | Contain logic or catch-and-send errors |
| `routes.ts` | `FastifyPluginAsyncZod<Options>`; auth hook if needed; routes; dependencies come from plugin options | Import `container.ts` or create clients |
| `repository/` | Data access (modules with a database): `types.ts` interface, `<orm>.ts` implementation mapping rows to domain types, `index.ts` re-export | Contain business rules |
| `client.ts` | Typed wrapper around an external API (modules that call other services): uses `fetch`, validates responses with Zod, throws `HttpError(502)` on upstream failure | Leak raw upstream responses |

### Adding a module

<!-- @setup-if orm!=none -->
**CRUD resource stored in the database (most cases): generate, then edit.**

```bash
pnpm gen:module product --fields "name:string price:decimal stock:int=0 status:enum(draft,published)=draft sku:string?!index description:text?" --migrate
pnpm verify
```

- Field syntax: `name:type[?][!index][=default]`. Types: `string` (≤255), `text`, `int` (32-bit like the column: a larger number is a 400), `float`, `decimal` (money: `numeric(12,2)`, a string like `"19.99"` in JSON and code), `boolean`, `datetime`, `uuid`, `enum(a,b)` (a Postgres enum). `?` = nullable, `!index` = index the column, `=value` = column default, also used when POST omits the field (required fields only). `id`, `createdAt`, `updatedAt` are added. Quote the list: shells expand `?`, `!`, and parentheses.
<!-- @setup-if auth!=none -->
- Records get a `userId`, are scoped to their owner, and routes require sign-in. Use `--public` for data everyone can read and write: its POST, PATCH, and DELETE routes then each get a smaller rate limit than the global one.
<!-- @setup-endif -->
<!-- @setup-if auth=none -->
- This project has no auth, so generated resources are public (no `userId`), and their POST, PATCH, and DELETE routes each get a smaller rate limit than the global one. Add auth to the routes before exposing write access publicly.
<!-- @setup-endif -->
- List route: pagination only by default. `--search name,description` adds `?search=` (case-insensitive, text fields), `--sort name,price` adds `?sort=&order=` (required fields; default stays `createdAt desc`), `--filter status,active` adds exact-match parameters (string, int, boolean, uuid, enum). The ORM repository and the in-memory fake implement the same rules, and `describeListContract` runs the same cases against both.
- `--migrate` applies the migration (needs the database: `pnpm db:up`); without it run `pnpm db:migrate`. `pnpm routes` lists the registered routes and what each does without credentials. It exits 1 when a route's docs say otherwise.
- Creates the module files, table, migration, fake, route tests, and repository contract tests, and registers the module at the `// @gen:` markers in `app.ts`, `container.ts`, `swagger.ts`, `test/helpers.ts`. It checks every marker before it writes: when one is missing, nothing is created.
- `--plural people` for irregular names, `--dry-run` to preview. It refuses to overwrite files.
- It refuses a name the generated code cannot carry and says why: `page`, `row` (the code already uses that name), `date`, `map`, `error` (a JavaScript built-in). Pick a more specific one (`landing-page`, `error-report`).
- In a terminal, `pnpm gen:module` and `pnpm gen:field <module>` without `--fields` ask for everything and print the equivalent command. Agents and scripts pass the flags.
- **Remove a module** with `pnpm gen:remove product` (`--dry-run` to preview, `--yes` to skip the question): deletes its folder (files you added to it too; they are listed first), tests, fake, and registrations, and creates a migration that drops the table. Other code that uses the module then fails `pnpm verify`.
- **Add fields later** with `pnpm gen:field product --fields "sku:string? weight:float"`: it updates the schema (response, POST, PATCH), table, repository mapper, and test fake, and creates the migration. It writes nothing unless every file still has its insertion point; otherwise it lists the manual steps. Give a required field a default (`weight:float=0`), or the migration fails on a table that has rows.
- Then customize: add validation to the schema, rules to the service, and extra query methods to the repository interface (plus fake and implementation).

<!-- @setup-endif -->
**Feature that calls an external API: generate, then edit.**

```bash
pnpm gen:client weather   # GET /api/weather/:id, WEATHER_API_URL, WEATHER_API_KEY
pnpm verify
```

It creates every file below with one example call, registers them at the `// @gen:` markers, and adds the env variables to `.env.example` (and `.env`). Replace the example call and schemas with the real API. What it generates, and the rules for extending it:


1. Write `client.ts`: a factory like `createWeatherClient({ baseUrl, apiKey, fetch = globalThis.fetch })` whose methods call the API and parse responses with Zod. Pass every value that goes into a URL path through the generated `pathSegment`: the URL parser resolves `.` and `..`, also percent-encoded, into another path of the API. Validate its env with `loadEnv` and add the variables to `.env.example`.
2. Add the client to `AppDependencies` and `createDependencies` in `src/container.ts`.
3. Write `schema.ts`, `docs.ts`, `service.ts` (takes the client), `handler.ts`, `routes.ts` (receives the client via plugin options).
4. Register routes in `src/app.ts`: `await app.register(weatherRoutes, { prefix: "/api", client: deps.weather })`.
5. Tests: a fake client in `test/fakes/` added to `createTestDependencies`, and route tests in `test/<feature>.test.ts`. Test `client.ts` by passing a fake `fetch`; never call the real API in tests.

<!-- @setup-if orm!=none -->
**Other database modules** (relations, custom queries): generate as a starting point, then adjust the table, migration, repository, fake, and contract test.
<!-- @setup-endif -->

## Rules

### TypeScript
- No `any`, no non-null `!`, no `as` casts to silence errors, no `@ts-ignore`. Fix the types. (`@ts-expect-error` only in type tests.)
- Handlers use `ZodRouteHandler<typeof Schema>` so params, query, body, and the return value are checked against the schema.
- Relative imports end in `.ts` (rewritten to `.js` on build). Use `import type` for types.
- Prefer `const` arrow functions and small factory functions (`createXService(repository)`) over classes and singletons.

### Naming
- Files and folders: `kebab-case`. Module folders and URLs: plural (`/api/blog-posts`).
- Functions and variables: `camelCase`. Types and interfaces: `PascalCase`. `UPPER_SNAKE_CASE` only for true constants.
- Zod schemas: `XSchema`; route schema objects: `CreateXSchema`; inputs: `CreateXInput`. Factories: `createX`.
- Tables and columns: `snake_case`, tables plural. Every table has `id uuid`, `created_at`, `updated_at` (timestamptz).

### API conventions
- All routes under `/api`. Every route has a Zod schema (including `response`) and docs, so `/api/docs` stays accurate.
- `POST` → 201 with the created resource. `PATCH` → partial update, 200. `DELETE` → 204, no body. Lists → `{ items, page, pageSize, total, totalPages }` via `paginatedSchema` and `PaginationQuerySchema` (`pageSize` ≤ 100, `page` ≤ `MAX_PAGE`: deep offsets are expensive, so deeper lists need filters or keyset paging).
- Errors: throw `new HttpError(status, message)`. The global handler returns `{ error, message, details? }`, adds validation `details`, and hides messages on 5xx. A 4xx message reaches the client only from an `HttpError` or one of Fastify's own errors: an error from an SDK keeps its status but not its message, so translate the ones clients should understand. Document error codes with `ErrorResponseSchema`.
- Never catch errors just to send a response. Catch only to translate a known failure into an `HttpError` or to clean up.
- Dates are `Date` in code (`z.date()` in responses) and ISO strings in JSON. IDs are UUIDs validated with `z.uuid()`.

<!-- @setup-if auth!=none -->
### Auth and data access
- Protected routes: `onRequest: [authenticate]` (or `fastify.addHook("onRequest", authenticate)` for a whole plugin), then `getAuthUser(request)`. `onRequest` rejects anonymous requests before body parsing and validation.
- Optional user: `onRequest: [optionalAuth]`, then read `request.user` (`AuthUser | null`).
- Modules depend on `AuthUser` and the middleware only. Never import an auth provider or vendor SDK in a module.
- Never use provider user metadata (e.g. Supabase `user_metadata`) for identity or authorization: users can edit it.
- Before `AuthUser.email` decides anything (an invite, a rule for a domain), check `emailVerified`: it is `true` only when the provider's verified token or session says the user controls that address.
- Scope every query on user-owned data by `userId`. Return 404, not 403, for other users' records so IDs cannot be probed.
<!-- @setup-endif -->
<!-- @setup-if auth=none -->
### Access
- This project has no auth provider: every route is public. Protect write or expensive routes with stricter rate limits, and add an auth provider (see `docs/providers.md`) before handling user data.
<!-- @setup-endif -->

### Security checklist
- Validate all input with Zod schemas on the route; never read `request.body` without one. Validate upstream API responses too.
- No secrets in code, logs, tests, or committed files. Read them through validated env.
- Use `request.ip` (respects `TRUST_PROXY` and `REAL_IP_HEADER`); never read `x-forwarded-for` or a platform's IP header yourself.
- GitHub Actions are pinned to commit SHAs with the version in a comment. Keep that form when adding an action; Dependabot updates both.
- Keep helmet, CORS (`CORS_ORIGINS`), and rate limiting on. Add stricter limits on expensive or sensitive routes: `config: { rateLimit: { max: 5, timeWindow: "1 minute" } }`.
- File uploads: server-generated keys, content-type allowlist, size limit (also signed into presigned URLs), their own rate limit, owner checks (see `src/modules/files/` when present).
- New dependency: prefer well-maintained packages already in the stack, and say why in the PR. pnpm installs a version only after it has been public for 3 days (`minimumReleaseAge` in `pnpm-workspace.yaml`); do not lower it to get a release sooner. If pnpm reports ignored build scripts, list the package under `allowBuilds` in `pnpm-workspace.yaml` (`true` only if it needs its install script, `false` otherwise). Inside a monorepo, that file is at the monorepo root.
- CI (`audit` job) fails on a high or critical advisory in production dependencies: `pnpm audit --prod --audit-level high`. Fix it by updating the dependency. Only when no fixed release exists, list the CVE under `auditConfig.ignoreCves` in `pnpm-workspace.yaml` with the reason in a comment, and remove it when the fix is released.
<!-- @setup-template-only -->
- In the template, that list comes from `auditIgnore` in `setup/features.ts`, because setup regenerates `pnpm-workspace.yaml` (see [docs/template.md](./docs/template.md)).
<!-- @setup-endif -->

### Env and config
- Core variables: `src/config/env.ts`. Provider or module variables: validate where used with `loadEnv(schema)`, so only what the project uses is required.
- Add every new variable to `.env.example` with a comment. `pnpm env:init` creates `.env` from it and generates a value for empty variables commented `# openssl rand -base64 32`.
- Empty values (`KEY=`) count as unset, so `.env.example` can list optional variables.
- Invalid env throws `EnvError`; startup prints the message without a stack trace and exits 1.
<!-- @setup-template-only -->
- In the template, also add it to `CORE_ENV` or the option's `env` in `setup/features.ts`, because setup regenerates `.env.example`.
<!-- @setup-endif -->
- Inside the app, read config from the `env` passed to `buildApp(overrides, { env })`, not module-level imports, so tests can vary it with `testEnv({ ... })`.

### Logging
- In requests use `request.log` (includes `requestId`); elsewhere `logger` from `src/config/logger.ts`. No `console.log`.
- Pino signature is `log.info({ context }, "message")`: object first.
- Never log tokens, passwords, or full headers. Add new secret paths to `redact` in `src/config/logger.ts`.

<!-- @setup-if orm!=none -->
### Database
- Only repositories import ORM clients. Services and handlers depend on repository interfaces.
- Scope, paginate, and order lists (`createdAt desc, id desc`). No unbounded queries.
<!-- @setup-if orm=drizzle -->
- Schema: `src/db/drizzle/schema/*.ts`, exported from `schema/index.ts`. After a change: `pnpm db:generate` (creates SQL in `drizzle/`), then `pnpm db:migrate`.
<!-- @setup-endif -->
<!-- @setup-if orm=prisma -->
- Schema: `prisma/schema/*.prisma`. After a change: `pnpm db:migrate` (creates the migration and regenerates the client).
<!-- @setup-endif -->
- After editing a schema by hand: `pnpm db:sync` (creates the migration and applies it, for either ORM).
- Commit migrations. Never edit a migration that has been applied anywhere; add a new one.
- Production applies migrations with `pnpm db:migrate:deploy`.
- Development data goes in `scripts/seed.ts` (`pnpm db:seed`), created through repositories. `pnpm db:reset` deletes the local Docker volumes and migrates again.
<!-- @setup-endif -->

### Lifecycle
- Anything holding connections (clients, pools) is created in `container.ts` and closed in the `onClose` hook in `app.ts` or the provider's `close()`, so graceful shutdown works.
- Health checks (`/api/health`, `/api/health/ready`) are never rate limited. A new external dependency adds a check to `/api/health/ready` in `app.ts`. Checks run at most once per `HEALTH_CACHE_SECONDS` and time out after 3 seconds, so keep them to one cheap call.
- Nothing waits forever: requests (`REQUEST_TIMEOUT_SECONDS`), database connections and statements (`DATABASE_CONNECT_TIMEOUT_SECONDS`, `DATABASE_STATEMENT_TIMEOUT_SECONDS`), and calls to other services (pass a timeout, as generated clients do).

## Testing

- **Route tests** use fakes, not real services:
  ```ts
  const app = useTestApp(); // buildApp with fakes for every dependency
  const res = await app().inject({ method: "GET", url: "/api/health" });
  ```
<!-- @setup-if auth!=none -->
  Authenticated requests: `headers: bearer("alice-token")` → `ALICE`, `bearer("bob-token")` → `BOB` (`test/fakes/auth.ts`). Any other token is unauthenticated.
<!-- @setup-endif -->
- **Custom dependencies, config, or test-only routes:** `buildTestApp(overrides, testEnv({ RATE_LIMIT_MAX: "2" }), (app) => app.get(...))`, then `await app.close()`.
<!-- @setup-if orm!=none -->
- **Repositories:** one contract suite per repository interface, run against the in-memory fake and the real ORM on PGlite (`test/repositories/`). Generated modules use `describeCrudRepositoryContract` (or `describePublicCrudRepositoryContract`).
<!-- @setup-endif -->
- **Adapters:** inject the vendor client through options (see `test/providers/`); never call real services.
- **Types:** `test/*.test-d.ts` with `expectTypeOf` and `@ts-expect-error`.
- Each test creates its own data; tests do not depend on order. Mocks are restored automatically (`restoreMocks`).
- Test through the HTTP API where possible, and assert error bodies, not just status codes.

## Markers in source

- `// @gen:dependencies`, `// @gen:factories`, `// @gen:routes`, `// @gen:tags`, `// @gen:fakes`: insertion points for the `pnpm gen:*` generators. **Do not remove or move them.**
<!-- @setup-template-only -->
- `@setup-select`, `@setup-if`, `@setup-template-only` (template only): resolved and removed by `pnpm setup:project`. Read [docs/template.md](./docs/template.md) before editing them.
<!-- @setup-endif -->

## Git

- Conventional Commits: `feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `chore:`. Imperative subject, ≤72 characters; the body explains why.
- `pnpm hooks:install` enables the pre-commit hook in `.githooks/` (Biome on staged files). It is opt-in per clone and refuses to run inside a monorepo.
- One logical change per commit. Never commit `.env`, secrets, `dist/`, or `src/generated/`.
- PR description: summary, breaking changes, and a test plan listing what was actually run.

## More

- [README.md](./README.md): setup, scripts, production, deployment, updating from Fastra
<!-- @setup-if orm!=none -->
- [docs/modules.md](./docs/modules.md): recipes: add fields, validation, business rules, custom queries, relations
<!-- @setup-endif -->
- [docs/providers.md](./docs/providers.md): auth, ORM, storage, Redis, and adding a provider
<!-- @setup-template-only -->
- [docs/template.md](./docs/template.md): maintaining Fastra itself (setup CLI, directives, verify matrix)
<!-- @setup-endif -->
<!-- @setup-if deploy=railway -->
<!-- @setup-if orm!=none -->
- `.railway/railway.ts`: Railway settings for the service (Dockerfile build, `pnpm db:migrate:deploy` before deploy, health check on `/api/health`). Railway does not read it on deploy: apply a change with `pnpm deploy:config`
<!-- @setup-endif -->
<!-- @setup-if orm=none -->
- `.railway/railway.ts`: Railway settings for the service (Dockerfile build, health check on `/api/health`). Railway does not read it on deploy: apply a change with `pnpm deploy:config`
<!-- @setup-endif -->
<!-- @setup-endif -->
