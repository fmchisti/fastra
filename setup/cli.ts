import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import * as p from "@clack/prompts";
import type { Runner } from "./database.ts";
import {
  allowedOptions,
  describeSelection,
  findWorkspaceAppDir,
  nextStepsFor,
  toProjectName,
  validateProjectName,
  validateSelection,
} from "./engine.ts";
import { FEATURE_IDS, type FeatureId, features, type OptionManifest, type Selection } from "./features.ts";
import { conflictWithState, readState, runSetup, STATE_FILE, UnfinishedSetupError } from "./steps.ts";

const HELP = `
Configure a new project created from Fastra. Deletes code, dependencies and env
vars for everything you do not select.

Usage:
  pnpm setup:project                           interactive
  pnpm setup:project --name shop-api --auth logto --orm prisma --storage s3 --redis redis --deploy railway --yes

Options:
  --name         package name for the project (default: folder name)
${FEATURE_IDS.map((id) => `  --${id.padEnd(10)} ${Object.keys(features[id].options).join(" | ")}  (default: ${features[id].default})`).join("\n")}
  --yes          use defaults for anything not passed, skip confirmation
  --dir          project directory (default: current directory)
  --skip-install do not run pnpm install (migrations are still regenerated)
  --keep-setup   keep the setup tool; run again without this option to remove it
  --force        run even if git has uncommitted changes
  --help

If a step fails (the install without a network, for example), fix the problem and
run pnpm setup:project again: it continues with the choices already made.
`;

const inheritRunner: Runner = async (command, args, options) => {
  execFileSync(command, args, { ...options, stdio: "inherit" });
};

const isGitDirty = (cwd: string): boolean => {
  try {
    return (
      execFileSync("git", ["status", "--porcelain"], {
        cwd,
        encoding: "utf8",
        // Outside a git repository git prints "fatal: not a git repository"; that is expected here
        stdio: ["ignore", "pipe", "ignore"],
      }).trim().length > 0
    );
  } catch {
    return false; // not a git repo
  }
};

interface Flags {
  name: string | undefined;
  yes: boolean;
  features: { [K in FeatureId]: string | undefined };
}

const cancelled = (): never => {
  p.cancel("Setup cancelled. Nothing was changed.");
  process.exit(0);
};

/** The project name and the five choices: from the flags, the defaults (`--yes`), or questions. */
const askChoices = async (
  cwd: string,
  flags: Flags,
): Promise<{ projectName: string; selection: Selection }> => {
  const defaultName = toProjectName(path.basename(cwd));
  let projectName = flags.name ?? defaultName;
  if (flags.name === undefined && !flags.yes) {
    const answer = await p.text({
      message: "Project name",
      placeholder: defaultName,
      defaultValue: defaultName,
      validate: (value) => {
        try {
          validateProjectName(value || defaultName);
          return undefined;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
    });
    if (p.isCancel(answer)) return cancelled();
    projectName = answer || defaultName;
  }
  validateProjectName(projectName);

  const selection: Record<string, string> = {};
  for (const feature of FEATURE_IDS) {
    const manifest = features[feature];
    const passed = flags.features[feature];
    if (typeof passed === "string") {
      selection[feature] = passed;
      continue;
    }
    // Hide options that cannot work with earlier answers (e.g. Better Auth without a database)
    const allowed = allowedOptions(selection, feature);
    const fallback = allowed.includes(manifest.default) ? manifest.default : (allowed[0] ?? manifest.default);
    if (flags.yes || allowed.length === 1) {
      selection[feature] = fallback;
      continue;
    }
    const options: Record<string, OptionManifest> = manifest.options;
    const answer = await p.select({
      message: manifest.label,
      initialValue: fallback,
      options: allowed.map((value) => ({
        value,
        label: options[value]?.label ?? value,
        ...(options[value]?.hint && { hint: options[value]?.hint }),
      })),
    });
    if (p.isCancel(answer)) return cancelled();
    selection[feature] = answer;
  }

  validateSelection(selection);
  return { projectName, selection: selection as Selection };
};

const main = async () => {
  const { values } = parseArgs({
    options: {
      name: { type: "string" },
      auth: { type: "string" },
      orm: { type: "string" },
      storage: { type: "string" },
      redis: { type: "string" },
      deploy: { type: "string" },
      yes: { type: "boolean", default: false },
      dir: { type: "string", default: process.cwd() },
      "skip-install": { type: "boolean", default: false },
      "keep-setup": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  const flags: Flags = {
    name: values.name,
    yes: values.yes,
    // Fails to compile if a feature in features.ts has no matching flag above
    features: {
      auth: values.auth,
      orm: values.orm,
      storage: values.storage,
      redis: values.redis,
      deploy: values.deploy,
    },
  };

  if (values.help) {
    console.log(HELP);
    return;
  }

  const cwd = path.resolve(String(values.dir));
  p.intro("Fastra setup");

  // A setup that stopped at a failed step left its choices: continue with them
  const started = await readState(cwd);
  if (started) {
    const conflict = conflictWithState(started, { name: flags.name, selection: flags.features });
    if (conflict) {
      p.cancel(conflict);
      process.exit(1);
    }
    p.log.step("Continuing the setup that started here earlier, with the same choices");
  } else if (!values.force && isGitDirty(cwd)) {
    p.cancel(
      "Git has uncommitted changes. Commit or stash them first (setup deletes files), or pass --force.",
    );
    process.exit(1);
  }

  const { projectName, selection } = started ?? (await askChoices(cwd, flags));
  p.note([`Name: ${projectName}`, ...describeSelection(selection)].join("\n"), "Selection");

  if (!started && !values.yes) {
    const confirmed = await p.confirm({ message: "Apply? Unselected providers will be deleted." });
    if (p.isCancel(confirmed) || !confirmed) cancelled();
  }

  const workspaceAppDir = findWorkspaceAppDir(cwd);
  if (workspaceAppDir) {
    p.log.step(
      `pnpm workspace detected: the Dockerfile builds from its root (docker build -f ${workspaceAppDir}/Dockerfile .)`,
    );
  }

  try {
    await runSetup(
      cwd,
      {
        projectName,
        selection,
        keepSetup: values["keep-setup"],
        skipInstall: values["skip-install"],
        workspaceAppDir,
      },
      { run: inheritRunner, step: (message) => p.log.step(message) },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof UnfinishedSetupError) {
      p.cancel(
        [
          message,
          "The project is created and the setup tool has removed itself, but this last step failed.",
          "Fix the problem above, then run what was left:",
          ...error.remaining.map((command) => `  ${command}`),
        ].join("\n"),
      );
    } else if (existsSync(path.join(cwd, STATE_FILE))) {
      p.cancel(
        [
          message,
          "Setup stopped before it was done. Your choices are saved.",
          "Fix the problem above, then run it again to continue:",
          "  pnpm setup:project",
        ].join("\n"),
      );
    } else {
      p.cancel(`${message}\nNothing was changed.`);
    }
    process.exit(1);
  }

  const steps = [
    "Review .env            # provider keys and URLs",
    ...(selection.orm !== "none" || selection.redis !== "none"
      ? ["pnpm db:up             # local services in Docker (or point the URLs elsewhere)"]
      : []),
    ...(selection.orm !== "none" ? ["pnpm db:migrate"] : []),
    "pnpm dev               # http://localhost:3000/api/docs",
    ...nextStepsFor(selection),
  ];
  p.note(steps.join("\n"), "Next steps");
  p.outro(
    values["keep-setup"]
      ? "Done. The setup tool is kept: run pnpm setup:project again to remove it."
      : "Done. Commit the result to start your project.",
  );
};

main().catch((error: unknown) => {
  p.cancel(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
