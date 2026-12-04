import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { initEnv } from "../scripts/init-env.ts";
import { createExampleModule, formatProject, type Runner, regenerateDatabaseArtifacts } from "./database.ts";
import {
  applyPlan,
  applySelection,
  dependenciesWithStalePeers,
  planSelection,
  validateProjectName,
  validateSelection,
} from "./engine.ts";
import { FEATURE_IDS, type FeatureId, type Selection } from "./features.ts";

/**
 * Where a setup that has started keeps its choices, so `pnpm setup:project` can continue after a
 * step failed (no network during the install, a tool that did not start). The file is in the
 * setup tool's own folder and goes with it.
 */
export const STATE_FILE = "setup/.state.json";

export interface SetupState {
  projectName: string;
  selection: Selection;
  /** Packages the first run took out of package.json. The install needs them to correct the lockfile. */
  removedDependencies: string[];
  /** The initial migration and the example module exist and are not created a second time. */
  databaseDone: boolean;
}

const StateSchema = z.object({
  projectName: z.string(),
  selection: z.record(z.string(), z.string()),
  removedDependencies: z.array(z.string()),
  databaseDone: z.boolean(),
});

export const readState = async (cwd: string): Promise<SetupState | undefined> => {
  const file = path.join(cwd, STATE_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const state = StateSchema.parse(JSON.parse(await readFile(file, "utf8")));
    validateSelection(state.selection);
    validateProjectName(state.projectName);
    return { ...state, selection: state.selection as Selection };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${STATE_FILE} records a setup that started here, but it cannot be read (${reason}). Create the project again.`,
    );
  }
};

const writeState = async (cwd: string, state: SetupState): Promise<void> => {
  await writeFile(path.join(cwd, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
};

/**
 * Why a setup that has started cannot go on with the options passed now, or `undefined` when they
 * agree with it. What was not selected is already deleted, so another choice cannot be applied.
 */
export const conflictWithState = (
  state: SetupState,
  passed: { name?: string | undefined; selection: Partial<Record<FeatureId, string | undefined>> },
): string | undefined => {
  const changed = [
    ...(passed.name !== undefined && passed.name !== state.projectName
      ? [`--name ${passed.name} (it started as ${state.projectName})`]
      : []),
    ...FEATURE_IDS.flatMap((feature) => {
      const value = passed.selection[feature];
      return value !== undefined && value !== state.selection[feature]
        ? [`--${feature} ${value} (it started with ${state.selection[feature]})`]
        : [];
    }),
  ];
  if (changed.length === 0) return undefined;
  return `Setup has already started here and deleted what was not selected, so it cannot change to ${changed.join(", ")}. Run pnpm setup:project without these options to finish it, or create the project again to choose differently.`;
};

/**
 * A step failed after the setup tool removed itself. The project is complete except for
 * `remaining`, the commands that had not run yet.
 */
export class UnfinishedSetupError extends Error {
  readonly remaining: string[];

  constructor(cause: unknown, remaining: string[]) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "UnfinishedSetupError";
    this.remaining = remaining;
  }
}

export interface SetupOptions {
  projectName: string;
  selection: Selection;
  /** `--keep-setup`: leave the setup tool in the project when everything is done */
  keepSetup: boolean;
  skipInstall: boolean;
  /** The project's folder inside a pnpm workspace (`apps/api`), see `findWorkspaceAppDir` */
  workspaceAppDir?: string | undefined;
}

export interface SetupIo {
  run: Runner;
  /** Called with a line of progress as each step starts */
  step: (message: string) => void;
}

/**
 * pnpm keeps a dependency resolved against removed packages (drizzle-orm against @prisma/client, an
 * optional peer) while that dependency stays in the lockfile, which leaves Prisma and its engines
 * installed in a Drizzle project. Dropping such dependencies from the lockfile for one
 * `--lockfile-only` run makes the real install resolve them again. Other locked versions are kept.
 */
const unlockStalePeers = async (
  cwd: string,
  workspaceAppDir: string | undefined,
  removed: string[],
  run: Runner,
) => {
  const lockfileDir = workspaceAppDir
    ? path.resolve(cwd, ...workspaceAppDir.split("/").map(() => ".."))
    : cwd;
  const lockfilePath = path.join(lockfileDir, "pnpm-lock.yaml");
  if (!existsSync(lockfilePath)) return;
  const stale = dependenciesWithStalePeers(
    await readFile(lockfilePath, "utf8"),
    workspaceAppDir ?? ".",
    removed,
  );
  if (stale.length === 0) return;

  const pkgPath = path.join(cwd, "package.json");
  const original = await readFile(pkgPath, "utf8");
  const pkg = JSON.parse(original) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  for (const name of stale) {
    delete pkg.dependencies?.[name];
    delete pkg.devDependencies?.[name];
  }
  try {
    await writeFile(pkgPath, JSON.stringify(pkg, null, 2));
    await run("pnpm", ["install", "--lockfile-only", "--no-frozen-lockfile"], { cwd, env: process.env });
  } finally {
    await writeFile(pkgPath, original);
  }
};

const install = async (cwd: string, run: Runner) => {
  // Setup edits package.json on purpose; CI environments default to a frozen lockfile.
  // pnpm keeps packages nothing depends on any more in node_modules for a week: delete the
  // unselected providers' (several hundred MB) now.
  await run("pnpm", ["install", "--no-frozen-lockfile", "--config.modules-cache-max-age=0"], {
    cwd,
    env: process.env,
  });
};

/**
 * Turns the template in `cwd` into the selected project.
 *
 * The setup tool removes itself only after the steps that depend on the machine have worked: the
 * install (network, registry), the migration tools, and the module generator. When one of them
 * fails, the choices stay in `STATE_FILE` and a second call continues with them: every step up to
 * there can run again on its own result.
 *
 * Nothing is changed when the selection cannot be applied at all (a malformed directive, an
 * invalid combination): both passes are planned in full first.
 */
export const runSetup = async (cwd: string, options: SetupOptions, io: SetupIo): Promise<void> => {
  const { projectName, selection, workspaceAppDir } = options;
  const apply = { projectName, workspaceAppDir };
  const started = await readState(cwd);
  if (started) {
    const conflict = conflictWithState(started, { name: projectName, selection });
    if (conflict) throw new Error(conflict);
  }

  // 1. Delete what was not selected. The setup tool and its dependencies stay for now.
  if (!started && !options.keepSetup) await planSelection(cwd, selection, { ...apply, removeSetup: true });
  const plan = await planSelection(cwd, selection, { ...apply, removeSetup: false });
  let state: SetupState = started ?? {
    projectName,
    selection,
    removedDependencies: plan.removedDependencies,
    databaseDone: false,
  };
  await writeState(cwd, state);
  await applyPlan(cwd, plan);
  if (!started) io.step(`Removed ${plan.removed.length} paths, updated ${plan.updatedFiles.length} files`);

  // 2. The steps that can fail for reasons outside the project
  if (!options.skipInstall) {
    io.step("Installing dependencies");
    await unlockStalePeers(cwd, workspaceAppDir, state.removedDependencies, io.run);
    await install(cwd, io.run);
  }
  if (!state.databaseDone) {
    if (selection.orm !== "none") {
      // The initial migration must match the selected schema
      io.step("Generating database migrations");
      await regenerateDatabaseArtifacts(cwd, selection.orm, io.run);
    }
    if (await createExampleModule(cwd, selection, io.run)) {
      io.step("Created a public `notes` example module (database without auth)");
    }
    state = { ...state, databaseDone: true };
    await writeState(cwd, state);
  }

  // 3. Remove the setup tool, then what only the finished project can show
  let setupDependencies: string[] = [];
  if (!options.keepSetup) {
    setupDependencies = (await applySelection(cwd, selection, { ...apply, removeSetup: true }))
      .removedDependencies;
  }
  const last: { label: string; command: string; run: () => Promise<void> }[] = [
    ...(setupDependencies.length > 0 && !options.skipInstall
      ? [
          {
            label: "Removing the setup tool's dependencies",
            command: "pnpm install",
            run: () => install(cwd, io.run),
          },
        ]
      : []),
    { label: "Formatting", command: "pnpm check:fix", run: () => formatProject(cwd, io.run) },
    {
      label: "Type-checking",
      command: "pnpm type-check",
      run: () => io.run("pnpm", ["type-check"], { cwd, env: process.env }),
    },
    {
      label: "Creating .env",
      command: "pnpm env:init",
      run: async () => {
        if (await initEnv(cwd)) io.step("Created .env from .env.example (secrets generated)");
      },
    },
  ];
  for (const [index, step] of last.entries()) {
    if (step.command !== "pnpm env:init") io.step(step.label);
    try {
      await step.run();
    } catch (error) {
      // With --keep-setup the tool is still there and can simply run again
      if (options.keepSetup) throw error;
      throw new UnfinishedSetupError(
        error,
        last.slice(index).map((left) => left.command),
      );
    }
  }
};
