import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const FILES: Record<string, string> = {
  "package.json": `${JSON.stringify(
    {
      name: "fastra",
      version: "1.0.0",
      scripts: {
        dev: "tsx watch src/index.ts",
        "setup:project": "tsx setup/cli.ts",
        "setup:verify": "tsx setup/verify.ts",
      },
      dependencies: { fastify: "5.0.0", "@supabase/supabase-js": "2.0.0", "drizzle-orm": "1.0.0" },
      devDependencies: { "@clack/prompts": "1.0.0", tinyglobby: "1.0.0", typescript: "5.0.0" },
    },
    null,
    2,
  )}\n`,
  "README.md": "# Fastra\n\nA backend template.\n",
  "CHANGELOG.md": "# Changelog\n\n## 1.0.0\n",
  "AGENTS.md": [
    "# AGENTS.md",
    "<!-- @setup-template-only -->",
    "- `@setup-select`, `@setup-if`: resolved and removed by `pnpm setup:project`.",
    "<!-- @setup-endif -->",
    "## Git",
    "",
  ].join("\n"),
  "docs/template.md": "How `@setup-select` works.\n",
  "setup/cli.ts": "// the setup tool\n",
  "src/app.ts": [
    "// @setup-if auth!=none",
    'import "./auth/index.ts";',
    "// @setup-endif",
    'import "./db/drizzle/client.ts"; // @setup-select orm',
    "export const app = 1;",
    "",
  ].join("\n"),
  "src/auth/index.ts": 'export * from "./providers/supabase/index.ts"; // @setup-select auth\n',
  "src/auth/providers/supabase/index.ts": "export const provider = 1;\n",
  "src/db/drizzle/client.ts": "export const db = 1;\n",
  "src/db/prisma/client.ts": "export const db = 2;\n",
};

/**
 * A template small enough for a test: the setup tool, a provider to remove, and files with
 * directives. `files` adds to these or replaces them.
 */
export const createTemplate = async (files: Record<string, string> = {}): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), "fastra-setup-"));
  for (const [relative, content] of Object.entries({ ...FILES, ...files })) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content);
  }
  return root;
};

/** Every file below `root` with its contents, to compare two folders. `.env` holds random secrets and is left out. */
export const filesOf = async (root: string): Promise<Record<string, string>> => {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files: Record<string, string> = {};
  for (const entry of entries.filter((candidate) => candidate.isFile())) {
    const relative = path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/");
    if (relative !== ".env") files[relative] = await readFile(path.join(root, relative), "utf8");
  }
  return files;
};
