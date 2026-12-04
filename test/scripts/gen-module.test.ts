import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseFields, parseListOptions, parseModuleName, pluralize } from "../../scripts/gen/model.ts";
import { nameProblem } from "../../scripts/gen/names.ts";
import {
  addImport,
  detectOrm,
  generateModule,
  insertBeforeMarker,
  type Orm,
  planModule,
} from "../../scripts/gen-module.ts";
import { escapeLike } from "../../src/lib/crud.ts";

describe("parseModuleName", () => {
  it("derives every naming form", () => {
    expect(parseModuleName("blog-post")).toEqual({
      singular: {
        camel: "blogPost",
        pascal: "BlogPost",
        kebab: "blog-post",
        snake: "blog_post",
        words: "blog post",
      },
      plural: {
        camel: "blogPosts",
        pascal: "BlogPosts",
        kebab: "blog-posts",
        snake: "blog_posts",
        words: "blog posts",
      },
    });
    expect(parseModuleName("InvoiceLine").plural.snake).toBe("invoice_lines");
  });

  it("accepts an explicit plural for irregular words", () => {
    expect(parseModuleName("person", "people").plural.kebab).toBe("people");
  });

  it.each([
    ["1product", /Invalid module name/],
    ["user", /reserved/],
    ["todo", /reserved/],
  ])("rejects %s", (name, error) => {
    expect(() => parseModuleName(name)).toThrow(error);
  });

  it("rejects a plural equal to the singular", () => {
    expect(() => parseModuleName("sheep", "sheep")).toThrow(/--plural/);
  });

  // The plural names the module's folder: "../../x" would write outside src/modules
  it.each(["../../x", "a/b", "people.ts", ""])(
    "rejects the plural %j, which is not a plain name",
    (plural) => {
      expect(() => parseModuleName("person", plural)).toThrow(/Invalid plural/);
    },
  );
});

describe("names the generated code cannot carry", () => {
  const fields = parseFields("name:string price:decimal stock:int status:enum(draft,published)");
  const list = parseListOptions(fields, { search: "name", sort: "price", filter: "status" });
  const problem = (name: string, orm: Orm, plural?: string) =>
    nameProblem(
      parseModuleName(name, plural, { allowReserved: true }),
      (names) => planModule(names, fields, orm, true, list),
      orm,
    );

  it.each([
    ["page", /needs the name Page/],
    ["http-error", /needs the name HttpError/],
    ["partial", /needs the name Partial/],
    ["app-database", /needs the name AppDatabase/],
    ["date", /JavaScript built-in/],
    ["map", /JavaScript built-in/],
    ["error", /JavaScript built-in/],
    ["promise", /JavaScript built-in/],
  ])("refuses %s with either ORM", (name, reason) => {
    expect(problem(name, "drizzle")).toMatch(reason);
    expect(problem(name, "prisma")).toMatch(reason);
  });

  it("refuses a name whose Drizzle table constant the repository uses for something else", () => {
    expect(problem("row", "drizzle")).toMatch(/needs the name rows/);
    expect(problem("thing", "drizzle", "where")).toMatch(/needs the name where/);
    expect(problem("thing", "drizzle", "uuid")).toMatch(/needs the name uuid/);
  });

  it("refuses a plural that is a reserved word, because it names the Drizzle table constant", () => {
    expect(problem("thing", "drizzle", "delete")).toMatch(/reserved word/);
    expect(problem("thing", "prisma", "delete")).toBeUndefined();
  });

  it.each(["int", "json", "decimal", "date-time"])(
    "refuses %s with Prisma, which has a type of that name",
    (name) => {
      expect(problem(name, "prisma")).toMatch(/Prisma does not allow/);
      expect(problem(name, "drizzle")).toBeUndefined();
    },
  );

  it.each([
    "product",
    "blog-post",
    "event",
    "request",
    "item",
    "order",
    "class",
    "import",
    "record",
    "query",
    "type",
    "index",
  ])("accepts %s with either ORM", (name) => {
    expect(problem(name, "drizzle")).toBeUndefined();
    expect(problem(name, "prisma")).toBeUndefined();
  });
});

describe("pluralize", () => {
  it.each([
    ["product", "products"],
    ["category", "categories"],
    ["day", "days"],
    ["box", "boxes"],
    ["address", "addresses"],
    ["match", "matches"],
  ])("%s → %s", (word, plural) => {
    expect(pluralize(word)).toBe(plural);
  });
});

describe("parseFields", () => {
  it("parses types, optional markers, and snake_case columns", () => {
    expect(parseFields("title:string releasedAt:datetime? price:float")).toEqual([
      { name: "title", column: "title", type: "string", optional: false, index: false },
      { name: "releasedAt", column: "released_at", type: "datetime", optional: true, index: false },
      { name: "price", column: "price", type: "float", optional: false, index: false },
    ]);
  });

  it("parses enum values, indexes, and defaults, with commas inside enum(...)", () => {
    expect(
      parseFields("status:enum(draft, published)=draft,sku:string?!index stock:int=0 price:decimal=5"),
    ).toEqual([
      {
        name: "status",
        column: "status",
        type: "enum",
        optional: false,
        index: false,
        values: ["draft", "published"],
        default: "draft",
      },
      { name: "sku", column: "sku", type: "string", optional: true, index: true },
      { name: "stock", column: "stock", type: "int", optional: false, index: false, default: "0" },
      { name: "price", column: "price", type: "decimal", optional: false, index: false, default: "5" },
    ]);
  });

  it.each([
    ["", /at least one field/],
    ["title", /Invalid field/],
    ["Title:string", /Invalid field/],
    ["title:json", /Invalid type/],
    ["id:string", /added automatically/],
    ["userId:string", /added automatically/],
    ["a:int a:int", /Duplicate/],
    ["status:enum", /list the values/],
    ["status:enum(draft)", /at least two/],
    ["status:enum(Draft,done)", /snake_case/],
    ["title:string(a,b)", /only enum takes/],
    ["status:enum(a,b)=c", /must be one of a, b/],
    ["stock:int=many", /must be a whole number/],
    ["title:string?=x", /defaults to null/],
    ["ownerId:uuid=1", /cannot have a default/],
    ["title:string!unique", /unknown modifier/],
    ['title:string=a"b', /without quotes/],
  ])("rejects %j", (input, error) => {
    expect(() => parseFields(input)).toThrow(error);
  });
});

describe("escapeLike", () => {
  it("escapes LIKE wildcards and the escape character", () => {
    expect(escapeLike("50%_off\\")).toBe("50\\%\\_off\\\\");
    expect(escapeLike("plain")).toBe("plain");
  });
});

describe("parseListOptions", () => {
  const fields = parseFields("name:string note:text? price:decimal status:enum(a,b) ownerRef:uuid? page:int");

  it("resolves field names for search, sort, and filter", () => {
    const list = parseListOptions(fields, { search: "name, note", sort: "price", filter: "status,ownerRef" });

    expect(list.search.map((f) => f.name)).toEqual(["name", "note"]);
    expect(list.sort.map((f) => f.name)).toEqual(["price"]);
    expect(list.filter.map((f) => f.name)).toEqual(["status", "ownerRef"]);
    expect(parseListOptions(fields, {})).toEqual({ search: [], sort: [], filter: [] });
  });

  it.each([
    [{ search: "price" }, /only text is searched/],
    [{ sort: "note" }, /only required/],
    [{ sort: "status" }, /only required/],
    [{ filter: "price" }, /can be filtered/],
    [{ filter: "missing" }, /no such field\. Fields: name, note/],
    [{ filter: "page" }, /already a query parameter/],
  ])("rejects %j", (input, error) => {
    expect(() => parseListOptions(fields, input)).toThrow(error);
  });
});

describe("list options in generated code", () => {
  const names = parseModuleName("product");
  const fields = parseFields("name:string stock:int status:enum(draft,published)");
  const list = parseListOptions(fields, { search: "name", sort: "stock", filter: "status" });
  const file = (orm: "drizzle" | "prisma", suffix: string, withList = true) =>
    planModule(names, fields, orm, true, withList ? list : undefined).find((f) => f.path.endsWith(suffix))
      ?.content ?? "";

  it("adds the query schema only when options are given", () => {
    expect(file("drizzle", "schema.ts")).toContain(
      "export const ListProductsQuerySchema = PaginationQuerySchema.extend({",
    );
    expect(file("drizzle", "schema.ts")).toContain(
      'sort: z.enum(["createdAt", "stock"]).default("createdAt"),',
    );
    expect(file("drizzle", "schema.ts", false)).toContain("querystring: PaginationQuerySchema,");
    expect(file("drizzle", "schema.ts", false)).not.toContain("QuerySchema = ");
  });

  it("escapes LIKE wildcards in both ORMs", () => {
    expect(file("drizzle", "repository/drizzle.ts")).toContain("escapeLike(query.search)");
    expect(file("prisma", "repository/prisma.ts")).toContain("escapeLike(query.search)");
  });

  it("keeps every query scoped to the owner", () => {
    expect(file("drizzle", "repository/drizzle.ts")).toContain("eq(products.userId, userId),");
    expect(file("prisma", "repository/prisma.ts")).toMatch(/const where = \{\n\s+userId,/);
  });

  it.each(["drizzle", "prisma"] as const)(
    "reads sort and order from the query only with --sort (%s)",
    (orm) => {
      const repository = (options: { search?: string; sort?: string; filter?: string }) =>
        planModule(names, fields, orm, true, parseListOptions(fields, options)).find((f) =>
          f.path.endsWith(`repository/${orm}.ts`),
        )?.content ?? "";

      // The query schema has `sort` and `order` only with --sort: reading them without it does not compile
      for (const options of [
        { search: "name" },
        { filter: "status" },
        { search: "name", filter: "status" },
      ]) {
        expect(repository(options)).not.toMatch(/query\.(sort|order)/);
        expect(repository(options)).toMatch(/createdAt/);
      }
      expect(repository({ sort: "stock" })).toMatch(/query\.sort/);
    },
  );

  it.each([true, false])(
    "gives the fake a filter only when the list can be narrowed (owned: %s)",
    (owned) => {
      const fake = (options: { search?: string; sort?: string; filter?: string }) =>
        planModule(names, fields, "drizzle", owned, parseListOptions(fields, options)).find((f) =>
          f.path.startsWith("test/fakes/"),
        )?.content ?? "";

      // With --sort alone a `matches` would ignore both of its parameters, which the linter reports
      expect(fake({ sort: "stock" })).not.toContain("matches");
      expect(fake({ sort: "stock" })).toContain("sorted(");
      expect(fake({ filter: "status" })).toContain(".filter((row) => matches(row, query))");
      expect(fake({ search: "name", sort: "stock" })).toContain(".filter((row) => matches(row, query))");
    },
  );
});

describe("source editing", () => {
  it("inserts before a marker with the marker's indentation", () => {
    const content = "return {\n    todos: x,\n    // @gen:factories\n};";

    expect(insertBeforeMarker(content, "@gen:factories", "products: y,", "f.ts")).toBe(
      "return {\n    todos: x,\n    products: y,\n    // @gen:factories\n};",
    );
    expect(() => insertBeforeMarker(content, "@gen:missing", "x", "f.ts")).toThrow(/marker/);
  });

  it("adds an import after the last import, including multi-line ones", () => {
    const content = 'import a from "a";\nimport {\n  b,\n} from "b";\n\nconst x = 1;';

    expect(addImport(content, 'import c from "c";')).toBe(
      'import a from "a";\nimport {\n  b,\n} from "b";\nimport c from "c";\n\nconst x = 1;',
    );
  });
});

describe("generateModule", () => {
  it("detects the ORM of this project", async () => {
    expect(["drizzle", "prisma"]).toContain(await detectOrm(process.cwd()));
  });

  it("plans the full module in a dry run without writing", async () => {
    // A name no project has a module for: this test also runs in generated projects
    const files = await generateModule({
      root: process.cwd(),
      name: "dry-run-probe",
      fields: "name:string",
      dryRun: true,
    });
    const orm = await detectOrm(process.cwd());

    expect(files).toEqual(
      expect.arrayContaining([
        "src/modules/dry-run-probes/routes.ts",
        `src/modules/dry-run-probes/repository/${orm}.ts`,
        "test/dry-run-probes.test.ts",
        `test/repositories/dry-run-probes.${orm}.test.ts`,
      ]),
    );
  });

  it("refuses to overwrite an existing module", async () => {
    await expect(
      generateModule({
        root: process.cwd(),
        // src/modules/health exists in every project
        name: "health-item",
        plural: "health",
        fields: "name:string",
        dryRun: true,
      }),
    ).rejects.toThrow(/Refusing to overwrite/);
  });

  it("refuses a name that would not compile, before planning any file", async () => {
    await expect(
      generateModule({ root: process.cwd(), name: "page", fields: "title:string", dryRun: true }),
    ).rejects.toThrow(/"page" cannot be generated: .*Page.*Choose another name/);
  });

  /** The files gen:module edits, copied where a test can break them and generate into. */
  const copyOfProject = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), "gen-module-"));
    const orm = await detectOrm(process.cwd());
    const files = [
      "src/container.ts",
      "src/app.ts",
      "src/config/swagger.ts",
      "src/db/index.ts",
      "test/helpers.ts",
      ...(orm === "drizzle" ? ["src/db/drizzle/schema/index.ts"] : []),
    ];
    for (const file of files) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await cp(path.join(process.cwd(), file), path.join(dir, file));
    }
    return dir;
  };

  it("creates nothing when a // @gen: marker is missing", async () => {
    const dir = await copyOfProject();
    const helpers = path.join(dir, "test/helpers.ts");
    await writeFile(helpers, (await readFile(helpers, "utf8")).replace("// @gen:fakes", "// moved"));
    const containerBefore = await readFile(path.join(dir, "src/container.ts"), "utf8");

    await expect(
      generateModule({ root: dir, name: "widget", fields: "name:string", skipTooling: true }),
    ).rejects.toThrow(/@gen:fakes.*\n.*Nothing was created/);

    expect(existsSync(path.join(dir, "src/modules/widgets"))).toBe(false);
    expect(existsSync(path.join(dir, "test/widgets.test.ts"))).toBe(false);
    // The registrations that come before the broken one are not half-applied either
    expect(await readFile(path.join(dir, "src/container.ts"), "utf8")).toBe(containerBefore);
    await rm(dir, { recursive: true, force: true });
  });

  it("writes the module and registers it when every marker is there", async () => {
    const dir = await copyOfProject();

    await generateModule({ root: dir, name: "widget", fields: "name:string", skipTooling: true });

    expect(existsSync(path.join(dir, "src/modules/widgets/routes.ts"))).toBe(true);
    expect(await readFile(path.join(dir, "src/app.ts"), "utf8")).toContain("widgetRoutes");
    expect(await readFile(path.join(dir, "test/helpers.ts"), "utf8")).toContain(
      "createMemoryWidgetRepository",
    );
    await rm(dir, { recursive: true, force: true });
  });
});

describe("int fields", () => {
  const names = parseModuleName("product");
  const schema = (fields: string, filter?: string) => {
    const parsed = parseFields(fields);
    const list = parseListOptions(parsed, { filter });
    return planModule(names, parsed, "drizzle", true, list).find((file) => file.path.endsWith("schema.ts"))
      ?.content;
  };

  // A Postgres integer holds 32 bits: 3e9 passed z.number().int() and failed in the database with a 500
  it("accept only what the integer column can hold", () => {
    expect(schema("stock:int")).toContain("stock: z.int32(),");
    expect(schema("stock:int")).not.toContain("z.number().int()");
    expect(schema("stock:int", "stock")).toContain(
      "stock: z.coerce.number<string>().int().min(-2147483648).max(2147483647).optional(),",
    );
  });

  it("refuse a default the column cannot hold", () => {
    expect(() => parseFields("stock:int=3000000000")).toThrow(/whole number from -2147483648 to 2147483647/);
    expect(parseFields("stock:int=2147483647")[0]?.default).toBe("2147483647");
  });
});

describe("planModule ownership", () => {
  const names = parseModuleName("note");
  const fields = parseFields("title:string");
  const content = (files: { path: string; content: string }[], suffix: string) =>
    files.find((file) => file.path.endsWith(suffix))?.content ?? "";

  it("scopes user-owned modules by userId and requires auth", () => {
    const files = planModule(names, fields, "drizzle", true);

    expect(content(files, "routes.ts")).toContain('addHook("onRequest", authenticate)');
    expect(content(files, "routes.ts")).not.toContain("writeLimit");
    expect(content(files, "repository/types.ts")).toContain("CrudRepository<");
    expect(content(files, "schema/notes.ts")).toContain('userId: text("user_id")');
    expect(content(files, "test/notes.test.ts")).toContain("hides other users' records");
  });

  it.each(["drizzle", "prisma"] as const)("creates public %s modules without users or auth", (orm) => {
    const files = planModule(names, fields, orm, false);
    const all = files.map((file) => file.content).join("\n");

    expect(all).not.toMatch(/userId|getAuthUser|bearer\(/);
    expect(content(files, "routes.ts")).not.toContain('from "../../auth/middleware.ts"');
    // Anyone can call POST, PATCH, and DELETE, so each gets a limit of its own
    expect(content(files, "routes.ts").match(/config: writeLimit,/g)).toHaveLength(3);
    expect(content(files, "test/notes.test.ts")).toContain("limits writes more tightly than reads");
    expect(content(files, "repository/types.ts")).toContain("PublicCrudRepository<");
    expect(content(files, `repositories/notes.${orm}.test.ts`)).toContain(
      "describePublicCrudRepositoryContract",
    );
  });
});
