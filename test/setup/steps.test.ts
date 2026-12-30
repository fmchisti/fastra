import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Runner } from "../../setup/database.ts";
import type { Selection } from "../../setup/features.ts";
import {
  conflictWithState,
  readState,
  runSetup,
  type SetupOptions,
  STATE_FILE,
  UnfinishedSetupError,
} from "../../setup/steps.ts";
import { createTemplate, filesOf } from "./template.ts";

const selection: Selection = { auth: "none", orm: "drizzle", storage: "none", redis: "none", deploy: "none" };
const options: SetupOptions = { projectName: "shop-api", selection, keepSetup: false, skipInstall: false };

const INSTALL = "pnpm install --no-frozen-lockfile --config.modules-cache-max-age=0";
const MIGRATIONS = "pnpm exec drizzle-kit generate --name init";
const EXAMPLE = "pnpm exec tsx scripts/gen-module.ts note --fields title:string body:text?";
const FORMAT = "pnpm exec biome check --write .";
const TYPE_CHECK = "pnpm type-check";

const roots: string[] = [];
const template = async (files?: Record<string, string>) => {
  const root = await createTemplate(files);
  roots.push(root);
  return root;
};
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** Runs nothing and records every command. A command that contains `failOn` fails. */
const recorder = (failOn?: string, before?: (line: string) => Promise<void>) => {
  const commands: string[] = [];
  const run: Runner = async (command, args) => {
    const line = [command, ...args].join(" ");
    commands.push(line);
    await before?.(line);
    if (failOn !== undefined && line.includes(failOn)) throw new Error(`Command failed: ${line}`);
  };
  return { commands, io: { run, step: () => undefined } };
};

const packageOf = async (root: string) =>
  JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as {
    name: string;
    version: string;
    fastra?: { version?: string; commit?: string };
    scripts: Record<string, string>;
    devDependencies: Record<string, string>;
  };

describe("runSetup", () => {
  it("runs the steps in order and removes the setup tool at the end", async () => {
    const root = await template();
    const { commands, io } = recorder();

    await runSetup(root, options, io);

    expect(commands).toEqual([INSTALL, MIGRATIONS, EXAMPLE, INSTALL, FORMAT, TYPE_CHECK]);
    expect(existsSync(path.join(root, "setup"))).toBe(false);
    expect(existsSync(path.join(root, ".env"))).toBe(true);
    const pkg = await packageOf(root);
    expect(pkg.name).toBe("shop-api");
    expect(pkg.scripts).not.toHaveProperty("setup:project");
    expect(pkg.devDependencies).not.toHaveProperty("tinyglobby");
    expect(existsSync(path.join(root, "CHANGELOG.md"))).toBe(false);
  });

  it("records which Fastra version the project came from", async () => {
    const root = await template();

    await runSetup(root, options, recorder().io);

    // The project starts at its own version; the template's (1.0.0 in this fixture) is kept apart
    expect(await packageOf(root)).toMatchObject({ version: "0.1.0", fastra: { version: "1.0.0" } });
  });

  it("keeps the commit create-fastra wrote into package.json before setup", async () => {
    const root = await template();
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const pkgPath = path.join(root, "package.json");
    const downloaded = JSON.parse(await readFile(pkgPath, "utf8")) as Record<string, unknown>;
    await writeFile(pkgPath, `${JSON.stringify({ ...downloaded, fastra: { commit } }, null, 2)}\n`);

    await runSetup(root, options, recorder().io);

    expect((await packageOf(root)).fastra).toEqual({ version: "1.0.0", commit });
  });

  it("keeps the setup tool and the choices when a step fails", async () => {
    const root = await template();

    await expect(runSetup(root, options, recorder("pnpm install").io)).rejects.toThrow(
      `Command failed: ${INSTALL}`,
    );

    // What was not selected is gone...
    expect(existsSync(path.join(root, "src/auth"))).toBe(false);
    // ...and the tool that can finish the job is still complete
    expect(existsSync(path.join(root, "setup/cli.ts"))).toBe(true);
    const pkg = await packageOf(root);
    expect(pkg.scripts).toHaveProperty("setup:project");
    expect(pkg.devDependencies).toHaveProperty("tinyglobby");
    expect(await readState(root)).toEqual({
      projectName: "shop-api",
      selection,
      removedDependencies: ["@supabase/supabase-js"],
      databaseDone: false,
    });
  });

  it.each(["pnpm install", "drizzle-kit", "gen-module"])(
    "gives the same project when it continues after a failed %s",
    async (failOn) => {
      const straight = await template();
      await runSetup(straight, options, recorder().io);

      const root = await template();
      await expect(runSetup(root, options, recorder(failOn).io)).rejects.toThrow("Command failed");
      await runSetup(root, options, recorder().io);

      expect(await filesOf(root)).toEqual(await filesOf(straight));
    },
  );

  it("does not generate the example module again when it is already there", async () => {
    const root = await template();
    // The generator wrote its files, then one of its tools failed
    const failed = recorder("gen-module", async (line) => {
      if (line.includes("gen-module")) await mkdir(path.join(root, "src/modules/notes"), { recursive: true });
    });
    await expect(runSetup(root, options, failed.io)).rejects.toThrow("Command failed");

    const { commands, io } = recorder();
    await runSetup(root, options, io);

    // The initial migration is generated again and then covers the module's table
    expect(commands).toEqual([INSTALL, MIGRATIONS, INSTALL, FORMAT, TYPE_CHECK]);
  });

  it("with keepSetup, leaves the tool for a later run to remove", async () => {
    const straight = await template();
    await runSetup(straight, options, recorder().io);

    const root = await template();
    await runSetup(root, { ...options, keepSetup: true }, recorder().io);
    expect(existsSync(path.join(root, "setup/cli.ts"))).toBe(true);
    expect(await readFile(path.join(root, "AGENTS.md"), "utf8")).toContain("@setup-template-only");
    expect(await readState(root)).toMatchObject({ databaseDone: true });
    expect((await packageOf(root)).fastra).toEqual({ version: "1.0.0" });

    const { commands, io } = recorder();
    await runSetup(root, options, io);

    // Migrations and the example module were created by the first run
    expect(commands).toEqual([INSTALL, INSTALL, FORMAT, TYPE_CHECK]);
    expect(await filesOf(root)).toEqual(await filesOf(straight));
    // By now package.json's version is the project's: the stamp is the one the first run wrote
    expect(await packageOf(root)).toMatchObject({ version: "0.1.0", fastra: { version: "1.0.0" } });
  });

  it("names the commands that are left when a step fails after the tool is gone", async () => {
    const root = await template();

    const error = await runSetup(root, options, recorder(TYPE_CHECK).io).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UnfinishedSetupError);
    expect(error).toMatchObject({
      message: `Command failed: ${TYPE_CHECK}`,
      remaining: ["pnpm type-check", "pnpm env:init"],
    });
    expect(existsSync(path.join(root, "setup"))).toBe(false);
  });

  it("skips both installs with skipInstall", async () => {
    const root = await template();
    const { commands, io } = recorder();

    await runSetup(root, { ...options, skipInstall: true }, io);

    expect(commands).toEqual([MIGRATIONS, EXAMPLE, FORMAT, TYPE_CHECK]);
  });

  it("changes nothing when the selection cannot be applied", async () => {
    const root = await template({
      "src/broken.ts": "// Prose about @setup-select, not a directive\nexport const x = 1;\n",
    });
    const before = await filesOf(root);
    const { commands, io } = recorder();

    await expect(runSetup(root, options, io)).rejects.toThrow(/src\/broken\.ts:1/);

    expect(await filesOf(root)).toEqual(before);
    expect(commands).toEqual([]);
  });

  it("refuses other choices once it has started", async () => {
    const root = await template();
    await expect(runSetup(root, options, recorder("pnpm install").io)).rejects.toThrow();

    await expect(
      runSetup(root, { ...options, selection: { ...selection, orm: "prisma" } }, recorder().io),
    ).rejects.toThrow(/cannot change to --orm prisma \(it started with drizzle\)/);
  });
});

describe("conflictWithState", () => {
  const state = { projectName: "shop-api", selection, removedDependencies: [], databaseDone: false };

  it("accepts no options, or the same ones", () => {
    expect(conflictWithState(state, { selection: {} })).toBeUndefined();
    expect(conflictWithState(state, { name: "shop-api", selection: { orm: "drizzle" } })).toBeUndefined();
  });

  it("names every option that differs", () => {
    expect(conflictWithState(state, { name: "other", selection: { auth: "logto", orm: "drizzle" } })).toMatch(
      /--name other \(it started as shop-api\), --auth logto \(it started with none\)\. Run pnpm setup:project without/,
    );
  });
});

describe("readState", () => {
  it("returns nothing in a project where setup has not started", async () => {
    expect(await readState(await template())).toBeUndefined();
  });

  it.each([
    ["not JSON", "{"],
    [
      "an unknown option",
      JSON.stringify({ projectName: "a", selection: {}, removedDependencies: [], databaseDone: false }),
    ],
  ])("refuses a file with %s", async (_case, content) => {
    const root = await template();
    await writeFile(path.join(root, STATE_FILE), content);

    await expect(readState(root)).rejects.toThrow(/setup\/\.state\.json records a setup .* cannot be read/);
  });
});
