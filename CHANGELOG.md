# Changelog

For owners of projects created from Fastra. A project is a copy of the template: it does not receive later changes, security fixes included. This file lists, per version, what changed and what to do by hand in a project that already exists.

How to use it:

- **Find your version.** `fastra.version` in your project's `package.json` is the Fastra version it was created from. Read every entry above that version. A project without the field is older than 1.1.0: read all of 1.1.0, then [Before 1.1.0](#before-110).
- **Security first.** Each version starts with the fixes an attacker can use.
- **Skip what you do not have.** Every change says which projects it applies to. A file that your project does not have (a provider you did not select) needs nothing.
- **Read the diff.** Each change links its commit, which shows the exact lines. "Copy" below means: take the change the commit shows. In a file you have edited, apply the same lines by hand. To see everything at once, create a fresh project with the same options (`pnpm create fastra@latest`) and compare it with yours.
- **Afterwards**, set `fastra.version` in your `package.json` to the version you applied, and delete `fastra.commit`, so the next update starts from there.

A project copied from `main` between two versions (with giget or "Use this template") carries the earlier version number and can already contain part of the next one.

## Unreleased

Nothing yet.

## 1.1.0 (2026-12-26)

The fixes from a security and reliability audit of the template (pull requests [#48](https://github.com/fmchisti/fastra/pull/48), [#50](https://github.com/fmchisti/fastra/pull/50), [#52](https://github.com/fmchisti/fastra/pull/52)), and the version record this file relies on. Also what changed on `main` before the release: Railway's new configuration file ([#78](https://github.com/fmchisti/fastra/pull/78)), and what newer dependency versions need ([#57](https://github.com/fmchisti/fastra/pull/57), [#71](https://github.com/fmchisti/fastra/pull/71), [#75](https://github.com/fmchisti/fastra/pull/75)).

### Security

- **A client could choose its own IP address under `TRUST_PROXY=true`** ([ffea34f](https://github.com/fmchisti/fastra/commit/ffea34f)). All projects. `TRUST_PROXY=true` believes `x-forwarded-for` as it arrives. Behind a proxy that adds to the header instead of replacing it, a client sets its own address and gets a new rate limit with every request. The README recommended that setting for Railway, Render, and Fly.
  - In a deployment that sets `TRUST_PROXY=true`: change it to the proxy's IPs or CIDRs (`TRUST_PROXY=10.0.0.0/8`), which needs no code change.
  - On a platform whose proxy addresses you do not know, use the new `REAL_IP_HEADER` (Railway `x-real-ip`, Fly `fly-client-ip`, Cloudflare `cf-connecting-ip`). Copy `src/lib/real-ip.ts`, the `REAL_IP_HEADER` entry and its `.refine` in `src/config/env.ts`, and the `trustProxy` and `rewriteUrl` lines in `src/app.ts`; add the variable to `.env.example`. Only for an app that cannot be reached except through that proxy.
  - Check: send a request with made-up `x-forwarded-for` and `x-real-ip` headers. `remoteAddress` in the request log must still be your own address.
- **`/api/docs` was served without a password when only one of `DOCS_USERNAME` and `DOCS_PASSWORD` was set** ([594c351](https://github.com/fmchisti/fastra/commit/594c351)). All projects. The app now refuses to start in that case.
  - Check that every deployment with `DOCS_ENABLED=true` sets both variables. Copy the `.refine` on `DOCS_PASSWORD` in `src/config/env.ts`.
- **A generated API client could be sent to another path of the API it calls, with the API key** ([d90d5a7](https://github.com/fmchisti/fastra/commit/d90d5a7)). Projects with a module made by `pnpm gen:client`. An id of `.` or `..` was resolved by the URL parser, also when percent-encoded. A path in the base URL (`https://api.example.com/v1`) was dropped.
  - In each `src/modules/<name>/client.ts`: add the `pathSegment` function, pass every value that goes into a path through it, and build the URL from the base URL without its trailing slash plus the path, as in the commit.
  - Copy `scripts/gen/client-templates.ts`, so modules generated later have the fix.
- **A 4xx response could carry the message of an error that was not written for clients** ([2e7f916](https://github.com/fmchisti/fastra/commit/2e7f916)). All projects. An SDK error with a 4xx `statusCode` can name accounts, keys, or URLs. Only an `HttpError` and Fastify's own errors now send their message; any other 4xx sends the status text.
  - Copy `src/lib/errors.ts`. Where clients should understand an SDK's error, catch it and throw an `HttpError`.
- **Firebase: revoked tokens stayed valid, and a broken setup looked like bad tokens** ([0d03032](https://github.com/fmchisti/fastra/commit/0d03032)). Projects with Firebase auth. A revoked token, or one of a disabled or deleted user, is accepted until it expires (up to an hour) unless `FIREBASE_CHECK_REVOKED=true`. Errors about the setup (`auth/invalid-credential`, `auth/insufficient-permission`, `auth/internal-error`) answered 401 to every user; they are a 500 now.
  - Copy `src/auth/providers/firebase/index.ts` and add `FIREBASE_CHECK_REVOKED=` to `.env.example`. Set it to `true` to turn the check on: one call to Firebase per request, and it needs the service account credentials.
  - `createFirebaseAuthProvider` now requires its `auth` option; only `createAuthProvider` builds it from the env. Tests that called it without arguments pass a fake `auth`.
- **Generated public resources had no limit on writes beyond the global one** ([ae321e1](https://github.com/fmchisti/fastra/commit/ae321e1)). Projects with a module generated with `--public`, or any generated module in a project without auth (the `notes` example is one).
  - In each such `src/modules/<name>/routes.ts`, add `config: { rateLimit: { max: 30, timeWindow: "1 minute" } }` to the POST, PATCH, and DELETE routes, or require a user with `authenticate`.
  - Copy `scripts/gen/templates.ts` (see [Generators](#generators) below).
- **Local Postgres, Redis, and S3 were reachable from the network, with public default passwords** ([0334036](https://github.com/fmchisti/fastra/commit/0334036)). Projects with a `docker-compose.yml`.
  - Write every port as `"127.0.0.1:5432:5432"` instead of `"5432:5432"`, then `pnpm db:down && pnpm db:up`.
- **Vulnerable dependencies** ([c90ca8e](https://github.com/fmchisti/fastra/commit/c90ca8e)). All projects. Fastra's lockfile went from 13 advisories in production dependencies (1 critical, 6 high) to 2, and CI now fails on a new high or critical one.
  - Run `pnpm audit --prod --audit-level high` and update what it lists: `pnpm update`, and `pnpm update <name> --depth Infinity` for a dependency of a dependency.
  - Copy the `audit` job from `.github/workflows/ci.yml`.
  - Firebase projects: `firebase-admin` brings in `websocket-driver`, which has two advisories below 0.8.3 (a server crash, memory exhaustion). `pnpm update websocket-driver --depth Infinity` ([593bea0](https://github.com/fmchisti/fastra/commit/593bea0)).
  - Prisma projects: two advisories have no fixed release for Prisma 7, both in packages that only the Prisma CLI uses: `effect`, and `mysql2` ([4e6965b](https://github.com/fmchisti/fastra/commit/4e6965b)). The `mysql2` one was published on 21 December 2026 and fails the `audit` job since then; it concerns MySQL servers, and Fastra uses PostgreSQL. Copy the `auditConfig` block from Fastra's `pnpm-workspace.yaml`, and remove an entry when a Prisma release brings its fix.

### Fixed

- **Uploads to local disk storage could lose the start of the file** ([fc22d74](https://github.com/fmchisti/fastra/commit/fc22d74)). Projects with local storage; S3 was not affected. Files uploaded before the fix may be incomplete.
  - Copy `src/modules/files/service.ts` (the `countBytes` function and its use in `upload`) and `test/fakes/storage.ts`.
  - If you wrote your own storage provider: `put` gets a stream that is not flowing yet, and must read it.
- **An `int` field accepted numbers the column cannot hold** ([503fbc0](https://github.com/fmchisti/fastra/commit/503fbc0)). Projects with generated modules. `3000000000` passed validation and failed in the database with a 500.
  - In each generated `schema.ts`, replace `z.number().int()` with `z.int32()` for `int` fields, and add `.min(-2147483648).max(2147483647)` to `int` list filters (`z.coerce.number<string>().int()`).
- **The local S3 server did not start any more** ([b7cb47a](https://github.com/fmchisti/fastra/commit/b7cb47a)). Projects with S3 storage that use the server in `docker-compose.yml`. The `minio/minio` image is gone from Docker Hub; the server is now RustFS, pinned to a version and digest.
  - Copy the `s3` service and the `s3-data` volume from `docker-compose.yml`. Start it with `docker compose --profile s3 up -d` (the profile was `minio`).
  - In `.env`, set `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` to `rustfsadmin`. Create the bucket again in the console at `http://localhost:9001/rustfs/console/`. Files in the old `minio-data` volume are not carried over.
- **`pnpm routes` reported what a route's docs said, not what the route does** ([a18c132](https://github.com/fmchisti/fastra/commit/a18c132)). All projects. It now sends each route one request without credentials, marks a route whose docs disagree, and exits 1 then.
  - Copy `scripts/routes.ts` and `test/scripts/routes.test.ts`.
- **Railway stops reading `railway.json`** ([cc233ad](https://github.com/fmchisti/fastra/commit/cc233ad)). Projects created with `--deploy railway`. Railway does not read the file for new services any more, and stops reading it for every service on 1 January 2027. A service then deploys without the migrations before the deploy, the health check, and the drain time. The settings are now in `.railway/railway.ts`, which the Railway CLI applies: Railway does not read that file on a deploy either.
  - Copy `.railway/railway.ts` and `test/railway.test.ts`. In `.railway/railway.ts`, delete the `// @setup-if` and `// @setup-endif` lines; in a project without a database, also the two lines between them (`preDeployCommand` and its comment). Set the name in `service("api", …)` to the name of your service in Railway, and `service.api` in the test to match: an apply creates a service with that name when there is none.
  - `pnpm add -D railway`, and add `"deploy:config": "railway config apply"` to the scripts in `package.json`. Add `.railway` to `.dockerignore` and `".railway/**/*"` to `include` in `tsconfig.json`. Delete `railway.json`.
  - In the `Dockerfile`, remove `--mount=type=cache,id=pnpm,target=/pnpm/store` from the three `RUN` lines of the build stage. The file now tells Railway to build the `Dockerfile` (`railway.json` said Railpack), and Railway accepts a cache mount only with an id that names the service.
  - Apply it: `railway login && railway link` once, then `pnpm deploy:config`, which shows what would change and asks. It changes that one service. Variables, and a database, Redis, or bucket added in the dashboard, are left alone.
  - Two settings differ from `railway.json`. The health check is `/api/health`, not `/api/health/ready`: Railway keeps checking after the deploy and restarts a replica that fails, so a database outage would restart the API again and again. Draining is 15 seconds, above the app's 10 second shutdown timeout.
  - Local file storage on Railway needs a volume mounted at `/app/uploads` and `RAILWAY_RUN_UID=0`. Inside a monorepo, see [Railway in the README](https://github.com/fmchisti/fastra/blob/main/README.md#railway).
- **`pnpm check` fails on Markdown and YAML files after an update to Biome 2.6** ([39534ed](https://github.com/fmchisti/fastra/commit/39534ed)). All projects. Biome 2.6 formats both by default, so the check judges documents it never looked at before.
  - In `biome.json`, copy the `markdown` and `yaml` blocks, which turn the two formatters off, and set the version in `$schema` to the installed one. Or leave the blocks out and let Biome format your documents with `pnpm check:fix`.
- **Dependabot opened pull requests for major versions that cannot be taken as they are** ([45cb640](https://github.com/fmchisti/fastra/commit/45cb640)). All projects. `@types/node` 26 (the project runs Node 22), TypeScript 7 (it breaks `scripts/gen/names.ts`), and the Node 25 base image (it has no corepack, so the image does not build).
  - Copy the two `ignore` blocks in `.github/dependabot.yml`. Minor, patch, and digest updates still arrive. Remove an entry when you move to that major.

#### Generators

Projects with a database have the generators in `scripts/`. They only affect modules generated from now on, and projects do not normally edit them, so copy the files from a fresh project with the same options: `scripts/gen-module.ts`, `scripts/gen-remove.ts`, and the `scripts/gen/` folder, with their tests in `test/scripts/`.

- `--plural "../../x"` wrote the module outside `src/modules`. The plural must be a plain name ([78cf180](https://github.com/fmchisti/fastra/commit/78cf180)).
- `gen:module` checks every `// @gen:` marker before it writes. With one missing it left the module's files on disk without registering them ([3a4ad8a](https://github.com/fmchisti/fastra/commit/3a4ad8a)).
- Module names the generated code cannot carry are refused with the reason: `page`, `row`, `date`, `map`, `error`, `int`, `json`, and others ([bdd3ca2](https://github.com/fmchisti/fastra/commit/bdd3ca2)).
- `gen:remove` lists the files you added to the module's folder before it deletes the folder ([a3cebff](https://github.com/fmchisti/fastra/commit/a3cebff)).
- Prisma with `--search` or `--filter` but no `--sort` generated a repository that did not compile ([4f89b36](https://github.com/fmchisti/fastra/commit/4f89b36)).

### Added

- **`AuthUser.emailVerified`** ([4ceaf2b](https://github.com/fmchisti/fastra/commit/4ceaf2b)). Projects with auth. `true` only when the provider's verified token or session says the user controls the address; Supabase access tokens do not say, so it is `false` there. Check it before `email` decides anything (an invite, a rule for a domain).
  - Add the field as the commit does: in `src/auth/types.ts`, your provider in `src/auth/providers/`, `src/modules/me/routes.ts`, and `test/fakes/auth.ts`. A provider you wrote yourself must set it. `/api/me` returns it.
- **The Node base image is pinned to a digest** ([33b1ad7](https://github.com/fmchisti/fastra/commit/33b1ad7)). Projects that build the `Dockerfile`. A tag can be moved to other content; a digest cannot.
  - Copy the `FROM` line of the `Dockerfile` and the `docker` entry in `.github/dependabot.yml`, which keeps the digest current.
- **A record of the Fastra version a project came from.** Setup writes `"fastra": { "version": "1.1.0" }` into `package.json`; `pnpm create fastra` adds the `commit`.
  - Add the field by hand once you have applied this version.

### New projects only

Nothing to do in an existing project.

- `pnpm setup:project` works out the whole selection before it changes a file, and continues after a step that failed (no network during the install, for example) when it is run again ([5ffdff7](https://github.com/fmchisti/fastra/commit/5ffdff7), [adb9640](https://github.com/fmchisti/fastra/commit/adb9640)).
- `pnpm create fastra` names the `allowBuilds` entries a failed install leaves in a monorepo's `pnpm-workspace.yaml` ([ea423ae](https://github.com/fmchisti/fastra/commit/ea423ae)).
- The README says which ways of starting a project copy `main` as it is at that moment ([fff6e86](https://github.com/fmchisti/fastra/commit/fff6e86)).

## Before 1.1.0

Fastra had no version numbers that meant anything before 1.1.0 (every copy said 1.0.0), so there are no entries. For a project from that time, the security fixes are in these pull requests, each with its own list of breaking changes:

- [#40](https://github.com/fmchisti/fastra/pull/40): `@fastify/swagger-ui` 5 → 6. Version 5 brings a `@fastify/static` with two ways around a route guard, and the Basic Auth on `/api/docs` is such a guard. Also: CI actions pinned to commits, and new dependency versions are installed only after 3 days (`minimumReleaseAge`).
- [#41](https://github.com/fmchisti/fastra/pull/41): unknown URLs were not rate limited, and nothing bounded how long a request, a database connection, a statement, or a readiness check could take.
- [#42](https://github.com/fmchisti/fastra/pull/42): uploads only had the general rate limit, a presigned upload URL accepted any size, and list pages had no upper bound.

They were merged on 22 November 2026. A project has them if `grep -n MAX_PAGE src/lib/pagination.ts` prints a line.

If you created a project on 11 or 12 November 2026, read the advisory in [SECURITY.md](./SECURITY.md) first.
