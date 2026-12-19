import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { glob } from "tinyglobby";
import {
  type AuditIgnore,
  CONDITIONAL,
  CORE_ALLOW_BUILDS,
  CORE_ENV,
  type ConditionalManifest,
  type EnvEntry,
  FEATURE_IDS,
  type FeatureId,
  type FeatureManifest,
  features,
  type OptionManifest,
  SETUP_DEV_DEPENDENCIES,
  SETUP_PATHS,
  SETUP_SCRIPTS,
  type Selection,
} from "./features.ts";

type Features = Record<string, FeatureManifest>;

const optionsOf = (manifest: Features, feature: string): Record<string, OptionManifest> => {
  const entry = manifest[feature];
  if (!entry) throw new Error(`Unknown feature "${feature}"`);
  return entry.options;
};

/** Why `option` of `feature` cannot be combined with the (partial) selection, or `null` if it can. */
export const incompatibility = (
  selection: Record<string, string>,
  feature: string,
  option: string,
  manifest: Features = features,
): string | null => {
  const own = optionsOf(manifest, feature)[option];
  for (const [other, allowed] of Object.entries(own?.requires ?? {})) {
    const chosen = selection[other];
    if (chosen !== undefined && !allowed.includes(chosen)) {
      return `${feature} "${option}" requires ${other} to be one of: ${allowed.join(", ")}`;
    }
  }
  // Options chosen earlier may restrict this feature
  for (const [other, chosen] of Object.entries(selection)) {
    if (other === feature) continue;
    const allowed = manifest[other]?.options[chosen]?.requires?.[feature];
    if (allowed && !allowed.includes(option)) {
      return `${other} "${chosen}" requires ${feature} to be one of: ${allowed.join(", ")}`;
    }
  }
  return null;
};

/** Options of `feature` that fit the features chosen so far. */
export const allowedOptions = (
  selection: Record<string, string>,
  feature: string,
  manifest: Features = features,
): string[] =>
  Object.keys(optionsOf(manifest, feature)).filter(
    (option) => incompatibility(selection, feature, option, manifest) === null,
  );

export const validateSelection = (selection: Record<string, string>, manifest: Features = features): void => {
  for (const [feature, entry] of Object.entries(manifest)) {
    const value = selection[feature];
    if (value === undefined || !(value in entry.options)) {
      const valid = Object.keys(entry.options).join(", ");
      throw new Error(`Invalid ${feature} "${value ?? ""}". Choose one of: ${valid}`);
    }
  }
  for (const feature of Object.keys(manifest)) {
    const reason = incompatibility(selection, feature, selection[feature] ?? "", manifest);
    if (reason) throw new Error(`Invalid combination: ${reason}`);
  }
};

// ---------------------------------------------------------------------------
// Directives
// ---------------------------------------------------------------------------

/** A whole line that is a block directive: `// @setup-if a=b`, `# @setup-endif`, `<!-- @setup-template-only -->`. */
const BLOCK_DIRECTIVE = /^\s*(?:\/\/|#|<!--)\s*@setup-(if|template-only|endif)\b\s*(.*?)\s*(?:-->)?\s*$/;
/**
 * `// @setup-emit <text>` becomes `<text>` in the generated project. For lines that must not
 * be active in the template, such as a lint suppression only needed when a feature is removed.
 */
const EMIT_DIRECTIVE = /^(\s*)\/\/\s*@setup-emit\s+(.+?)\s*$/;
/** A directive trailing code on the same line: `import x from "./drizzle.ts"; // @setup-select orm`. */
const LINE_DIRECTIVE = /^(.*?\S)\s*\/\/\s*@setup-(select|if)\s+(\S+)\s*$/;
/** Line-level @setup-if may only remove complete one-line statements, never part of one. */
const SINGLE_LINE_STATEMENT = /^\s*(import|export)\b.*;\s*$/;

const escapeRegExp = (value: string) => value.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");

/**
 * Evaluates a condition: clauses `feature=a,b` (one of) or `feature!=a,b` (none of),
 * joined with `&` (and) and `|` (or; `&` binds tighter). No spaces.
 * Example: `auth!=none&orm!=none|redis=redis`.
 */
export const evaluateCondition = (
  expression: string,
  selection: Record<string, string>,
  manifest: Features = features,
  where = "<condition>",
): boolean =>
  expression.split("|").some((group) =>
    group.split("&").every((clause) => {
      const match = /^([a-z]+)(!?=)([a-z0-9,-]+)$/.exec(clause.trim());
      if (!match) throw new Error(`${where}: invalid condition "${clause}"`);
      const [, feature = "", operator, values = ""] = match;
      const options = optionsOf(manifest, feature);
      const listed = values.split(",");
      for (const value of listed) {
        if (!(value in options)) throw new Error(`${where}: unknown ${feature} option "${value}"`);
      }
      const inList = listed.includes(selection[feature] ?? "");
      return operator === "=" ? inList : !inList;
    }),
  );

/**
 * Apply `@setup-*` directives to one file's content.
 *
 * Trailing (survive import sorting and formatting):
 * - `import { x } from "./providers/better-auth/index.ts"; // @setup-select auth`
 *   replaces the path segment naming an option of <feature> with the selected option.
 * - `import fileRoutes from "./modules/files/routes.ts"; // @setup-if storage=s3,local`
 *   keeps the line only when the condition matches. Only for one-line import/export statements.
 *
 * Blocks (for code that tools do not reorder):
 * - `// @setup-if <condition>` ... `// @setup-endif` (see `evaluateCondition`, e.g. `auth!=none&orm!=none`)
 * - `// @setup-template-only` ... `// @setup-endif`: text about the template itself. Removed with
 *   the setup tool. While the tool is kept (`keepTemplateOnly`), the block stays exactly as it is,
 *   markers included: it may talk about directives without being read as one, and the run that
 *   removes the setup tool later still finds it.
 *
 * `// @setup-emit <text>` outputs `<text>` (usually inside a block), e.g. a Biome suppression.
 *
 * Blocks can be nested. They also work with `#` and `<!-- -->` comments. Every other directive is removed.
 */
export const processDirectives = (
  content: string,
  selection: Record<string, string>,
  file = "<input>",
  manifest: Features = features,
  options: { keepTemplateOnly: boolean } = { keepTemplateOnly: false },
): string => {
  const output: string[] = [];
  // Open blocks, innermost last. A line is kept only if every enclosing block keeps it.
  // `asIs`: inside a kept template-only block, where nothing is resolved (see above).
  const blocks: { keep: boolean; asIs: boolean; line: number }[] = [];

  for (const [index, line] of content.split("\n").entries()) {
    const where = `${file}:${index + 1}`;
    const blockMatch = BLOCK_DIRECTIVE.exec(line);

    if (blockMatch) {
      const [, kind, args = ""] = blockMatch;
      const asIs = blocks.some((open) => open.asIs);
      if (kind === "endif") {
        if (blocks.length === 0) throw new Error(`${where}: @setup-endif without @setup-if`);
        blocks.pop();
        if (asIs && blocks.every((open) => open.keep)) output.push(line);
        continue;
      }
      const keptTemplateOnly = kind === "template-only" && options.keepTemplateOnly;
      if ((asIs || keptTemplateOnly) && blocks.every((open) => open.keep)) output.push(line);
      blocks.push({
        keep:
          asIs ||
          (kind === "template-only"
            ? options.keepTemplateOnly
            : evaluateCondition(args, selection, manifest, where)),
        asIs: asIs || keptTemplateOnly,
        line: index + 1,
      });
      continue;
    }

    if (blocks.some((open) => !open.keep)) continue;
    if (blocks.some((open) => open.asIs)) {
      output.push(line);
      continue;
    }

    const emit = EMIT_DIRECTIVE.exec(line);
    if (emit) {
      output.push(`${emit[1] ?? ""}${emit[2] ?? ""}`);
      continue;
    }

    const lineMatch = LINE_DIRECTIVE.exec(line);
    if (!lineMatch) {
      if (/@setup-(select|if|emit)\b/.test(line)) throw new Error(`${where}: malformed @setup directive`);
      output.push(line);
      continue;
    }

    const [, code = "", kind, args = ""] = lineMatch;
    if (kind === "if") {
      if (!SINGLE_LINE_STATEMENT.test(code)) {
        throw new Error(`${where}: line-level @setup-if must be on a complete one-line import/export`);
      }
      if (evaluateCondition(args, selection, manifest, where)) output.push(code);
      continue;
    }

    const ids = Object.keys(optionsOf(manifest, args))
      .map(escapeRegExp)
      .sort((a, b) => b.length - a.length);
    const segment = new RegExp(`(?<=[/"'])(${ids.join("|")})(?=[/."'])`, "g");
    const found = code.match(segment) ?? [];
    if (found.length !== 1) {
      throw new Error(`${where}: expected exactly one ${args} option in the line, found ${found.length}`);
    }
    const selected = selection[args];
    if (!selected) throw new Error(`${where}: no selection for ${args}`);
    output.push(code.replace(segment, selected));
  }

  const unclosed = blocks.at(-1);
  if (unclosed) throw new Error(`${file}:${unclosed.line}: @setup block without @setup-endif`);
  return output.join("\n");
};

// ---------------------------------------------------------------------------
// Project name
// ---------------------------------------------------------------------------

const NPM_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

/** Validates an npm package name (lowercase, URL-safe, ≤214 chars). */
export const validateProjectName = (name: string): void => {
  if (name.length === 0 || name.length > 214 || !NPM_NAME.test(name)) {
    throw new Error(
      `Invalid project name "${name}". Use lowercase letters, numbers, "-", "." or "_" (e.g. shop-api).`,
    );
  }
};

/** Turns a folder name like "My Shop API" into a valid package name ("my-shop-api"). */
export const toProjectName = (folder: string): string =>
  folder
    .toLowerCase()
    .replace(/[^a-z0-9-._~]+/g, "-")
    .replace(/^[-._~]+|[-._~]+$/g, "") || "my-api";

/** Replaces the first `# Heading` of a README with the project name. */
export const renameReadme = (readme: string, name: string): string => readme.replace(/^# .*$/m, `# ${name}`);

// ---------------------------------------------------------------------------
// Paths, package.json, env
// ---------------------------------------------------------------------------

/** Conditional entries whose `keepWhen` does not match: their paths, scripts, and dependencies go. */
const droppedConditionals = (
  selection: Record<string, string>,
  manifest: Features,
  conditional: ConditionalManifest[],
): ConditionalManifest[] =>
  conditional.filter((entry) => !evaluateCondition(entry.keepWhen, selection, manifest, "CONDITIONAL"));

/** Paths to delete for a selection. See OptionManifest.paths and CONDITIONAL for the keep rules. */
export const pathsToRemove = (
  selection: Record<string, string>,
  manifest: Features = features,
  conditional: ConditionalManifest[] = CONDITIONAL,
): string[] => {
  // path -> feature -> set of options that own it
  const owners = new Map<string, Map<string, Set<string>>>();
  for (const [feature, entry] of Object.entries(manifest)) {
    for (const [option, config] of Object.entries(entry.options)) {
      for (const p of config.paths ?? []) {
        const byFeature = owners.get(p) ?? new Map<string, Set<string>>();
        const set = byFeature.get(feature) ?? new Set<string>();
        set.add(option);
        byFeature.set(feature, set);
        owners.set(p, byFeature);
      }
    }
  }

  const fromOptions = [...owners.entries()]
    .filter(([, byFeature]) =>
      [...byFeature.entries()].some(([feature, options]) => !options.has(selection[feature] ?? "")),
    )
    .map(([p]) => p);
  const fromConditions = droppedConditionals(selection, manifest, conditional).flatMap(
    (entry) => entry.paths ?? [],
  );
  return [...new Set([...fromOptions, ...fromConditions])].sort();
};

/**
 * Which Fastra a generated project came from: the `fastra` field of its package.json. A project
 * does not receive the template's later changes, so its owner looks them up in CHANGELOG.md from
 * this version on.
 */
export interface TemplateStamp {
  /** `version` of the template's package.json when the project was created */
  version?: string;
  /** Commit of the template. Only `pnpm create fastra` knows it, and writes it before setup runs. */
  commit?: string;
}

interface PackageJson {
  version?: string;
  fastra?: TemplateStamp;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  [key: string]: unknown;
}

export const updatePackageJson = (
  pkg: PackageJson,
  selection: Record<string, string>,
  options: { removeSetup: boolean; projectName?: string | undefined },
  manifest: Features = features,
  conditional: ConditionalManifest[] = CONDITIONAL,
): PackageJson => {
  const dropped = droppedConditionals(selection, manifest, conditional);
  const keptDev = conditional
    .filter((entry) => !dropped.includes(entry))
    .flatMap((entry) => entry.devDependencies ?? []);
  const selected = Object.entries(manifest).map(
    ([feature, entry]) => entry.options[selection[feature] ?? ""],
  );
  const all = Object.values(manifest).flatMap((entry) => Object.values(entry.options));

  const keep = (key: "dependencies" | "devDependencies") =>
    new Set(selected.flatMap((option) => option?.[key] ?? []));
  const owned = (key: "dependencies" | "devDependencies") =>
    new Set(all.flatMap((option) => option[key] ?? []));

  const filterDeps = (key: "dependencies" | "devDependencies", extraRemove: string[] = []) => {
    const deps = { ...(pkg[key] ?? {}) };
    const kept = keep(key);
    for (const name of [...owned(key), ...extraRemove]) {
      if (!kept.has(name)) delete deps[name];
    }
    return deps;
  };

  const scripts = { ...(pkg.scripts ?? {}) };
  for (const option of all) {
    for (const name of Object.keys(option.scripts ?? {})) delete scripts[name];
  }
  for (const option of selected) Object.assign(scripts, option?.scripts ?? {});
  if (options.removeSetup) for (const name of SETUP_SCRIPTS) delete scripts[name];
  for (const name of dropped.flatMap((entry) => entry.scripts ?? [])) delete scripts[name];

  // A generated project is its own package, not a copy of the template's metadata
  const {
    repository: _repository,
    homepage: _homepage,
    bugs: _bugs,
    keywords: _keywords,
    author: _author,
    license: _license,
    ...rest
  } = pkg;
  const identity = options.projectName
    ? { ...rest, name: options.projectName, version: "0.1.0", description: "" }
    : pkg;
  // Until the first pass, `version` is Fastra's. That pass replaces it with the project's, so a
  // later pass (the one that removes the setup tool) must keep the stamp it finds.
  const stamp: TemplateStamp = { ...(pkg.version !== undefined && { version: pkg.version }), ...pkg.fastra };

  return {
    ...identity,
    ...(Object.keys(stamp).length > 0 && { fastra: stamp }),
    scripts: Object.fromEntries(Object.entries(scripts).sort(([a], [b]) => a.localeCompare(b))),
    dependencies: filterDeps(
      "dependencies",
      dropped.flatMap((entry) => entry.dependencies ?? []),
    ),
    devDependencies: filterDeps("devDependencies", [
      // A setup dependency stays when something kept needs it too (the generators' prompts)
      ...(options.removeSetup ? SETUP_DEV_DEPENDENCIES.filter((name) => !keptDev.includes(name)) : []),
      ...dropped
        .flatMap((entry) => entry.devDependencies ?? [])
        .filter((name) => options.removeSetup || !SETUP_DEV_DEPENDENCIES.includes(name)),
    ]),
  };
};

export const renderEnvExample = (
  selection: Record<string, string>,
  manifest: Features = features,
): string => {
  const section = (title: string, entries: EnvEntry[]) =>
    [
      `# ${title}`,
      ...entries.flatMap((entry) => [
        ...(entry.comment ? [`# ${entry.comment}`] : []),
        `${entry.key}=${entry.example}`,
      ]),
    ].join("\n");

  const sections = [section("Core", CORE_ENV)];
  for (const [feature, entry] of Object.entries(manifest)) {
    const option = entry.options[selection[feature] ?? ""];
    if (option?.env?.length) sections.push(section(`${entry.label}: ${option.label}`, option.env));
  }
  return `${sections.join("\n\n")}\n`;
};

/** `allowBuilds` for the selected options (every option when `selection` is omitted). */
export const allowBuildsFor = (
  selection?: Record<string, string>,
  manifest: Features = features,
): Record<string, boolean> => {
  const options = Object.entries(manifest).flatMap(([feature, entry]) =>
    selection === undefined
      ? Object.values(entry.options)
      : [entry.options[selection[feature] ?? ""]].filter((option) => option !== undefined),
  );
  const merged: Record<string, boolean> = { ...CORE_ALLOW_BUILDS };
  // An option that needs a script wins over one that only lists the package to skip it
  for (const option of options) {
    for (const [name, allowed] of Object.entries(option.allowBuilds ?? {})) {
      merged[name] = allowed || merged[name] === true;
    }
  }
  return Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)));
};

/** Advisories `pnpm audit` skips for the selected options (every option when `selection` is omitted). */
export const auditIgnoreFor = (
  selection?: Record<string, string>,
  manifest: Features = features,
): AuditIgnore[] =>
  Object.entries(manifest)
    .flatMap(([feature, entry]) =>
      selection === undefined
        ? Object.values(entry.options)
        : [entry.options[selection[feature] ?? ""]].filter((option) => option !== undefined),
    )
    .flatMap((option) => option.auditIgnore ?? []);

const yamlKey = (name: string) => (/^[a-z0-9][\w.-]*$/i.test(name) ? name : `"${name}"`);

/** Minutes a version must have been public before pnpm installs it (3 days). */
export const MINIMUM_RELEASE_AGE_MINUTES = 4320;

/**
 * pnpm-workspace.yaml of a standalone project: which dependencies may run install scripts, which
 * advisories `pnpm audit` skips, and how old a release must be before it is installed.
 */
export const renderWorkspaceYaml = (
  allowBuilds: Record<string, boolean>,
  auditIgnore: AuditIgnore[] = [],
): string =>
  [
    "# Dependencies allowed to run install scripts (true) or skipped (false). Needs pnpm 10.28+.",
    "allowBuilds:",
    ...Object.entries(allowBuilds).map(([name, allowed]) => `  ${yamlKey(name)}: ${allowed}`),
    "",
    ...(auditIgnore.length > 0
      ? [
          "# Advisories `pnpm audit` does not fail on: ones with no fixed release to move to yet.",
          "# Remove an entry when its fix is released.",
          "auditConfig:",
          "  ignoreCves:",
          ...auditIgnore.flatMap(({ cve, reason }) => [`    # ${reason}`, `    - ${cve}`]),
          "",
        ]
      : []),
    "# Do not install a version until it has been public for 3 days (in minutes). Most malicious",
    "# releases are caught and removed within that time. Needs pnpm 10.16+.",
    `minimumReleaseAge: ${MINIMUM_RELEASE_AGE_MINUTES}`,
    "",
  ].join("\n");

// ---------------------------------------------------------------------------
// Apply to a directory
// ---------------------------------------------------------------------------

const DIRECTIVE_FILE_GLOBS = [
  "**/*.{ts,mts,prisma,md,mdc,yml,yaml}",
  "**/Dockerfile",
  "**/Dockerfile.monorepo",
  ".cursor/**/*.mdc",
];
const IGNORE_GLOBS = ["**/node_modules/**", "**/dist/**", "src/generated/**", ".git/**"];

export interface ApplyOptions {
  removeSetup: boolean;
  /** npm package name for the new project; also used as the README title. */
  projectName?: string | undefined;
  /**
   * Set when the project lives in a pnpm workspace: its folder relative to the workspace root
   * (`apps/api`). The Dockerfile then builds from the workspace root, where the lockfile is.
   */
  workspaceAppDir?: string | undefined;
}

const MONOREPO_DOCKERFILE = "Dockerfile.monorepo";

/**
 * Folder of `projectDir` relative to the pnpm workspace that contains it (posix, e.g. `apps/api`),
 * or `undefined` for a standalone project. The project's own pnpm-workspace.yaml does not count.
 */
export const findWorkspaceAppDir = (projectDir: string): string | undefined => {
  const project = path.resolve(projectDir);
  for (let dir = path.dirname(project); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, "pnpm-workspace.yaml"))) {
      return path.relative(dir, project).split(path.sep).join("/");
    }
    if (path.dirname(dir) === dir) return undefined;
  }
};

/**
 * A .dockerignore written for the project folder, rewritten for a build context at the workspace
 * root: every pattern must match at any depth (`node_modules` → all workspace packages').
 */
export const toWorkspaceDockerignore = (dockerignore: string): string =>
  dockerignore
    .split("\n")
    .map((line) => {
      const pattern = line.trim();
      if (pattern === "" || pattern.startsWith("#")) return line;
      return pattern.startsWith("!") ? `!**/${pattern.slice(1)}` : `**/${pattern}`;
    })
    .join("\n");

export interface ApplyResult {
  removed: string[];
  updatedFiles: string[];
  /** Packages setup deleted from package.json (dependencies and devDependencies). */
  removedDependencies: string[];
}

/**
 * Direct dependencies of `importerId` (`.`, or `apps/api` in a workspace) that pnpm-lock.yaml still
 * resolves against a `removed` package as an optional peer, e.g. `drizzle-orm` against `@prisma/client`.
 * pnpm keeps such resolutions for as long as the dependency itself stays locked, so removing Prisma
 * from package.json would leave it, and its engines, installed.
 */
export const dependenciesWithStalePeers = (
  lockfile: string,
  importerId: string,
  removed: string[],
): string[] => {
  const lines = lockfile.split(/\r?\n/);
  const unquote = (value: string) => value.replace(/^(['"])(.*)\1$/, "$2");
  const start = lines.findIndex(
    (line) => /^ {2}\S.*:$/.test(line) && unquote(line.trim().slice(0, -1)) === importerId,
  );
  if (start === -1 || !lines.slice(0, start).includes("importers:")) return [];

  const stale = new Set<string>();
  let dependency = "";
  for (const line of lines.slice(start + 1)) {
    if (/^ {0,2}\S/.test(line)) break;
    const name = /^ {6}(\S.*):$/.exec(line)?.[1];
    if (name !== undefined) dependency = unquote(name);
    const version = /^ {8}version: (.+)$/.exec(line)?.[1] ?? "";
    if (removed.some((pkg) => version.includes(`(${pkg}@`))) stale.add(dependency);
  }
  return [...stale];
};

/** What `applySelection` will do to a folder: found out in full before anything is touched. */
export interface SelectionPlan extends ApplyResult {
  /** Files to write, with their complete new contents */
  writes: { path: string; content: string }[];
  /** Single files that go besides `removed` (replaced by another file) */
  deletes: string[];
}

const isInside = (relative: string, folders: string[]): boolean =>
  folders.some((folder) => relative === folder || relative.startsWith(`${folder}/`));

/**
 * Works out every deletion and every new file content for a selection without changing the
 * folder. A malformed directive, an unknown option or an invalid name throws here, while the
 * project is still whole.
 *
 * Running it again on a folder it was already applied to finds nothing left to do, which is what
 * lets `pnpm setup:project` continue after a step that failed. `removeSetup: false` first and
 * `removeSetup: true` later gives the same project as `removeSetup: true` at once.
 */
export const planSelection = async (
  rootDir: string,
  selection: Selection,
  options: ApplyOptions,
): Promise<SelectionPlan> => {
  validateSelection(selection);
  if (options.projectName !== undefined) validateProjectName(options.projectName);
  const root = path.resolve(rootDir);

  // 1. Paths owned by unselected options (and the setup tool itself)
  const removed = [...pathsToRemove(selection), ...(options.removeSetup ? SETUP_PATHS : [])];

  // Files as they will be: what an earlier step planned to write wins over what is on disk
  const pending = new Map<string, string>();
  const deletes: string[] = [];
  const exists = (relative: string) =>
    !isInside(relative, removed) &&
    !deletes.includes(relative) &&
    (pending.has(relative) || existsSync(path.join(root, relative)));
  const read = async (relative: string) =>
    pending.get(relative) ?? (await readFile(path.join(root, relative), "utf8"));

  // 2. Resolve directives in the remaining files
  const files = await glob(DIRECTIVE_FILE_GLOBS, { cwd: root, ignore: IGNORE_GLOBS, dot: true });
  const updatedFiles: string[] = [];
  for (const relative of files.sort()) {
    // The setup tool's own files describe directives and hold fixtures of them: never rewritten
    if (isInside(relative, removed) || isInside(relative, SETUP_PATHS)) continue;
    const original = await read(relative);
    if (!original.includes("@setup-")) continue;
    const next = processDirectives(original, selection, relative, features, {
      keepTemplateOnly: !options.removeSetup,
    });
    if (next !== original) {
      pending.set(relative, next);
      updatedFiles.push(relative);
    }
  }

  // 3. package.json and .env.example
  const pkg = JSON.parse(await read("package.json")) as PackageJson;
  const nextPkg = updatePackageJson(pkg, selection, options);
  pending.set("package.json", `${JSON.stringify(nextPkg, null, 2)}\n`);
  const namesOf = (json: PackageJson) => Object.keys({ ...json.dependencies, ...json.devDependencies });
  const removedDependencies = namesOf(pkg).filter((name) => !namesOf(nextPkg).includes(name));
  pending.set(".env.example", renderEnvExample(selection));
  // Missing when the project lives in a monorepo: the workspace root owns pnpm settings
  if (exists("pnpm-workspace.yaml")) {
    pending.set(
      "pnpm-workspace.yaml",
      renderWorkspaceYaml(allowBuildsFor(selection), auditIgnoreFor(selection)),
    );
  }

  // Without a database there are no migrations to run before deploy
  if (selection.orm === "none" && exists("railway.json")) {
    const railway = JSON.parse(await read("railway.json")) as { deploy?: Record<string, unknown> };
    delete railway.deploy?.preDeployCommand;
    pending.set("railway.json", `${JSON.stringify(railway, null, 2)}\n`);
  }

  // Inside a pnpm workspace the image is built from the workspace root, where the lockfile is.
  // Docker reads `<Dockerfile>.dockerignore` for that context instead of the project's .dockerignore.
  if (options.workspaceAppDir && exists(MONOREPO_DOCKERFILE)) {
    const dockerfile = await read(MONOREPO_DOCKERFILE);
    pending.set("Dockerfile", dockerfile.replaceAll("__APP_DIR__", options.workspaceAppDir));
    if (exists(".dockerignore")) {
      pending.set("Dockerfile.dockerignore", toWorkspaceDockerignore(await read(".dockerignore")));
      pending.delete(".dockerignore");
      deletes.push(".dockerignore");
    }
  }
  if ((options.removeSetup || options.workspaceAppDir) && exists(MONOREPO_DOCKERFILE)) {
    pending.delete(MONOREPO_DOCKERFILE);
    deletes.push(MONOREPO_DOCKERFILE);
  }

  if (options.projectName) {
    pending.set("README.md", renameReadme(await read("README.md"), options.projectName));
  }

  return {
    removed,
    updatedFiles: updatedFiles.filter((relative) => pending.has(relative)),
    removedDependencies,
    writes: [...pending].map(([relative, content]) => ({ path: relative, content })),
    deletes,
  };
};

/** Carries out a plan: deletions first, then every file with its new contents. */
export const applyPlan = async (rootDir: string, plan: SelectionPlan): Promise<void> => {
  const root = path.resolve(rootDir);
  for (const relative of [...plan.removed, ...plan.deletes]) {
    await rm(path.join(root, relative), { recursive: true, force: true });
  }
  for (const file of plan.writes) await writeFile(path.join(root, file.path), file.content);
};

export const applySelection = async (
  rootDir: string,
  selection: Selection,
  options: ApplyOptions,
): Promise<ApplyResult> => {
  const { writes, deletes, ...result } = await planSelection(rootDir, selection, options);
  await applyPlan(rootDir, { ...result, writes, deletes });
  return result;
};

export const describeSelection = (selection: Selection): string[] =>
  FEATURE_IDS.map((feature: FeatureId) => {
    const options: Record<string, OptionManifest> = features[feature].options;
    return `${features[feature].label}: ${options[selection[feature]]?.label ?? selection[feature]}`;
  });

export const nextStepsFor = (selection: Selection): string[] =>
  FEATURE_IDS.flatMap((feature: FeatureId) => {
    const options: Record<string, OptionManifest> = features[feature].options;
    return options[selection[feature]]?.nextSteps ?? [];
  });
