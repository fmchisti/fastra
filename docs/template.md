# Maintaining Fastra

This file is for changes to Fastra, the template itself. `pnpm setup:project` deletes it (with `setup/` and `test/setup/`) from generated projects.

## How setup works

`setup/cli.ts` asks for one option per feature in `setup/features.ts` (auth, orm, storage, redis, deploy), then:

1. **Checks constraints**: an option's `requires` limits other features (Better Auth requires a database; file storage requires auth). The CLI only offers compatible options.
2. **Deletes paths** owned by unselected options (`paths` in the manifest) and by `CONDITIONAL` entries whose `keepWhen` does not match.
   - A path listed by several options of the same feature is kept if any of them is selected.
   - A path listed by several features is kept only if every feature keeps it (e.g. `src/auth/providers/better-auth/database/prisma.ts` needs Better Auth and Prisma).
   - `CONDITIONAL` covers combinations, e.g. the `todos` example with `keepWhen: "auth!=none&orm!=none"`, and removes their scripts and dependencies too.
3. **Resolves directives** in `.ts`, `.mts`, `.prisma`, `.md`, `.mdc`, `.yml`, and `Dockerfile` files, and removes the directive comments.
4. **Rewrites `package.json`** (with a project name, also drops Fastra's `repository`, `keywords`, `author`, and `license`; the `LICENSE` file is removed with the setup tool): removes dependencies and scripts owned only by unselected options, and sets the selected options' scripts. Before the project gets its own `version`, Fastra's goes into `fastra.version` (see [Versions and the changelog](#versions-and-the-changelog)). The setup tool stays for now (step 7).
5. **Generates `.env.example`** from `CORE_ENV` plus the selected options' `env`.
6. Runs `pnpm install`. The lockfile was made with every provider installed, and pnpm keeps a dependency resolved against removed packages while it stays locked (`drizzle-orm` against `@prisma/client`, an optional peer), which would leave Prisma and its engines in a Drizzle project and its Docker image. So setup first drops such dependencies (`dependenciesWithStalePeers`) from the lockfile with one `--lockfile-only` run; every other locked version is kept. The install also deletes the unselected providers from `node_modules` instead of leaving them for pnpm's one-week cache. Then it regenerates the initial migration for the selected schema and creates the public `notes` example when there is a database but no auth.
7. **Removes the setup tool**: the paths in `SETUP_PATHS`, its scripts and dev dependencies, and every `@setup-template-only` block. A second, short `pnpm install` takes its dependencies out of the lockfile. `--keep-setup` skips this step; a later run without it does it.
8. Formats with Biome and type-checks.
9. Creates `.env` from the new `.env.example` with generated secrets (`scripts/init-env.ts`), unless one exists.

### When a step fails

The flow is in `setup/steps.ts` (`runSetup`); `setup/cli.ts` only asks the questions and prints.

- **Nothing changes when the selection cannot be applied.** Steps 2 to 5 are worked out in memory first (`planSelection` in `setup/engine.ts`), once as the project will be with the setup tool and once without it. A malformed directive stops setup there, with every file as it was.
- **The setup tool removes itself last among the steps that depend on the machine.** The install, the migration tools, and the module generator fail for reasons outside the project: no network, a registry error, an install script pnpm did not approve. Until they have run, `setup/` and its dependencies are still there.
- **A second run continues.** Before the first deletion, setup saves the project name and the choices in `setup/.state.json`. `pnpm setup:project` finds that file, asks nothing, skips the git check (the tree is dirty by then), and refuses options that differ from it, because what was not selected is already deleted. Each step up to step 7 can run again on its own result: applying the selection twice changes nothing, the initial migration is regenerated, and the example module is skipped when it exists.
- After step 7 the tool is gone. If formatting, the type-check, or `.env` fails then, setup prints the commands that were left (`pnpm check:fix`, `pnpm type-check`, `pnpm env:init`).

`test/setup/steps.test.ts` fails a step at each of these points and compares the result with an uninterrupted run. Keep these properties when changing the flow.

## Directives

| Form | Use for | Example |
|---|---|---|
| Trailing `// @setup-select <feature>` | Import/export whose path names the selected option | `export { createAuthProvider } from "./providers/better-auth/index.ts"; // @setup-select auth` |
| Trailing `// @setup-if <condition>` | Keep one complete one-line `import`/`export` | `import todoRoutes from "./modules/todos/routes.ts"; // @setup-if auth!=none&orm!=none` |
| Block `// @setup-if <condition>` … `// @setup-endif` | Anything else (object properties, route registration, docs sections) | see `src/container.ts` |
| Block `@setup-template-only` … `@setup-endif` | Text that only makes sense before setup. Dropped with the setup tool; until then it is copied as it is, markers included, and nothing inside is read as a directive | see `README.md` |

- **Conditions:** clauses `feature=a,b` (one of) or `feature!=a,b` (none of), joined with `&` (and) and `|` (or; `&` binds tighter), no spaces. Examples: `storage=s3,local`, `auth!=none&orm!=none`, `orm!=none|redis=redis`.
- Blocks can be nested: a line is kept only if every enclosing block matches. They also work as `# …` (YAML, Dockerfile) and `<!-- … -->` (Markdown).
- **Every combination must compile in the template**, where all blocks are kept. Never put two variants that conflict (the same property or variable declared twice) in separate blocks; nest blocks instead.
- **Imports must use the trailing forms.** Biome's organize-imports moves standalone comment lines with the import below them, which breaks block directives around imports.
- In Markdown tables, avoid block directives between rows (they break table rendering in the template); use lists instead.
- Biome does not format Markdown or YAML (`markdown.formatter` and `yaml.formatter` are off in `biome.json`). Its formatter changes the blank lines next to directives and takes the text below a code block out of its list item, and `pnpm check` in a project would then also fail on the project's own documents.
- `@gen:` markers are not setup directives. They stay in generated projects with a database for `pnpm gen:module` (wrapped in `@setup-if orm!=none`).
- When a feature is `none`, code can become unused (an empty interface, an unused parameter). Add the Biome suppression as `// @setup-emit // biome-ignore …` inside a block for exactly that combination (see `src/container.ts`): it stays inert in the template, where a real suppression would be reported as unused, and becomes active in the generated project.

## Template state

The template compiles and runs with every option present at once: `@setup-select` lines point at a default (Better Auth, Drizzle, local storage), and every `@setup-if` block is kept. All provider code is type-checked and tested in the template.

## Versions and the changelog

A generated project is a copy: it never receives a later fix. Its owner can only apply one by hand, and only after finding out that it exists. Two things make that possible.

**The stamp.** `version` in the template's `package.json` is Fastra's version. Setup copies it to `fastra.version` in the project's `package.json` (`updatePackageJson` in `setup/engine.ts`) and then sets the project's own `version` to `0.1.0`.

- The first pass writes the stamp. Later passes (a second run after a failed step, the pass that removes the setup tool) read a `package.json` whose `version` is already the project's, so they keep the `fastra` field they find. Tests in `test/setup/engine.test.ts` and `test/setup/steps.test.ts` cover both orders.
- `pnpm create fastra` also knows the commit when the source names one in full, as a published build's pinned source does. It writes `fastra.commit` into the downloaded `package.json` before setup runs (`recordTemplateCommit` in `packages/create-fastra/src/cli.ts`), and setup keeps it. A copy made with giget or "Use this template" has no history, so the version must be enough there.
- The template's own `package.json` must not have a `fastra` field: it would be copied into every project as it is.

**`CHANGELOG.md`.** Written for owners of existing projects: per version, what changed, which projects it applies to, what to do by hand, and a link to the commit. Security fixes come first. It stays in the template (`SETUP_PATHS`); the generated README links to the copy on GitHub, because a copy in the project would stop at the day the project was created.

- A pull request that changes what a generated project contains or does adds its entry under "Unreleased". Changes to the setup tool, `create-fastra`, or CI of the template go under "New projects only", or are left out when a new project is no different for them.
- Do not bump `version` in such a pull request. A copy of `main` between two releases then carries the earlier version and may already contain part of the next one, which costs its owner a second look. The other way round, it would claim fixes it does not have.

**Version numbers.** Patch: fixes only. Minor: anything else an owner applies change by change (a new env variable, a changed default, a new option). Major: the structure changed so much that creating a fresh project and moving the code over is the practical way.

### Releasing a version

1. In one pull request: bump `version` in `package.json`, rename "Unreleased" in `CHANGELOG.md` to `## <version> (<date>)`, add an empty "Unreleased" above it, and bump `version` in `packages/create-fastra/package.json`. A test in `test/setup/engine.test.ts` fails while `CHANGELOG.md` has no heading for the version in `package.json`.
2. Merge it, then publish `create-fastra` from that commit (see [Publishing](#publishing)): only then do new projects get the version.
3. Tag the commit: `git tag v<version> && git push origin v<version>`.

## Adding an option (e.g. Clerk auth, GCS storage, a Kysely ORM)

1. Implement the interface under `src/<area>/providers/<id>/` with the same factory name as the other options (`createAuthProvider`, `createStorage`, `createDatabase`). Validate env inside with `loadEnv`. Accept injected clients for tests.
2. Add tests next to the others (`test/providers/<id>.test.ts`, …) using injected fakes, no network.
3. Add the option to `setup/features.ts`: `paths`, `dependencies`, `devDependencies`, `scripts`, `env`, `nextSteps`, `allowBuilds` for dependencies with install scripts, and `requires` if it only works with some options of another feature. Install dependencies in the template's `package.json`.
4. Add `@setup-if` blocks where the option changes shared files (Dockerfile, CI env, docs).
5. Run `pnpm setup:choices` (so `pnpm create fastra` asks about it). If `allowBuilds` changed, update `pnpm-workspace.yaml` to match (`test/setup/engine.test.ts` checks it). Then run `pnpm setup:verify --only <id>`, then the full matrix.

Adding a whole feature (a new question): add it to `features`, the CLI flags in `setup/cli.ts`, the matrix in `setup/verify.ts`, and `test/setup/engine.test.ts` if the engine changes.

## Verifying

```bash
pnpm setup:verify                 # every valid auth × database × storage × Redis combination
pnpm setup:verify --only prisma   # combinations whose name contains "prisma"
pnpm setup:verify --no-tests      # skip vitest
```

Each combination is applied to a temporary copy (sharing `node_modules`). Then it regenerates migrations, formats, generates a module with every field type, and runs `tsc`, `biome check --error-on-warnings`, and `vitest`. Failing copies are kept, and their paths are printed.

CI runs the matrix (`setup-matrix` job) and a Docker smoke test for a Drizzle and a Prisma + Redis project (`docker` job) on every pull request.

## Supply chain settings

- `minimumReleaseAge: 4320` in `pnpm-workspace.yaml` (written by `renderWorkspaceYaml`, so generated projects have it too): pnpm does not install a version younger than 3 days. `.github/dependabot.yml` has the same `cooldown`, so Dependabot does not propose versions pnpm would refuse.
- CI actions are pinned to commit SHAs, and `actions/checkout` runs with `persist-credentials: false`.
- CI job `audit` runs `pnpm audit --prod --audit-level high` against the lockfile and fails on a high or critical advisory in what production installs. New projects start from this lockfile and keep the job. To move a dependency of a dependency to a fixed version inside its parent's range: `pnpm update <name> --depth Infinity`. A peer that pnpm installed by itself (`vite`, for `vitest`) does not move that way: add it and remove it again (`pnpm add -D vite@^8.4.0 && pnpm remove vite`).
- An advisory with no fixed release to move to goes in `auditIgnore` on the option that brings the dependency, in `setup/features.ts`, with the reason. `renderWorkspaceYaml` writes the list to `auditConfig.ignoreCves` in `pnpm-workspace.yaml`, so a new project gets only the entries of the options it selected. Then make the template's `pnpm-workspace.yaml` match (a test in `test/setup/engine.test.ts` compares the two). Remove the entry when the fix is released. Do not use `pnpm audit --ignore`: it rewrites the file and drops the comments.
- Inside a monorepo the root `pnpm-workspace.yaml` belongs to the workspace: setup does not add `minimumReleaseAge` or `auditConfig` there.

## Install scripts (`allowBuilds`)

pnpm only runs dependency install scripts listed in `allowBuilds` in `pnpm-workspace.yaml` (`true` runs, `false` skips). pnpm 11 fails the install on unlisted ones and no longer reads the `pnpm` field in `package.json`. pnpm 10.28 is the first release that reads `allowBuilds`.

- Each option lists its own in `setup/features.ts` (`allowBuilds`), and `CORE_ALLOW_BUILDS` covers dependencies every project has. When options disagree, `true` wins.
- List packages that can arrive as peers too: `drizzle-orm` has `@prisma/client` as an optional peer, and a lockfile made while Prisma was installed keeps that resolution, so the Drizzle option lists `prisma` as `false`.
- In a monorepo the create CLI first approves the whole template's list, and after setup sets the entries it added to what the chosen options need (`settleAllowBuilds`). Entries the workspace already had are never changed.
- The template's `pnpm-workspace.yaml` lists every option's entries. Setup rewrites it with only the selected ones.
- A dependency update that adds a package with an install script fails pnpm 11 installs until it is listed. The `monorepo` CI job runs pnpm 11 and catches this.

## `create-fastra` package

`packages/create-fastra/` is the `pnpm create fastra` CLI. It downloads the template with giget (skipping `packages/`, `node_modules`, `.env`, …), then asks the project name and every choice **before installing anything**, using `setup/choices.json` (the questions and `requires` rules from `setup/features.ts` as plain JSON). When the source names a full commit of Fastra, as a published build's does, it writes that commit to `fastra.commit` in the downloaded `package.json` (see [Versions and the changelog](#versions-and-the-changelog)). After the user confirms it runs `pnpm install` and `pnpm setup:project --name … --auth … --yes` (forwarding any other options), then creates a git repository with an initial commit. Cancelling removes the downloaded files. Setup removes `packages/` from generated projects.

After changing `setup/features.ts`, run `pnpm setup:choices` to rewrite `setup/choices.json`; `test/setup/choices.test.ts` fails if it is stale or if the CLI's option filtering disagrees with the setup engine. Templates without `choices.json` fall back to letting setup ask after install.

**Monorepo mode.** When a parent folder has a `pnpm-workspace.yaml`, the CLI:
1. Checks that the target is listed under `packages`. If not, it fails before downloading and suggests a listed folder.
2. After confirmation, deletes the project's `pnpm-lock.yaml`, `pnpm-workspace.yaml`, and `packageManager`, and adds the whole template's `allowBuilds` to the root. The first install still contains every provider, and pnpm 11 fails on unapproved install scripts (it also writes placeholder entries into the root file).
3. Passes `--force` to setup: inside a repository, the new folder always counts as an uncommitted change.
4. After setup, removes the root `allowBuilds` entries it added that the chosen options do not need.
5. Setup itself (not the CLI, so it also works after a manual download) detects the enclosing workspace and replaces `Dockerfile` with `Dockerfile.monorepo`: it builds from the workspace root (`docker build -f apps/api/Dockerfile .`), installs with `--filter "./apps/api..."`, and copies a standalone production build made by `pnpm deploy --prod --legacy`. `.dockerignore` becomes `Dockerfile.dockerignore` with `**/` patterns, which Docker uses for that build context. The image has no pnpm: migrations run with `node dist/db/drizzle/migrate.js` or `node_modules/.bin/prisma migrate deploy`. Standalone projects just lose `Dockerfile.monorepo`.
6. With a root `turbo.json`, writes a package `turbo.json` (`outputs: ["dist/**"]`) and a `check-types` script.

Inside any existing git repository (monorepo or not) it skips `git init` and deletes the project's `.github/`.

- Code: `src/cli.ts` (argument parsing, target checks, template fetching), `src/monorepo.ts` (workspace detection and root file edits), and `src/index.ts` (the interactive flow). Tests: `packages/create-fastra/test/`, run by the root `pnpm test`.
- `--template` accepts a giget source (`gh:fmchisti/fastra#main`, a tag, or a commit) or a local folder, which CI uses to test the current commit. The default is the pinned commit (see Publishing).
- CI job `create-fastra` builds and packs the package like `npm publish`, creates a project from the checkout with `pnpm dlx`, and checks it (name, no setup files, clean git tree, check/type-check/test).
- CI job `monorepo` does the same inside a fresh Turborepo on pnpm 10.28 and pnpm 11. It checks the root files, runs `turbo run build lint check-types test` and a cached rebuild, then builds the Docker image from the monorepo root, runs migrations in it, waits for readiness, and checks that `docker stop` exits 0. It installs without the template's lockfile, so newer dependency versions are tested too.
- CI job `latest-dependencies` type-checks and tests the template with the newest versions its ranges allow, which is what a monorepo installs.

### Publishing

A published version of the CLI creates projects from **one commit**: the commit it was published from. `npm publish` runs `scripts/pin-template.mjs` (`prepublishOnly`), which refuses to publish unless the working tree is clean and `HEAD` is `origin/main`, builds the CLI, and writes that commit into `dist/template-ref.js`. So:

- A push to `main` does not reach new projects. Template changes ship with the next CLI version.
- Someone who can push to the repository cannot change what `pnpm create fastra` installs without also publishing to npm, which needs the maintainer's 2FA.

To release (npm asks for the authenticator code):

```bash
git checkout main && git pull
# first, through a pull request: bump "version" in packages/create-fastra/package.json, and
# release the template version when the template changed (see "Releasing a version" above)
npm login
(cd packages/create-fastra && npm publish --access public)
```

Check the result with `npx create-fastra@latest --help`: the `--template` line shows the pinned commit. An unpublished build (`pnpm build:create`) is not pinned and uses `main`.

## Checklist for template changes

- [ ] `pnpm verify`
- [ ] `pnpm setup:verify` passes for every combination
- [ ] New env vars in `CORE_ENV` or the option's `env`
- [ ] New dependencies with install scripts in `allowBuilds` (manifest and `pnpm-workspace.yaml`)
- [ ] Docs use directives so generated projects only describe what they contain
- [ ] An entry under "Unreleased" in `CHANGELOG.md` when the change reaches generated projects
- [ ] `AGENTS.md` updated if conventions changed
