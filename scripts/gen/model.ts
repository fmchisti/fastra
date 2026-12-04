export interface NameForms {
  /** productCategory */
  camel: string;
  /** ProductCategory */
  pascal: string;
  /** product-category */
  kebab: string;
  /** product_category */
  snake: string;
  /** product category */
  words: string;
}

export interface ModuleNames {
  singular: NameForms;
  plural: NameForms;
}

export const FIELD_TYPES = [
  "string",
  "text",
  "int",
  "float",
  "decimal",
  "boolean",
  "datetime",
  "uuid",
  "enum",
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export interface Field {
  /** camelCase property name */
  name: string;
  /** snake_case column name */
  column: string;
  type: FieldType;
  /** Nullable column, optional on create */
  optional: boolean;
  /** `enum(draft,published)`: the allowed values */
  values?: string[];
  /** `=value`: column default, and the value used when POST omits the field */
  default?: string;
  /** `!index`: the column gets an index */
  index: boolean;
}

export const FIELD_SYNTAX = `Fields: name:type[?][!index][=default], separated by spaces.
Types: string (≤255), text, int (32-bit), float, decimal (money: 12 digits, 2 decimals, a string like "19.99" in JSON),
       boolean, datetime, uuid, enum(a,b,...).
  ?        optional (nullable)
  !index   index the column
  =value   default, for required fields: stock:int=0 active:boolean=true status:enum(draft,published)=draft`;

const isFieldType = (value: string): value is FieldType => (FIELD_TYPES as readonly string[]).includes(value);

const RESERVED_FIELDS = new Set(["id", "userId", "createdAt", "updatedAt"]);
const RESERVED_MODULES = new Set([
  "todo",
  "file",
  "health",
  "me",
  "auth",
  "user",
  "session",
  "account",
  "verification",
]);

const splitWords = (input: string): string[] =>
  input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .map((word) => word.toLowerCase())
    .filter(Boolean);

export const toForms = (words: string[]): NameForms => {
  const [first = "", ...rest] = words;
  const capitalize = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
  return {
    camel: first + rest.map(capitalize).join(""),
    pascal: words.map(capitalize).join(""),
    kebab: words.join("-"),
    snake: words.join("_"),
    words: words.join(" "),
  };
};

/** A name the generators accept. It ends up in identifiers, file names, and table names. */
const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** Name forms for something that has no plural, like an external API client: "open-weather". */
export const parseName = (input: string): NameForms => {
  if (!NAME_PATTERN.test(input)) {
    throw new Error(`Invalid name "${input}": use letters, numbers, - or _ (e.g. weather, open-weather)`);
  }
  return toForms(splitWords(input));
};

export const pluralize = (word: string): string => {
  if (/[^aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`;
  if (/(s|x|z|ch|sh)$/.test(word)) return `${word}es`;
  return `${word}s`;
};

/** "blog-post" → blogPost / blogPosts / blog_posts ... Pass `plural` for irregular words. */
export const parseModuleName = (
  input: string,
  plural?: string,
  // Reserved names cannot be created, but commands that change an existing module accept them
  { allowReserved = false }: { allowReserved?: boolean } = {},
): ModuleNames => {
  if (!NAME_PATTERN.test(input)) {
    throw new Error(`Invalid module name "${input}": use letters, numbers, - or _ (e.g. product, blog-post)`);
  }
  // The plural becomes a folder and file name: "../../x" would write outside src/modules
  if (plural !== undefined && !NAME_PATTERN.test(plural)) {
    throw new Error(`Invalid plural "${plural}": use letters, numbers, - or _ (e.g. people, blog-posts)`);
  }
  const words = splitWords(input);
  const singular = toForms(words);
  if (!allowReserved && RESERVED_MODULES.has(singular.camel)) {
    throw new Error(`"${input}" is reserved by an existing module or table`);
  }

  const pluralWords = plural ? splitWords(plural) : [...words.slice(0, -1), pluralize(words.at(-1) ?? "")];
  const pluralForms = toForms(pluralWords);
  if (pluralForms.camel === singular.camel) {
    throw new Error(`Plural of "${input}" must differ from the singular; pass --plural`);
  }
  return { singular, plural: pluralForms };
};

/** Split on spaces and commas, but not on the commas inside `enum(a,b)`. */
const splitSpecs = (input: string): string[] => {
  const specs: string[] = [];
  let current = "";
  let depth = 0;
  for (const char of input) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (depth === 0 && /[\s,]/.test(char)) {
      if (current) specs.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current) specs.push(current);
  return specs;
};

/** The range of a Postgres `integer` column, which is what an `int` field becomes. */
export const INT_MIN = -2_147_483_648;
export const INT_MAX = 2_147_483_647;
const fitsInt = (value: string): boolean => Number(value) >= INT_MIN && Number(value) <= INT_MAX;

const DEFAULT_PATTERN: Partial<Record<FieldType, { pattern: RegExp; hint: string }>> = {
  string: { pattern: /^[^"\\`$]+$/, hint: "text without quotes or backslashes" },
  text: { pattern: /^[^"\\`$]+$/, hint: "text without quotes or backslashes" },
  int: { pattern: /^-?\d+$/, hint: `a whole number from ${INT_MIN} to ${INT_MAX}` },
  float: { pattern: /^-?\d+(\.\d+)?$/, hint: "a number" },
  decimal: { pattern: /^-?\d{1,10}(\.\d{1,2})?$/, hint: "a number with up to 2 decimals" },
  boolean: { pattern: /^(true|false)$/, hint: "true or false" },
};

/** "title:string price:decimal=0 status:enum(draft,published)=draft sku:string?!index" */
export const parseFields = (input: string): Field[] => {
  const specs = splitSpecs(input);
  if (specs.length === 0) throw new Error('Provide at least one field, e.g. --fields "name:string"');

  const seen = new Set<string>();
  return specs.map((spec) => {
    const match = /^([a-z][A-Za-z0-9]*):([a-z]+)(?:\(([^)]*)\))?(\?)?((?:![a-z]+)*)(?:=(.+))?$/.exec(spec);
    if (!match) {
      throw new Error(`Invalid field "${spec}".\n${FIELD_SYNTAX}`);
    }
    const [, name = "", type = "", list, optional, modifiers = "", defaultValue] = match;
    if (!isFieldType(type)) {
      throw new Error(`Invalid type "${type}" for ${name}. Types: ${FIELD_TYPES.join(", ")}`);
    }
    if (RESERVED_FIELDS.has(name))
      throw new Error(`"${name}" is added automatically; remove it from --fields`);
    if (seen.has(name)) throw new Error(`Duplicate field "${name}"`);
    seen.add(name);

    const field: Field = {
      name,
      column: toForms(splitWords(name)).snake,
      type,
      optional: optional === "?",
      index: false,
    };

    if ((type === "enum") !== (list !== undefined)) {
      throw new Error(
        type === "enum"
          ? `${name}: list the values, e.g. ${name}:enum(draft,published)`
          : `${name}: only enum takes a list of values`,
      );
    }
    if (list !== undefined) {
      const values = list.split(",").map((value) => value.trim());
      const invalid = values.filter((value) => !/^[a-z][a-z0-9_]*$/.test(value));
      if (invalid.length > 0 || values.length < 2 || new Set(values).size !== values.length) {
        throw new Error(
          `${name}: enum needs at least two different snake_case values, e.g. enum(draft,published)`,
        );
      }
      field.values = values;
    }

    for (const modifier of modifiers.split("!").filter(Boolean)) {
      if (modifier !== "index")
        throw new Error(`${name}: unknown modifier "!${modifier}". Modifiers: !index`);
      field.index = true;
    }

    if (defaultValue !== undefined) {
      if (field.optional)
        throw new Error(`${name}: an optional field defaults to null; remove ? or the default`);
      const rule = DEFAULT_PATTERN[type];
      const valid =
        type === "enum"
          ? (field.values ?? []).includes(defaultValue)
          : rule?.pattern.test(defaultValue) && (type !== "int" || fitsInt(defaultValue));
      if (!valid) {
        const expected = type === "enum" ? `one of ${field.values?.join(", ")}` : rule?.hint;
        throw new Error(
          expected
            ? `${name}: default "${defaultValue}" must be ${expected}`
            : `${name}: ${type} fields cannot have a default`,
        );
      }
      field.default = defaultValue;
    }
    return field;
  });
};

/** `--search`, `--sort`, `--filter`: what the list route accepts besides pagination. */
export interface ListOptions {
  /** `?search=`: case-insensitive "contains" on these fields */
  search: Field[];
  /** `?sort=<field>&order=asc|desc`, besides the default `createdAt` */
  sort: Field[];
  /** `?<field>=<value>`: exact match */
  filter: Field[];
}

export const NO_LIST_OPTIONS: ListOptions = { search: [], sort: [], filter: [] };

const LIST_RULES: Record<keyof ListOptions, { types: FieldType[]; requiredOnly: boolean; why: string }> = {
  search: { types: ["string", "text"], requiredOnly: false, why: "text is searched" },
  // Optional fields sort NULLs differently per database, and enum/uuid have no useful order
  sort: {
    types: ["string", "text", "int", "float", "decimal", "boolean", "datetime"],
    requiredOnly: true,
    why: "required (no ?) text, number, boolean, and datetime fields can be sorted",
  },
  filter: {
    types: ["string", "int", "boolean", "uuid", "enum"],
    requiredOnly: false,
    why: "string, int, boolean, uuid, and enum fields can be filtered",
  },
};

const RESERVED_QUERY = new Set(["page", "pageSize", "search", "sort", "order"]);

/** Resolve `--search name,description --sort name,price --filter status` against the module's fields. */
export const parseListOptions = (
  fields: Field[],
  input: Partial<Record<keyof ListOptions, string | undefined>>,
): ListOptions => {
  const resolve = (option: keyof ListOptions): Field[] => {
    const rule = LIST_RULES[option];
    const names = (input[option] ?? "").split(/[\s,]+/).filter(Boolean);
    return [...new Set(names)].map((name) => {
      const field = fields.find((candidate) => candidate.name === name);
      if (!field)
        throw new Error(
          `--${option} ${name}: no such field. Fields: ${fields.map((f) => f.name).join(", ")}`,
        );
      if (!rule.types.includes(field.type) || (rule.requiredOnly && field.optional)) {
        throw new Error(`--${option} ${name}: only ${rule.why}`);
      }
      if (option === "filter" && RESERVED_QUERY.has(name)) {
        throw new Error(`--filter ${name}: "${name}" is already a query parameter of the list route`);
      }
      return field;
    });
  };
  return { search: resolve("search"), sort: resolve("sort"), filter: resolve("filter") };
};

export const hasListOptions = (list: ListOptions): boolean =>
  list.search.length + list.sort.length + list.filter.length > 0;
